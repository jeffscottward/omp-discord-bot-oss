"""Orphaned follow-up work (card orphan-followup-pr-heal, owner 2026-11-16).

Incident: card vertex-no-unknown-status got a done receipt that said "follow-up PR #220 open"; its pane closed and
nobody owned PR #220 for 3 days. This module finds such PRs in receipt text and makes one follow-up card per PR.
Used by `mc receipt` (at write time) and by mc-orphanheal (every 10 min, mc-tick). No LLM; plain regexes.
"""
import datetime
import json
import os
import re
import subprocess
import sys
import time

import mc_pr_harness
import mc_pr_owners
import mc_steps

PR_URL = re.compile(r"https://(github\.com|gitlab\.com|omarchy-rig[\w.-]*(?::\d+)?)/([^/\s]+/[^/\s#?]+?)(?:/-)?/(pull|merge_requests)/(\d+)")
# The rig GitLab's MRs as receipts write them: "ibkr-monitor MR 5", "ibkr-monitor MR !5" (owner owner).
NAMED_MR = re.compile(r"\b(?!(?:follow-?up|the|an|opened|merged|draft|open|new|this|that|its|my|our|via|in|by|see|per|and|with|from|to|of|for|on)\s)([a-z0-9][\w.-]{2,60})\s+MR\s*!?(\d+)\b", re.I)
GITLAB_OWNER = os.environ.get("MC_GITLAB_OWNER") or "owner"
BARE = re.compile(r"\b(?:PR|MR|pull request)\s*[#!](\d+)\b", re.I)
# Words that say the PR still needs work after this receipt. "merged" alone (without "not") is not a promise.
PROMISE = re.compile(r"\b(?:still open|is open|open\b(?!ed)|not merged|unmerged|merges? via|will merge|to merge|"
                     r"awaiting merge|waiting (?:on|for) (?:ci|review|merge)|follow-?up|not yet merged|pending merge|draft)", re.I)
NEGATED = re.compile(r"\b(?:closed|merged (?:as|at|in|into|via)|superseded|abandoned)\b", re.I)
# Non-PR promises (acceptance b). Reported, never auto-carded: free text is too vague to own (no false positives).
LATER = re.compile(r"\b(?:will deploy|deploy (?:pending|later|tomorrow)|not deployed yet|follow-?up (?:pr|job) (?:needed|pending|open))\b", re.I)


def _chunks(text):
    """Sentence-like pieces, so a promise word must sit near the PR it talks about."""
    return [c for c in re.split(r"(?<=[.;])\s+|\n|\s+\|\s+", text or "") if c.strip()]


def _repo_key(host, repo):
    # rig GitLab -> "gitlab:"; gitlab.com stays its own key (not checked, never sent to the rig API)
    return ("gitlab:" if host.startswith("omarchy-rig") else "gitlabcom:" if host.startswith("gitlab") else "") + repo.strip("/")


def promised_prs(summary, evidence=()):
    """[(repo, num)] that the receipt says are still open/pending. A bare "PR #N" takes its repo from a PR URL with the
    same number elsewhere in the receipt, else from the only repo the receipt names; otherwise it is skipped."""
    parts = [summary or ""] + [str(e) for e in (evidence or [])]
    alltext = "\n".join(parts)
    urls = [(_repo_key(m.group(1), m.group(2)), m.group(4)) for m in PR_URL.finditer(alltext)]
    out = []
    for part in parts:
        for c in _chunks(part):
            if not PROMISE.search(c):
                continue
            found = [(_repo_key(m.group(1), m.group(2)), m.group(4)) for m in PR_URL.finditer(c)]
            for m in NAMED_MR.finditer(PR_URL.sub(" ", c)):
                found.append((f"gitlab:{GITLAB_OWNER}/{m.group(1)}", m.group(2)))
            for m in BARE.finditer(NAMED_MR.sub(" ", PR_URL.sub(" ", c))):
                n = m.group(1)
                rr = [r for r, x in urls if x == n]  # only a URL with the same number names the repo (review P2)
                if rr:
                    found.append((rr[0], n))
            # "PR #219 merged ...; PR #220 open": a chunk with a merge word applies only to the PRs right before "open".
            for key in found:
                if key not in out and not _negated_for(c, key[1]):
                    out.append(key)
    return out


def _negated_for(chunk, num):
    """True when the words right after this PR number say it is already merged/closed ("PR #219 merged 88bd...")."""
    m = re.search(rf"(?:/|#|!){num}\b(.{{0,40}})", chunk)
    return bool(m and re.match(r"[\s)\]:,]*(?:merged|closed|superseded|abandoned)\b", m.group(1), re.I))


LATER_NEG = re.compile(r"\b(no|not|nothing|none|never|without|already)\b[\w\s,-]{0,25}$", re.I)
LATER_DONE = re.compile(r"\b(already|deployed live|is live|now live|live \d)", re.I)


def later_promises(summary):
    """Promise phrases, minus negated ones ("no follow-up job needed") and sentences that say it is already done."""
    out = []
    for m in LATER.finditer(summary or ""):
        before = (summary or "")[max(0, m.start() - 30):m.start()]
        sent = re.split(r"(?<=[.;])\s+", (summary or "")[m.start():m.start() + 200])[0]
        if LATER_NEG.search(before) or LATER_DONE.search(sent):
            continue
        out.append(m.group(0))
    return out


def _gitlab_state(path, num, timeout=20):
    """Rig GitLab MR state as OPEN/MERGED/CLOSED (token ~/.config/gitlab-rig/token), or None when unknown."""
    import urllib.parse, urllib.request
    try:
        tok = open(os.path.expanduser("~/.config/gitlab-rig/token")).read().strip()
        u = f"{GITLAB_API}/projects/{urllib.parse.quote(path, safe='')}/merge_requests/{num}"
        with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
            d = json.load(r)
    except Exception:
        return None
    TITLES[f"gitlab:{path}#{num}"] = d.get("title") or ""
    return {"opened": "OPEN", "merged": "MERGED", "closed": "CLOSED", "locked": "CLOSED"}.get(d.get("state"))


def own_repo(repo):
    """Only repos the owner controls get follow-up cards (an upstream PR waits on its maintainers, not on us)."""
    return mc_pr_owners.own_repo(repo)


# A PR that only proposes something (ADR, RFC, proposal) waits on an owner decision: never a planned card (it would
# let autogrind merge it). Matched on the PR title and the source receipt/card text near the PR.
PROPOSAL = re.compile(r"\b(?:adr|rfc|propos\w*|owner (?:decision|approval|choice)|needs? (?:the )?owner|for (?:owner )?review only|do not merge)\b", re.I)
ASKED = {}  # card id -> ask url posted in this process (mc-orphanheal stores it, so it never re-asks)
TITLES = {}  # "repo#n" -> PR title from the last gh read in this process
CHECK_COUNTS = {}  # "repo#n" -> int count of statusCheckRollup entries from the last gh read in this process


def pr_state(repo, num, cache=None, timeout=20):
    """OPEN/MERGED/CLOSED from gh, or None when unknown (gh error, GitLab). MC_ORPHAN_GH = fixture JSON {"repo#n": state}."""
    key = f"{repo}#{num}"
    fx = os.environ.get("MC_ORPHAN_GH")
    if fx:
        with open(fx) as f:
            v = json.load(f).get(key)
        if isinstance(v, dict):
            TITLES[key] = v.get("title") or ""
            if "checkCount" in v and v["checkCount"] is not None:
                CHECK_COUNTS[key] = int(v["checkCount"])
            elif isinstance(v.get("statusCheckRollup"), list):
                CHECK_COUNTS[key] = sum(1 for c in v["statusCheckRollup"] if isinstance(c, dict))
            else:
                CHECK_COUNTS.pop(key, None)
            return v.get("state")
        CHECK_COUNTS.pop(key, None)
        return v
    if cache is not None and cache.get(key):
        return cache[key]
    if repo.startswith("gitlabcom:"):
        return None
    if repo.startswith("gitlab:"):
        s = _gitlab_state(repo[7:], num, timeout)
        if cache is not None and s in ("MERGED", "CLOSED"):
            cache[key] = s
        return s
    try:
        r = subprocess.run(
            ["gh", "pr", "view", str(num), "-R", repo, "--json", "state,title,statusCheckRollup"],
            capture_output=True, text=True, timeout=timeout,
        )
        d = json.loads(r.stdout) if r.returncode == 0 else {}
        s = d.get("state")
        TITLES[key] = d.get("title") or ""
        rollup = d.get("statusCheckRollup")
        if isinstance(rollup, list):
            CHECK_COUNTS[key] = sum(1 for c in rollup if isinstance(c, dict))
        else:
            CHECK_COUNTS.pop(key, None)
    except (subprocess.TimeoutExpired, OSError, ValueError):
        CHECK_COUNTS.pop(key, None)
        s = None
    # A PR that is closed only to start its CI again (card gr-ci-boat-wallet-fallback) is open again soon: do not keep it.
    if cache is not None and (s == "MERGED" or (s == "CLOSED" and not mc_pr_owners.ci_restarting(repo, num))):
        cache[key] = s
    return s


def card_id(repo, num):
    slug = re.sub(r"[^a-z0-9]+", "-", repo.lower().split("/")[-1]).strip("-")[:40]
    return f"orphan-pr-{slug}-{num}"


GITLAB_WEB = os.environ.get("MC_GITLAB_WEB") or "https://omarchy-rig.example-tailnet.ts.net:8446"
GITLAB_API = os.environ.get("MC_GITLAB_API") or "http://127.0.0.1:8080/api/v4"


def pr_url(repo, num):
    if repo.startswith("gitlabcom:"):
        return f"https://gitlab.com/{repo[10:]}/-/merge_requests/{num}"
    if repo.startswith("gitlab:"):
        return f"{GITLAB_WEB}/{repo[7:]}/-/merge_requests/{num}"
    return f"https://github.com/{repo}/pull/{num}"


def followup_card(items, repo, num):
    """Return the canonical follow-up card `card_id(repo, num)` in any state, or None."""
    cid = card_id(repo, num)
    return next((i for i in items if i.get("id") == cid), None)


def owning_cards(items, repo, num, exclude=()):
    """Non-done cards (other than `exclude`) that own this PR (canonical follow-up ID or PR URL in link/note/title)."""
    want = (repo.lower(), str(num))
    cid = card_id(repo, num)
    own = []
    for i in items:
        if i.get("id") in exclude or i.get("s") == "done":
            continue
        if i.get("id") == cid:
            own.append(i)
            continue
        blob = " ".join(str(i.get(k) or "") for k in ("l", "n", "t", "src", "task"))
        if any((_repo_key(m.group(1), m.group(2)).lower(), m.group(4)) == want for m in PR_URL.finditer(blob)):
            own.append(i)
    return own


def local_checkout(repo):
    """~/Github/<category>/<name>: the one main checkout of repo (not a -wt- worktree), or None."""
    import glob
    name = repo.split("/")[-1]
    hits = sorted(p for p in glob.glob(os.path.expanduser(f"~/Github/*/{name}")) if os.path.isdir(os.path.join(p, ".git")))
    return hits[0].replace(os.path.expanduser("~"), "~", 1) if len(hits) == 1 else None


CONFLICT_MARK_A = "<!-- prguard-conflict-guidance -->"
CONFLICT_MARK_B = "<!-- /prguard-conflict-guidance -->"


def conflict_guidance_block(url, num, repo):
    """Preserving-work merge-conflict instructions (owner directive 2026-12-01, card pr-conflict-no-silent-stopper)."""
    return (f"{CONFLICT_MARK_A}\n"
            f"## Merge Conflict Resolution (PR #{num} — {repo})\n"
            f"- PR {url} currently has merge conflicts with the default branch.\n"
            "- Resolve conflicts and merge **without losing work** from either side (the PR branch or the default branch), "
            "unless commit history or card context clearly shows one change intentionally supersedes another "
            "(for example, an explicit correction, revert, or replacement).\n"
            "- Inspect both `git diff origin/<default>...HEAD` and every conflicting hunk before resolving; run the full "
            "relevant tests after resolving conflicts.\n"
            "- Never silently drop work or park the card on a conflict: if a semantic contradiction requires owner intent, "
            "post one owner ask menu (with a dark infographic) and link it.\n"
            f"{CONFLICT_MARK_B}")


def inject_task_block(task_path, block, mark_a, mark_b, mcdir, log=print, folder="tasks"):
    """Idempotently put a marked block (mark_a ... mark_b) into a card's task file under <mcdir>/<folder>, before "## Change"."""
    if not task_path or not mcdir:
        return False
    tasks_root = os.path.realpath(os.path.join(mcdir, folder))
    cand = os.path.expanduser(str(task_path))
    if not os.path.isabs(cand):
        cand = os.path.join(mcdir, cand)
    real = os.path.realpath(cand)
    if not (real.startswith(tasks_root + os.sep) and os.path.isfile(real)):
        log(f"task text skipped: task file not inside {tasks_root} ({cand})")
        return False
    try:
        text = open(real, encoding="utf-8", errors="replace").read()
    except OSError as e:
        log(f"task text read FAILED ({real}): {e}")
        return False
    if mark_a in text and mark_b in text:
        a = text.index(mark_a)
        b = text.index(mark_b, a) + len(mark_b)
        updated = text[:a] + block + text[b:]
    elif "## Change" in text:
        updated = text.replace("## Change", block + "\n\n## Change", 1)
    else:
        updated = text.rstrip() + "\n\n" + block + "\n"
    if updated == text:
        return True
    tmp = f"{real}.tmp.{os.getpid()}"
    try:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(updated)
        os.replace(tmp, real)
        return True
    except OSError as e:
        log(f"task text write FAILED ({real}): {e}")
        return False


HARNESS_MARK_A = "<!-- pr-harness-rule -->"
HARNESS_MARK_B = "<!-- /pr-harness-rule -->"


def harness_rule_block(why):
    return f"{HARNESS_MARK_A}\n- {mc_pr_harness.job_rule(why)}\n{HARNESS_MARK_B}"


def harness_job_rule(repo, num, card, tasks_dir, log=print):
    """" 🚨⚠️ ..." for the note of a card whose job finishes a harness PR, else "". The rule also goes into the task file, because a
    started job reads that file and not the note. Call it before the card becomes `planned`. A card without a task file has only the
    note (mc-autogrind writes the task from it); a file outside the tracker folder is not changed."""
    import mc_gates
    why = mc_pr_harness.reason(repo, num)
    if not why:
        return ""
    mcdir = os.path.dirname(tasks_dir)
    path = mc_gates.task_file(card, mcdir)  # the file that mc-autogrind gives to the job
    inject_task_block(path, harness_rule_block(why), HARNESS_MARK_A, HARNESS_MARK_B, mcdir, log=log, folder="")
    return f" {mc_pr_harness.job_rule(why)}"


GITLAB_RIG_NEED = "rig GitLab MR: Boat cannot push existing MR branch or merge/close GitLab MRs"
GITLAB_GATED_RIG_NEED = "rig GitLab CI: GitHub PR on GitLab-gated repo requires local rig for GitLab CI and merge"

_RIG_GITLAB_REMOTE_RE = re.compile(
    r"^(?:gitlab-rig:|ssh://git@(?:127\.0\.0\.1|localhost|gitlab-rig)(?::\d+)?/|"
    r"https?://(?:127\.0\.0\.1|localhost):\d+/|"
    r"https?://(?:omarchy-rig[\w.-]*(?::\d+)?|[A-Za-z0-9.-]+\.ts\.net:8446)/)"
    r"([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+?)(?:\.git)?/?$",
    re.I,
)
_GITLAB_PROJ_CACHE = {}  # (api_base, slug_lower) -> (ts, dict | None)
_GITLAB_PROJ_TTL_S = 300.0


def _rig_gitlab_path(remote_url):
    """Return owner/repo project path if remote_url points to rig GitLab, else None."""
    if not remote_url:
        return None
    m = _RIG_GITLAB_REMOTE_RE.match(str(remote_url).strip())
    if not m:
        return None
    path = m.group(1)
    if path.lower().endswith(".git"):
        path = path[:-4]
    segs = path.split("/")
    if len(segs) < 2 or any(not s or s in (".", "..") for s in segs):
        return None
    return path


def _git_remote_urls(checkout_dir):
    """Return {remote_name: [url, ...]} for a local git checkout (local config only), or {} on error."""
    if not checkout_dir:
        return {}
    path = os.path.expanduser(str(checkout_dir))
    if not os.path.isdir(path) or not os.path.exists(os.path.join(path, ".git")):
        return {}
    try:
        r = subprocess.run(
            ["git", "-C", path, "config", "--local", "--null", "--get-regexp", r"^remote\..*\.url$"],
            capture_output=True, text=True, timeout=5,
        )
    except Exception:
        return {}
    if r.returncode != 0:
        return {}
    out = {}
    for entry in r.stdout.split("\0"):
        if not entry:
            continue
        key, sep, url = entry.partition("\n")
        if not sep or not key.startswith("remote.") or not key.endswith(".url"):
            continue
        rname = key[len("remote."):-len(".url")]
        u = url.strip()
        if rname and u:
            out.setdefault(rname, []).append(u)
    return out


def _in_fixture_mode():
    return bool(os.environ.get("MC_ORPHAN_GH") or os.environ.get("MC_PRGUARD_GH"))


def _configured_gitlab_gated_repos():
    """Explicit owner/repo slugs (lowercased) from MC_GITLAB_GATED_REPOS and optional config file."""
    slugs = set()
    raw = os.environ.get("MC_GITLAB_GATED_REPOS") or ""
    for tok in re.split(r"[,\s]+", raw.strip()):
        if tok:
            slugs.add(tok.lower())
    cfg = os.environ.get("MC_GITLAB_GATED_FILE")
    if cfg is None and not _in_fixture_mode():
        cfg = os.path.expanduser("~/.config/omp-discord/gitlab-gated-repos.txt")
    if cfg and str(cfg).strip().lower() not in ("", "off", "none") and os.path.isfile(cfg):
        try:
            with open(cfg) as f:
                for ln in f:
                    s = ln.split("#", 1)[0].strip()
                    if s:
                        slugs.add(s.lower())
        except OSError:
            pass
    return slugs


def _gitlab_project_info(project_path, timeout=5):
    """Return rig GitLab project dict for project_path, or None when absent/unreadable.
    Test fixture: MC_ORPHAN_GITLAB_PROJECTS = path to JSON {slug: {archived, ci_config_path} | null} or 'off'.
    Checks MC_ORPHAN_GITLAB_PROJECTS first; live HTTP is blocked when MC_GITLAB_GATED_API='off' or in fixture mode."""
    if not project_path or ".." in project_path:
        return None
    fx = os.environ.get("MC_ORPHAN_GITLAB_PROJECTS")
    if fx is not None:
        if fx.strip().lower() in ("", "off", "none"):
            return None
        try:
            with open(fx) as f:
                data = json.load(f)
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict):
            return None
        if project_path in data:
            v = data[project_path]
            return v if isinstance(v, dict) else None
        low = project_path.lower()
        for k, v in data.items():
            if str(k).lower() == low:
                return v if isinstance(v, dict) else None
        return None
    if _in_fixture_mode() or (os.environ.get("MC_GITLAB_GATED_API") or "").strip().lower() in ("off", "none", "0", "false"):
        return None
    api = (os.environ.get("MC_GITLAB_API") or GITLAB_API).rstrip("/")
    ckey = (api, project_path.lower())
    now = time.monotonic()
    hit = _GITLAB_PROJ_CACHE.get(ckey)
    if hit and now - hit[0] < _GITLAB_PROJ_TTL_S:
        return hit[1]
    import urllib.error
    import urllib.parse
    import urllib.request
    tok_path = os.environ.get("OMP_GITLAB_TOKEN_FILE") or os.path.expanduser("~/.config/gitlab-rig/token")
    try:
        with open(tok_path) as f:
            tok = f.read().strip()
    except OSError:
        return None
    if not tok:
        return None
    u = f"{api}/projects/{urllib.parse.quote(project_path, safe='')}"
    try:
        with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
            d = json.load(r)
        val = d if isinstance(d, dict) else None
        _GITLAB_PROJ_CACHE[ckey] = (now, val)
        return val
    except urllib.error.HTTPError as e:
        if e.code == 404:
            _GITLAB_PROJ_CACHE[ckey] = (now, None)
        return None
    except Exception:
        return None


def _has_active_gitlab_ci(proj, checkout_dir=None):
    """Return active CI config string if this non-archived rig GitLab project runs CI, else None."""
    if not isinstance(proj, dict) or proj.get("archived"):
        return None
    ci = str(proj.get("ci_config_path") or "").strip()
    if ci:
        low = ci.lower()
        if low == "no-ci.yml" or low.startswith("no-ci.yml@"):
            return None
        return ci
    if checkout_dir:
        p = os.path.expanduser(str(checkout_dir))
        if os.path.isfile(os.path.join(p, ".gitlab-ci.yml")):
            return ".gitlab-ci.yml"
    return None


def is_gitlab_gated_github_repo(repo, *, num=None, pr=None, checkout=None, timeout=5):
    """Card prguard-route-gitlab-gated-github-pr-to-rig: return (True, reason) when a GitHub repo/PR is gated on
    rig GitLab CI (e.g. example-org-title-factory where GitHub Actions is disabled and CI runs on rig GitLab), else (False, '')."""
    if not repo or repo.startswith(("gitlab:", "gitlabcom:")):
        return False, ""
    if repo.lower() in _configured_gitlab_gated_repos():
        return True, f"configured GitLab-gated repo ({repo})"
    if not own_repo(repo):
        return False, ""

    has_gh_ci = None
    if isinstance(pr, dict):
        if "checkCount" in pr and pr["checkCount"] is not None:
            has_gh_ci = int(pr["checkCount"]) > 0
        elif str(pr.get("tier") or "") == "no-ci":
            has_gh_ci = False
        elif str(pr.get("tier") or "") in ("ready", "ci-pending", "ci-failing"):
            has_gh_ci = True
    if has_gh_ci is None and num is not None and f"{repo}#{num}" in CHECK_COUNTS:
        has_gh_ci = CHECK_COUNTS[f"{repo}#{num}"] > 0

    if checkout is not None:
        co = checkout
    elif _in_fixture_mode():
        co = None
    else:
        co = local_checkout(repo)
    remotes = _git_remote_urls(co) if co else {}
    alt_gl_paths = []
    for rname, urls in remotes.items():
        for u in urls:
            gl_path = _rig_gitlab_path(u)
            if not gl_path:
                continue
            if rname == "origin":
                return True, f"local checkout origin is rig GitLab ({gl_path})"
            if gl_path not in alt_gl_paths:
                alt_gl_paths.append(gl_path)

    if has_gh_ci is True:
        return False, ""

    candidates = [*alt_gl_paths, repo]
    if own_repo(repo) and "/" in repo:
        gl_owner = (os.environ.get("MC_GITLAB_OWNER") or GITLAB_OWNER).strip()
        if gl_owner:
            candidates.append(f"{gl_owner}/{repo.split('/', 1)[1]}")

    seen_paths = set()
    alt_definitive_inactive = False
    alt_api_unknown = []
    for cand in candidates:
        if not cand or cand.lower() in seen_paths:
            continue
        seen_paths.add(cand.lower())
        proj = _gitlab_project_info(cand, timeout=timeout)
        if proj is not None:
            ci = _has_active_gitlab_ci(proj, checkout_dir=co)
            if ci:
                return True, f"rig GitLab project {cand} has active CI ({ci}) and PR has no GitHub CI checks"
            if cand in alt_gl_paths:
                alt_definitive_inactive = True
        elif cand in alt_gl_paths:
            alt_api_unknown.append(cand)

    # Non-origin gitlab remote fallback ONLY when GitLab API was unreadable/absent (never override a definitive
    # archived or no-ci.yml project dict) and PR is confirmed to have 0 GitHub checks.
    if alt_api_unknown and not alt_definitive_inactive and has_gh_ci is False:
        return True, f"local checkout has rig GitLab remote ({alt_api_unknown[0]}) and PR has no GitHub CI checks"

    return False, ""


def should_set_rig_need(existing_need):
    """True when card.rigNeed should be stamped (empty, Boat fallback, or unrecognized by boat_override_guard).
    Preserves any valid specific rigNeed (e.g. GPU, RemoteVPS ssh, rig GitLab MR)."""
    raw = str(existing_need or "").strip()
    if not raw or raw.lower().startswith("boat fallback"):
        return True
    try:
        scripts_dir = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__)))), "scripts")
        if os.path.isdir(scripts_dir) and scripts_dir not in sys.path:
            sys.path.append(scripts_dir)
        import mc_boat
        need = mc_boat.named_rig_need(raw)
        return need is None or need == "Boat fallback"
    except Exception:
        return False


def task_text(repo, num, source, why, tier="", gitlab_gated=False, harness=""):
    url = pr_url(repo, num)
    co = local_checkout(repo)
    conflict_sec = (conflict_guidance_block(url, num, repo) + "\n\n") if tier == "conflicts" else ""
    host_line = (
        "Host: rig (rig GitLab MR merge/close)\n" if repo.startswith("gitlab:")
        else "Host: rig (rig GitLab CI: GitLab-gated repo)\n" if gitlab_gated
        else ""
    )
    gl_gated_note = (
        "- Note: this repo is GitLab-gated (CI runs on rig GitLab, not GitHub Actions); push to rig GitLab, verify the exact-SHA GitLab pipeline is green, then merge/close cleanly.\n"
        if gitlab_gated and not repo.startswith("gitlab:") else ""
    )
    return (f"# Task: finish PR #{num} ({repo}) left without an owner\n"
            f"Flow: full\n"
            + host_line
            + (f"Repo: {co}\n" if co else "") +
            f"Source: card {source}. {why}\n"
            f"Written by mc-orphanheal on {time.strftime('%Y-%m-%d')} (card orphan-followup-pr-heal).\n\n"
            f"PR: {url}\n\n"
            + conflict_sec
            + (harness_rule_block(harness) + "\n\n" if harness else "") +
            "## Change\n"
            + gl_gated_note +
            "- Read the PR and its source card/receipt. Rebase or merge it with the current default branch and resolve conflicts **without losing work** from either side, unless context clearly shows one change supersedes another (such as a correction).\n"
            "- If the change is still wanted: get CI green on the exact commit, fresh-context review, merge, deploy if the repo deploys.\n"
            "- If a later commit already made it obsolete: close the PR with a comment that names that commit.\n\n"
            "## Acceptance check\n"
            f"- PR #{num} is merged (CI green, reviewed, deployed if needed) or closed with a reason.\n"
            "- No other open PR or card still waits on it.\n")


def needs_owner(repo, num, context=""):
    """True when the PR is a proposal/ADR or the source text says it waits on the owner (no auto-start)."""
    return bool(PROPOSAL.search(TITLES.get(f"{repo}#{num}", "")) or PROPOSAL.search(context or ""))


def destroyed_ids(tasks_dir=None):
    """Return the set of card IDs recorded in destroyed.jsonl so healers never resurrect destroyed cards."""
    items_env = os.environ.get("MC_ITEMS")
    if items_env:
        base = os.path.dirname(os.path.abspath(items_env))
    elif tasks_dir:
        base = os.path.dirname(os.path.abspath(tasks_dir))
    else:
        base = os.environ.get("MC_DIR") or os.path.join(
            os.environ.get("REPORTS_WEB_DIR") or os.path.expanduser("~/Documents/reports/web"), "chief"
        )
    path = os.path.join(base, "destroyed.jsonl")
    out = set()
    try:
        with open(path, encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                    if isinstance(rec, dict) and rec.get("id"):
                        out.add(str(rec["id"]))
                except Exception:
                    pass
    except OSError:
        pass
    return out
VERTEX_STACKS = ("vertex", "vertex-ui")
_TRUTHY_FLAGS = ("1", "true", "yes", "on")
_FALSY_HOLD_FLAGS = ("", "0", "false", "no", "off", "-")
_SAFE_RISKS = ("", "code", "research")
_MANUAL_TAGS = re.compile(r"^(?:macos-manual|owner-manual|manual|owner|owner-only|human)$", re.I)
_MANUAL_TEXT = re.compile(
    r"#?\b(?:macos-manual|owner-manual|owner[- ]only|owner[- ]gated|manual step by the owner|"
    r"owner does (?:it|this)|owner must|needs the owner|on the mac by hand|owner errand|"
    r"owner on (?:the )?mac(?:os)?|(?:do not|don['’]t|never|no) auto-?start)\b",
    re.I,
)
_SECRET_TAGS = re.compile(r"^(?:api-keys|secrets?|credentials|sign-in)$", re.I)
_STOPNOTE = re.compile(r"⏹️ ?(?:Stopped|Paused)|⏸️|stopped by (?:the )?owner", re.I)
_TASK_RISK_RE = re.compile(r"(?im)^[ \t]*\**risk\**[ \t]*:[ \t]*\**[ \t]*`?([a-z-]+)`?[ \t]*$")
_TASK_DEPLOY_RE = re.compile(r"(?im)^[ \t]*\**deploy\**[ \t]*:[ \t]*(.+)$")
_ENGINE_ONLY_RE = re.compile(
    r"\b(?:exec[- ]?node|trading[- ]engine|leaps-?engine|nautilus|(?:ib(?:kr)?|remote-?vps)[- ]?gateway|"
    r"ibkr-gate|tws|(?:trading|live|nautilus) node|node container|live trading (?:units?|nodes?|bots?))\b",
    re.I,
)
_QVPS_RE = re.compile(r"\bremote-?vps\b|\bvertex-(?:history|web)\b", re.I)
_AFTER_CARD_RE = re.compile(r":\s*left open after card ([A-Za-z0-9][A-Za-z0-9_.-]*) ended\b")
_LIMITS_OPEN = "<!-- mc:limits v1 -->"
_LIMITS_CLOSE = "<!-- /mc:limits -->"
_CANONICAL_LIMITS_NORM = " ".join(
    (
        "Hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, "
        "gates, kill switches), never start, stop, restart or reconfigure live trading units or timers, never "
        "deploy the trading engine; those stay owner decisions (one ask menu)."
    ).split()
)


def _is_flag_on(val):
    if isinstance(val, bool):
        return val
    if isinstance(val, int):
        return val == 1
    return str(val or "").strip().lower() in _TRUTHY_FLAGS


def _is_hold_flag_set(val):
    """Fail-closed check for hold flags (`owner`, `gate`): any non-empty non-falsy value counts as set."""
    if val in (None, False, 0, ""):
        return False
    return str(val).strip().lower() not in _FALSY_HOLD_FLAGS


def _card_tags(card):
    if not isinstance(card, dict):
        return []
    v = card.get("tags")
    if isinstance(v, str):
        s = v.strip()
        if s.startswith("["):
            try:
                v = json.loads(s.replace("'", '"'))
            except ValueError:
                v = s
        if isinstance(v, str):
            return [t.strip().lower() for t in re.split(r"[\s,]+", v) if t.strip()]
    if isinstance(v, (list, tuple, set)):
        return [str(t).strip().lower() for t in v if str(t).strip()]
    return []


def _has_autostart(card):
    if not isinstance(card, dict):
        return False
    return _is_flag_on(card.get("autostart")) or "autostart" in _card_tags(card)


def _is_trading_card(area, stack, tags=()):
    """Matches scripts/mc-autogrind's trading-stack rule (non-Vertex trading stack/area/tag)."""
    st = str(stack or "").strip().lower()
    ar = str(area or "").strip().lower().split(":", 1)[0].strip()
    tg = [str(t).strip().lower() for t in (tags or ()) if str(t).strip()]
    trading_stack = (st == "trading") or (st not in VERTEX_STACKS and ar == "trading")
    vertex_stack = (not trading_stack) and (st in VERTEX_STACKS or ar in VERTEX_STACKS)
    return trading_stack or (not vertex_stack and "trading" in tg)


def _mcdir_from(tasks_dir=None):
    if tasks_dir:
        return os.path.dirname(os.path.abspath(tasks_dir))
    items_env = os.environ.get("MC_ITEMS")
    if items_env:
        return os.path.dirname(os.path.abspath(items_env))
    return os.environ.get("MC_DIR") or None


def _load_holds(mcdir):
    """Return set of card IDs held in <mcdir>/hold.json, empty set if absent, or None if corrupt/unreadable (fail closed)."""
    if not mcdir:
        return set()
    p = os.path.join(mcdir, "hold.json")
    if not os.path.exists(p):
        return set()
    try:
        with open(p, encoding="utf-8") as fh:
            d = json.load(fh)
        if not isinstance(d, dict):
            return None
        cards = d.get("cards")
        if cards is None:
            return set()
        if not isinstance(cards, dict):
            return None
        return set(cards.keys())
    except (OSError, ValueError):
        return None


def _resolve_task_text(card, mcdir=None):
    """Return (task_text, ok). Fails closed (ok=False) when card explicitly names a task file that is missing/unreadable
    or when an existing conventional task file under mcdir cannot be read."""
    if not isinstance(card, dict):
        return "", False
    raw = str(card.get("task") or "").strip()
    if raw:
        t = os.path.expanduser(raw)
        if not os.path.isabs(t) and mcdir:
            t = os.path.join(mcdir, t)
        if not os.path.isfile(t):
            return "", False
        try:
            with open(t, encoding="utf-8", errors="replace") as fh:
                return fh.read(), True
        except OSError:
            return "", False
    if mcdir:
        tpath = None
        try:
            import mc_gates
            tpath = mc_gates.task_file(card, mcdir)
        except ImportError:
            cid = str(card.get("id") or "")
            if cid:
                for p in (os.path.join(mcdir, "tasks", f"{cid}-task.md"),
                          os.path.join(mcdir, "tasks", f"{cid}.md"),
                          os.path.join(mcdir, f"{cid}-task.md")):
                    if os.path.isfile(p):
                        tpath = p
                        break
        if tpath:
            try:
                with open(tpath, encoding="utf-8", errors="replace") as fh:
                    return fh.read(), True
            except OSError:
                return "", False
    return "", True


def _strip_limits_blocks(raw):
    """Remove ONLY canonical, unmodified `<!-- mc:limits v1 -->...<!-- /mc:limits -->` blocks (matching
    scripts/mc-autogrind _is_limits). Any modified block stays in the checked text so gate words fail closed."""
    s = (raw or "").replace("<!-- fm:limits v1 -->", _LIMITS_OPEN).replace("<!-- /fm:limits -->", _LIMITS_CLOSE)  # old-name-ok: old task files
    if _LIMITS_OPEN not in s or _LIMITS_CLOSE not in s:
        return s
    out, pos = [], 0
    while True:
        i = s.find(_LIMITS_OPEN, pos)
        if i < 0:
            out.append(s[pos:])
            break
        j = s.find(_LIMITS_CLOSE, i + len(_LIMITS_OPEN))
        if j < 0:
            out.append(s[pos:])
            break
        body = s[i + len(_LIMITS_OPEN):j]
        end = j + len(_LIMITS_CLOSE)
        if " ".join(body.split()) == _CANONICAL_LIMITS_NORM:
            out.append(s[pos:i])
        else:
            out.append(s[pos:end])
        pos = end
    return "".join(out)


def _effective_card_risk(card, task_text="", task_ok=True):
    """Card field risk, raised by any non-safe task `Risk:` header in the first 20 lines (fail closed).
    A task `Risk:` line can only RAISE risk; safe values (`code`, `research`) count only from the card field
    (matching mc-autogrind declared_risk, EGM catalyst 5)."""
    if not task_ok:
        return "unknown"
    c_risk = str((card or {}).get("risk") or "").strip().lower()
    if c_risk not in _SAFE_RISKS:
        return c_risk
    head = "\n".join((task_text or "").splitlines()[:20])
    for m in _TASK_RISK_RE.finditer(head):
        tr = m.group(1).strip().lower()
        if tr not in _SAFE_RISKS:
            return tr
    return c_risk


def _has_unsafe_deploy_header(task_text):
    for m in _TASK_DEPLOY_RE.finditer(task_text or ""):
        target = m.group(1).strip()
        if _ENGINE_ONLY_RE.search(target) or _QVPS_RE.search(target):
            return True
    return False


_AUTOGRIND_CACHE = {}
# Scheduling/stack-only gates waived when evaluating parent/owner cards against mc-autogrind's canonical riskOnly rules.
# Under riskOnly=True, mc-autogrind enforces owner-field, owner-action, owner-question, window, hold, paused,
# owner-manual, owner-input, park-unreadable, park-gate, kb, risk-declared, svc-release, risk-conflict,
# ingest-release, svc-window, arming, engine-deploy, qvps-in-code, secrets, gate-card, and destructive.
_AUTOGRIND_PARENT_WAIVE = frozenset({
    "trading-stack",
    "blocked-by",
    "gate-blocker",
    "pause-gate",
    "spawn-queue",
    "skip-stack",
})


def _load_autogrind():
    """Lazy-load scripts/mc-autogrind (cached per resolved path) so prose risk gates match mc-autogrind 1:1."""
    raw_path = os.environ.get("MC_ORPHANS_AUTOGRIND") or os.path.join(
        os.path.dirname(os.path.realpath(__file__)), "..", "..", "scripts", "mc-autogrind"
    )
    path = os.path.abspath(raw_path)
    if path in _AUTOGRIND_CACHE:
        return _AUTOGRIND_CACHE[path]
    try:
        from importlib.machinery import SourceFileLoader
        from importlib.util import module_from_spec, spec_from_loader
        loader = SourceFileLoader("mc_autogrind_orphans_gate", path)
        mod = module_from_spec(spec_from_loader(loader.name, loader))
        loader.exec_module(mod)
        if not hasattr(mod, "skip_reason"):
            return None
        _AUTOGRIND_CACHE[path] = mod
        return mod
    except Exception:  # noqa: BLE001
        return None


def _autogrind_prose_gated(card, holds=(), task_text=""):
    """Fail-closed check against mc-autogrind's canonical riskOnly rules (orders/arming, engine/RemoteVPS deploy,
    destructive work, secrets, owner-input, park-gate, window, etc.) so gated prose never launders into
    an auto-starting orphan-pr-* child. Strips one-shot `armed` pre-approvals so they never transfer."""
    ag = _load_autogrind()
    if ag is None:
        return True
    cid = str(card.get("id") or "")
    st = str(card.get("stack") or "").strip().lower()
    if not st:
        st = "trading" if _is_trading_card(card.get("area"), st, _card_tags(card)) else str(card.get("area") or "general").strip().lower()
    eval_card = {k: v for k, v in card.items() if k != "armed"}
    ctx = {
        "byId": {cid: eval_card} if cid else {},
        "holds": set(holds) if holds else set(),
        "cfg": {},
        "now": time.time() * 1000,
        "today": datetime.date.today(),
        "riskOnly": True,
        "stack": st,
        "taskText": task_text or "",
        "waive": _AUTOGRIND_PARENT_WAIVE,
    }
    try:
        return ag.skip_reason(eval_card, ctx) is not None
    except Exception:  # noqa: BLE001
        return True


def _is_card_gated_or_unsafe(card, mcdir=None, holds=(), *, task_info=None):
    """True (fail closed) when card carries any unconditional mc-autogrind hold or non-safe risk marker."""
    if holds is None or not isinstance(card, dict):
        return True
    cid = str(card.get("id") or "")
    if cid and cid in holds:
        return True
    if cid.lower().startswith("owner-"):
        return True
    if _is_hold_flag_set(card.get("owner")) or _is_hold_flag_set(card.get("gate")):
        return True
    try:
        import mc_gates
        if mc_gates.is_gate(card):
            return True
    except ImportError:
        return True
    if str(card.get("action") or "").strip() or str(card.get("q") or "").strip():
        return True
    tg = _card_tags(card)
    if any(_MANUAL_TAGS.match(t) or _SECRET_TAGS.match(t) for t in tg):
        return True
    title = str(card.get("t") or "")
    note = str(card.get("n") or "")
    if _MANUAL_TEXT.search(f"{title}\n{note}"):
        return True
    if _STOPNOTE.search(note):
        return True
    task_text, task_ok = task_info if task_info is not None else _resolve_task_text(card, mcdir=mcdir)
    if not task_ok:
        return True
    if _effective_card_risk(card, task_text=task_text, task_ok=task_ok) not in _SAFE_RISKS:
        return True
    if _has_unsafe_deploy_header(task_text):
        return True
    if _autogrind_prose_gated(card, holds=holds, task_text=task_text):
        return True
    return False


def _has_owner_gate_words(card, mcdir=None, *, task_info=None):
    """True (fail closed) if card title, note, or resolved task file mentions any of the six owner gates."""
    try:
        import mc_gates
    except ImportError:
        return True
    task_text, task_ok = task_info if task_info is not None else _resolve_task_text(card, mcdir=mcdir)
    if not task_ok:
        return True
    clean_task = _strip_limits_blocks(task_text)
    raw = f"{card.get('t') or ''}\n{card.get('n') or ''}\n{clean_task}"
    text = re.sub(r"https?://\S+", " ", raw)
    return mc_gates.gate_in_text(text) is not None


def _resolve_source_card(items, source, existing_card=None):
    """Look up the originating parent card in items. On reopen, prefer the parent id recorded in the orphan card's
    title (': left open after card <parent> ended') first so caller ordering cannot spoof an unrelated parent;
    fall back to caller `source` only when the title names no parent."""
    by_id = {i.get("id"): i for i in (items or ()) if isinstance(i, dict) and i.get("id")}
    fc_id = existing_card.get("id") if isinstance(existing_card, dict) else None
    if isinstance(existing_card, dict):
        m = _AFTER_CARD_RE.search(str(existing_card.get("t") or ""))
        if m:
            pid = m.group(1)
            return by_id[pid] if (pid != fc_id and pid in by_id) else None
        if source and source != fc_id and source in by_id:
            return by_id[source]
        return None
    if source and source in by_id:
        return by_id[source]
    return None


def _created_card_stack(cid, tasks_dir=None):
    """Read the stack inferred by `mc add` (`tidy()` -> `auto_stack()`) for `cid`, or None if unavailable."""
    items_p = os.environ.get("MC_ITEMS")
    if not items_p:
        mcdir = _mcdir_from(tasks_dir)
        items_p = os.path.join(mcdir, "items.json") if mcdir else None
    if not items_p or not os.path.isfile(items_p):
        return None
    try:
        with open(items_p, encoding="utf-8") as fh:
            data = json.load(fh)
        for it in (data.get("items") if isinstance(data, dict) else ()) or ():
            if isinstance(it, dict) and it.get("id") == cid:
                return it.get("stack") or None
    except (OSError, ValueError):
        return None
    return None


def should_inherit_autostart(items, source, area, stack=None, *, owner=False, existing_card=None, tasks_dir=None):
    """True when an orphan-pr-* follow-up in the trading stack/area should inherit `autostart: 1` from its
    already-authorized, non-gated parent card so mc-autogrind does not hold it under
    'trading stack (never auto-started)' (card orphanheal-trading-autostart)."""
    if owner:
        return False
    fc = existing_card if isinstance(existing_card, dict) else None
    eff_area = (fc.get("area") if fc else None) or area
    eff_stack = (fc.get("stack") if fc else None) or stack
    eff_tags = _card_tags(fc) if fc else ()
    if not _is_trading_card(eff_area, eff_stack, eff_tags):
        return False
    mcdir = _mcdir_from(tasks_dir)
    holds = _load_holds(mcdir)
    if holds is None:
        return False
    if fc is not None and _is_card_gated_or_unsafe(fc, mcdir=mcdir, holds=holds):
        return False
    parent = _resolve_source_card(items, source, existing_card=fc)
    if parent is None:
        return False
    p_info = _resolve_task_text(parent, mcdir=mcdir)
    if _is_card_gated_or_unsafe(parent, mcdir=mcdir, holds=holds, task_info=p_info):
        return False
    if _has_autostart(parent):
        return True
    p_task, p_ok = p_info
    if (_effective_card_risk(parent, task_text=p_task, task_ok=p_ok) == "research"
            and not _has_owner_gate_words(parent, mcdir=mcdir, task_info=p_info)):
        return True
    return False


def ensure_card(mc_bin, items, repo, num, source, area, why, tasks_dir, stack=None, dry=False, log=print, owner=False, src=None,
                reopen_done=False, tier="", gitlab_gated=None, mc_by=None, inherit_autostart=True):
    """Create the one follow-up card for repo#num (state planned, task file, PR link, risk code).
    Returns (card id, created): the active owning card's id and False when another non-done card already owns the PR;
    (None, False) when the canonical follow-up card already exists with no other active owner (self-dedupe or done cid)
    or on mc add error.
    reopen_done (card pr-lifecycle-guard, owner hard rule 2026-11-25; only mc_prguard passes it): a done canonical card
    whose PR the caller saw OPEN goes back to planned ("done/superseded" while the PR is open is no end state; incident
    orphan-pr-vertex-research-public-407/-411). Returns (card id, True). This replaces the non-goal "do not reopen done
    orphan-pr cards" of docs/designs/mc-orphanheal-self-dedupe/plan.md for this one caller; mc-orphanheal and
    mc receipt stay create-only."""
    own = owning_cards(items, repo, num, exclude=(source,))
    if own:
        return own[0].get("id"), False

    def _resolve_rig_need():
        if repo.startswith("gitlab:"):
            return GITLAB_RIG_NEED, False
        gl = is_gitlab_gated_github_repo(repo, num=num)[0] if gitlab_gated is None else bool(gitlab_gated)
        return (GITLAB_GATED_RIG_NEED if gl else None), gl

    fc = followup_card(items, repo, num)
    if fc is not None and reopen_done and fc.get("s") == "done":
        cid = fc["id"]
        if dry:
            log(f"[dry] would reopen {cid} (done while {pr_url(repo, num)} is open)")
            return cid, True
        if tier == "conflicts":
            note = f"🧩 Reopened (PR guard): {why} PR {pr_url(repo, num)} has merge conflicts; resolve and merge without losing work from either side (unless superseded by a correction), or close with a reason."
        else:
            note = f"🧩 Reopened (PR guard): {why} PR {pr_url(repo, num)} is still open; finish it: merge, or close it with a reason."
        note += harness_job_rule(repo, num, fc, tasks_dir, log)
        renv = {**os.environ, "MC_BY": "mc-prguard", "MC_AUTO": "mc-prguard"}
        is_trading_fc = _is_trading_card(fc.get("area") or area, fc.get("stack") or stack, _card_tags(fc))
        eligible_auto = (
            inherit_autostart
            and should_inherit_autostart(items, source, area, stack=stack, owner=owner, existing_card=fc, tasks_dir=tasks_dir)
        )
        # Write rigNeed before boat=off while card is still `done` so an already-autostart card never enters
        # `planned` without rig routing; if rig routing fails, clear autostart before transitioning to `planned`.
        rig_need, _gl_gated = _resolve_rig_need()
        rig_ok = True
        if rig_need:
            need_ok = True
            if should_set_rig_need(fc.get("rigNeed")):
                rn = subprocess.run([mc_bin, "field", cid, "rigNeed", rig_need, "--from", "done"],
                                    env=renv, capture_output=True, text=True, timeout=30)
                if rn.returncode != 0:
                    need_ok = False
                    rig_ok = False
                    log(f"{cid}: field rigNeed FAILED: {(rn.stderr or rn.stdout).strip()[:160]}")
            if need_ok and str(fc.get("boat") or "").strip().lower() != "off":
                rb = subprocess.run([mc_bin, "field", cid, "boat", "off", "--from", "done"],
                                    env=renv, capture_output=True, text=True, timeout=30)
                if rb.returncode != 0:
                    rig_ok = False
                    log(f"{cid}: field boat=off FAILED: {(rb.stderr or rb.stdout).strip()[:160]}")
        clear_stale_auto = _has_autostart(fc) and (
            owner or not inherit_autostart or (is_trading_fc and (not eligible_auto or not rig_ok))
        )
        if clear_stale_auto:
            # Clear stale autostart BEFORE transitioning done -> planned so mc-autogrind never observes
            # a newly reopened owner/gated/unrouted card in planned with autostart still enabled.
            if _is_flag_on(fc.get("autostart")):
                rc_clr = subprocess.run([mc_bin, "field", cid, "autostart", "-", "--from", "done"],
                                        env=renv, capture_output=True, text=True, timeout=30)
                if rc_clr.returncode != 0:
                    log(f"{cid}: pre-reopen autostart clear FAILED: {(rc_clr.stderr or rc_clr.stdout).strip()[:160]}")
                    return None, False
            if "autostart" in _card_tags(fc):
                rc_tag = subprocess.run([mc_bin, "tag", cid, "-autostart", "--from", "done"],
                                        env=renv, capture_output=True, text=True, timeout=30)
                if rc_tag.returncode != 0:
                    log(f"{cid}: pre-reopen -autostart tag FAILED: {(rc_tag.stderr or rc_tag.stdout).strip()[:160]}")
                    return None, False
        r = subprocess.run([mc_bin, "set", cid, "planned", note[:600], "--from", "done"],
                           env=renv, capture_output=True, text=True, timeout=30)
        if r.returncode != 0:
            log(f"{cid}: reopen FAILED: {(r.stderr or r.stdout).strip()[:200]}")
            return None, False
        if eligible_auto and rig_ok and not _has_autostart(fc):
            ra = subprocess.run([mc_bin, "field", cid, "autostart", "1", "--from", "planned"], env=renv, capture_output=True, text=True, timeout=30)
            if ra.returncode != 0:
                log(f"{cid}: field autostart=1 FAILED: {(ra.stderr or ra.stdout).strip()[:160]}")
        return cid, True
    if fc is not None:
        return None, False
    cid = card_id(repo, num)
    dead = destroyed_ids(tasks_dir)
    if cid in dead or (source and str(source) in dead):
        log(f"{cid}: skipped (destroyed in destroyed.jsonl)")
        return None, False
    # Card prguard-harness-gate: the owner already has the question; mc-orphanheal looks again on its next run. For a job card only a
    # menu that names the PR counts: another question of the source card is no reason to leave the PR without a job.
    menu = open_menu(repo, num, (source,) if owner else ())
    if menu:
        log(f"{cid}: no card made: owner menu {menu.get('setId')} of card {menu.get('card')} is open for {pr_url(repo, num)}")
        return None, False
    if dry:
        log(f"[dry] would add {cid} ({'backlog, owner decision' if owner else 'planned'}) for {pr_url(repo, num)} ({why})")
        return cid, True
    env = {k: v for k, v in os.environ.items() if k != "PI_SESSION_FILE"}
    env["MC_BY"] = mc_by or os.environ.get("MC_ORPHAN_BY") or "mc-orphanheal"
    title = f"Finish PR #{num} ({repo.split('/')[-1]}): left open after card {source} ended"
    note = f"🧩 Orphaned follow-up (mc-orphanheal): {why} PR {pr_url(repo, num)}"
    if owner:
        note += " Owner decision: the PR proposes a change (ADR/proposal) or waits on the owner; autogrind does not start it."
    # Read before the card exists: a card is never `planned` without the rule, also when this process is killed during the read.
    harness = "" if owner else mc_pr_harness.reason(repo, num)
    if harness:
        note += f" {mc_pr_harness.job_rule(harness)}"
    r = subprocess.run([mc_bin, "add", cid, "backlog" if owner else "planned", area or "general", title, "--", note[:600]], env=env,
                       capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        log(f"{cid}: mc add FAILED: {(r.stderr or r.stdout).strip()[:200]}")
        return None, False
    rig_need, gl_gated = _resolve_rig_need()
    os.makedirs(tasks_dir, exist_ok=True)
    tpath = os.path.join(tasks_dir, cid + "-task.md")
    with open(tpath, "w") as f:
        f.write(task_text(repo, num, source, why, tier=tier, gitlab_gated=gl_gated,
                          harness=harness))
    eff_stack = stack or _created_card_stack(cid, tasks_dir)
    inherit_auto = inherit_autostart and should_inherit_autostart(
        items, source, area, stack=eff_stack, owner=owner, tasks_dir=tasks_dir
    )
    need_ok = True
    boat_ok = True
    risk_ok = True
    stack_ok = True
    # Write autostart LAST after risk=code, rigNeed/boat=off, and stack succeed so mc-autogrind never observes
    # planned+autostart=1 before risk/rig/stack routing fields are in place.
    for k, v in (("l", pr_url(repo, num)), ("task", tpath), ("risk", "code"),
                 *((("rigNeed", rig_need), ("boat", "off")) if rig_need else ()),
                 *((("stack", stack),) if stack else ()),
                 *((("owner", "1"),) if owner else ()), *((("src", src),) if src else ()),
                 *((("autostart", "1"),) if inherit_auto else ())):
        if k == "boat" and not need_ok:
            boat_ok = False
            continue
        if k == "autostart" and (not risk_ok or not stack_ok or (rig_need and not (need_ok and boat_ok))):
            continue
        cmd = [mc_bin, "field", cid, k, v]
        if k == "autostart":
            cmd.extend(["--from", "planned"])
        rf = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=30)
        if k == "risk" and rf.returncode != 0:
            risk_ok = False
            log(f"{cid}: field risk=code FAILED: {(rf.stderr or rf.stdout).strip()[:160]}")
        elif k == "rigNeed" and rf.returncode != 0:
            need_ok = False
            boat_ok = False
            log(f"{cid}: field rigNeed FAILED: {(rf.stderr or rf.stdout).strip()[:160]}")
        elif k == "boat" and rf.returncode != 0:
            boat_ok = False
            log(f"{cid}: field boat=off FAILED: {(rf.stderr or rf.stdout).strip()[:160]}")
        elif k == "stack" and rf.returncode != 0:
            stack_ok = False
            log(f"{cid}: field stack FAILED: {(rf.stderr or rf.stdout).strip()[:160]}")
        elif k == "autostart" and rf.returncode != 0:
            log(f"{cid}: field autostart=1 FAILED: {(rf.stderr or rf.stdout).strip()[:160]}")
    if owner:
        owner_ask(mc_bin, cid, repo, num, why, env, log, cards=(source,))
    return cid, True


_DISCORD_MSG_URL_RE = re.compile(r"^https://discord\.com/channels/\d+/\d+/\d+$")


def _proposal_qid(cid):
    """Stable question ID strictly <= 40 chars so `src/ask/ask-parse.ts` (.slice(0, 40)) never truncates or collides."""
    import hashlib
    h = hashlib.sha1(str(cid or "").encode("utf-8")).hexdigest()[:8]
    # safe (<=31) + "-" (1) + h (8) <= 40
    safe = re.sub(r"[^a-z0-9-]", "-", str(cid or "card").lower())[:31].strip("-") or "card"
    return f"{safe}-{h}"


def _extract_owner_ask_url(res, qid):
    """Extract `(url, kind)` from `/post` with unified precedence:
    `asks` -> `stillOpen` -> `alreadyAnswered` -> `decided` -> `none`. Never falls back to prose `res['url']`."""
    if not isinstance(res, dict):
        return "", "none"
    qid40 = str(qid or "")[:40]
    first_valid = ""
    q_count = 0
    for a in (res.get("asks") or []):
        if not isinstance(a, dict):
            continue
        for x in (a.get("questions") or []):
            if not isinstance(x, dict):
                continue
            q_count += 1
            u = str(x.get("url") or "").strip()
            if not _DISCORD_MSG_URL_RE.match(u):
                continue
            if not first_valid:
                first_valid = u
            if x.get("id") in (qid, qid40):
                return u, "asked"
    if q_count == 1 and first_valid:
        return first_valid, "asked"
    for x in (res.get("stillOpen") or []):
        if isinstance(x, dict):
            u = str(x.get("url") or "").strip()
            if _DISCORD_MSG_URL_RE.match(u):
                return u, "stillOpen"
    if res.get("alreadyAnswered"):
        return "", "alreadyAnswered"
    if res.get("decided"):
        return "", "decided"
    return "", "none"


def open_menu(repo, num, cards=(), menus=None):
    """The open owner menu that already covers this PR: it belongs to one of `cards`, it stands for one of them (the bot folds equal
    questions of several cards into one menu), or the text of an unanswered question holds the PR URL. Else None.
    Read from the bot, not from the `q` of a card: another tool can clear that link while the menu is open (card
    prguard-harness-gate, MR !375 on 2026-12-28). An unreadable record gives None: a second question costs one tap, a lost one
    hides a PR."""
    want, ids = (repo.lower(), str(num)), {str(c) for c in cards if c}
    for x in mc_steps.open_menus() if menus is None else menus:
        stood = [c for v in (x.get("standsFor") or {}).values() for c in v]
        if ids & {str(x.get("card") or ""), *map(str, stood)}:
            return x
        text = json.dumps(x.get("questions") or [], ensure_ascii=False)
        if any((_repo_key(m.group(1), m.group(2)).lower(), m.group(4)) == want for m in PR_URL.finditer(text)):
            return x
    return None


def menu_url(menu):
    """The Discord link of an open menu, or "" when the menu message or the server id is not known."""
    import mc_coord
    ids = menu.get("messageIds")
    msg = next(iter(ids.values()), "") if isinstance(ids, dict) else ""
    try:
        with open(mc_coord.BOT_CONFIG, encoding="utf-8") as f:
            guild = json.load(f).get("guildId")
    except (OSError, ValueError, AttributeError):
        guild = ""
    url = f"https://discord.com/channels/{guild}/{menu.get('channelId')}/{msg}"
    return url if _DISCORD_MSG_URL_RE.match(url) else ""


def owner_ask(mc_bin, cid, repo, num, why, env, log=print, cards=()):
    """ONE ask menu (merge / close / keep open) for an owner-decision PR; the card goes waiting with q + action, so it
    is never a silent row. MC_ORPHAN_POST_URL=off (tests) skips the post; the card then stays backlog + owner.
    `cards`: other cards of this PR. Card prguard-harness-gate: while an owner menu of one of them is open, nothing is posted
    (mc-orphanheal looks again on its next run); a PR that changes the harness gets `gate: harness` and is never auto-decided."""
    post = os.environ.get("MC_ORPHAN_POST_URL") or f"http://127.0.0.1:{os.environ.get('OMP_BOT_HTTP_PORT') or 47821}/post"
    if post == "off":
        return None
    menu = open_menu(repo, num, (cid,)) or open_menu(repo, num, cards)
    if menu:
        url = menu_url(menu) if menu.get("card") == cid else ""
        if not url:
            log(f"{cid}: no second question: owner menu {menu.get('setId')} of card {menu.get('card')} is open")
            return None
        return _wait_on_menu(mc_bin, cid, num, url, "already open", env, log)
    title = TITLES.get(f"{repo}#{num}", "")
    qid = _proposal_qid(cid)
    harness = mc_pr_harness.reason(repo, num)
    alert = f"{mc_pr_harness.ALERT} This PR can change how the agents work: {harness}. An agent never decides that.\n" if harness else ""
    url = pr_url(repo, num)
    q = {"id": qid, "question": (f"{alert}🧩 PR #{num} ({repo}){f': {title}' if title else ''} is open with no job. {why} "
                                 f"It proposes a change, so only you can decide. Pick one: should I merge it, close it, or leave it open?\n")[:1499 - len(url)].rstrip("\n") + f"\n{url}",
         "options": [{"label": "Merge the PR", "description": "Pick this if you want the change. I will rebase it, get CI green and merge it."},
                     {"label": "Close the PR", "description": "Pick this if you do not want the change. I will close it with a short reason."},
                     {"label": "Leave it open", "description": "Pick this to decide later. I do nothing and do not ask again."},
                     "✏️ Other (type or dictate a reply)"], "recommended": 0, "multi": False,
         **({"gate": "harness"} if harness else {})}
    import urllib.request
    body = {"card": cid, "channel": os.environ.get("MC_ORPHAN_ASK_CHANNEL") or "1450000000054525952",
            "text": "```ask\n" + json.dumps({"questions": [q]}, ensure_ascii=False) + "\n```"}
    try:
        res = json.loads(urllib.request.urlopen(urllib.request.Request(post, data=json.dumps(body).encode(),
                                                headers={"content-type": "application/json"}), timeout=60).read())
    except Exception as e:
        log(f"{cid}: owner ask post FAILED: {str(e)[:200]} (card stays backlog + owner)")
        return None
    url, kind = _extract_owner_ask_url(res, qid)
    if kind in ("alreadyAnswered", "decided"):
        ASKED[cid] = "already-answered" if kind == "alreadyAnswered" else "decided"
        log(f"{cid}: owner ask {kind}; not setting waiting")
        return None
    if not url:
        log(f"{cid}: owner ask posted but no valid menu url returned")
        return None
    return _wait_on_menu(mc_bin, cid, num, url, kind, env, log)


def _wait_on_menu(mc_bin, cid, num, url, kind, env, log):
    """Link the menu on the card and set it waiting. Returns the url, or None when mc failed (the link is then taken back)."""
    q_ok = False
    try:
        rq = subprocess.run([mc_bin, "q", cid, url], env=env, capture_output=True, text=True, timeout=30)
        if rq.returncode != 0:
            log(f"{cid}: owner ask {url} posted, mc q failed (rc {rq.returncode}); card NOT set waiting")
            return None
        q_ok = True
        rs = subprocess.run([mc_bin, "set", cid, "waiting", f"🧩 Owner decision for PR #{num}: merge, close or keep open.",
                             "--action", f"Answer the PR #{num} question: merge, close or keep open"],
                            env=env, capture_output=True, text=True, timeout=30)
        if rs.returncode != 0:
            subprocess.run([mc_bin, "q", cid, "-"], env=env, capture_output=True, text=True, timeout=30)
            log(f"{cid}: owner ask {url} posted, mc set waiting failed (rc {rs.returncode}); rolled back q")
            return None
    except (subprocess.TimeoutExpired, OSError) as e:
        if q_ok:
            try:
                subprocess.run([mc_bin, "q", cid, "-"], env=env, capture_output=True, text=True, timeout=30)
            except (subprocess.TimeoutExpired, OSError):
                pass
        log(f"{cid}: owner ask {url} posted, mc q/set failed: {e}")
        return None
    ASKED[cid] = url
    log(f"{cid}: owner ask {url} ({kind}, q rc {rq.returncode}, waiting rc {rs.returncode})")
    return url


def promise_card_id(source):
    return ("orphan-promise-" + re.sub(r"[^a-z0-9-]+", "-", source.lower()))[:80]


def ensure_promise_card(mc_bin, items, source, phrases, summary, area, tasks_dir, stack=None, src=None, dry=False, log=print):
    """One planned "check the promised step" card per receipt that promises later work without naming a PR
    ("Not deployed yet", "will deploy", "follow-up job needed"). Skipped when any non-done card already names the source
    card (it owns the step). Returns (card id, created)."""
    cid = promise_card_id(source)
    dead = destroyed_ids(tasks_dir)
    if cid in dead or (source and str(source) in dead):
        log(f"{cid}: skipped (destroyed in destroyed.jsonl)")
        return None, False
    for i in items:
        if i.get("id") == cid:
            return cid, False
        if i.get("id") != source and i.get("s") != "done" and re.search(rf"(?<![\w-]){re.escape(source)}(?![\w-])",
                                                                          " ".join(str(i.get(k) or "") for k in ("t", "n", "blockedBy"))):
            return i.get("id"), False
    if dry:
        log(f"[dry] would add {cid} (planned) for the receipt promise of {source}: {', '.join(phrases)}")
        return cid, True
    env = {**os.environ, "MC_BY": "mc-orphanheal"}
    note = f"🧩 Orphaned promise (mc-orphanheal): done receipt of {source} said: {', '.join(phrases)}; nothing owns it."
    r = subprocess.run([mc_bin, "add", cid, "planned", area or "general", f"Check the open step left by {source}", "--", note[:600]],
                       env=env, capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        log(f"{cid}: mc add FAILED: {(r.stderr or r.stdout).strip()[:200]}")
        return None, False
    os.makedirs(tasks_dir, exist_ok=True)
    tpath = os.path.join(tasks_dir, cid + "-task.md")
    with open(tpath, "w") as f:
        f.write(f"# Task: finish the step card {source} left open ({', '.join(phrases)})\nFlow: short\n"
                f"Source: done receipt of card {source}. Written by mc-orphanheal on {time.strftime('%Y-%m-%d')} "
                f"(card orphan-followup-pr-heal).\n\nReceipt text:\n> {summary[:600]}\n\n## Change\n"
                "- Check whether the promised step already happened (deploy live, follow-up done). If yes, record the "
                "evidence and close this card.\n- If not: do the step within the usual gates, or report why it cannot run.\n\n"
                "## Acceptance check\n- The promised step is done (live evidence) or closed with a reason.\n")
    for k, v in (("task", tpath), *((("stack", stack),) if stack else ()), *((("src", src),) if src else ())):
        subprocess.run([mc_bin, "field", cid, k, v], env=env, capture_output=True, text=True, timeout=30)
    return cid, True


# ---- Open-PR sweep (card safo-pr-card-sweep, owner 2026-11-29,
# https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001258291200): on 2026-11-29, 24 of 31
# open owner PRs were linked by no card, and mc-prwatch / mc-orphanheal act only on card-linked PRs. The sweep lists
# every open PR/MR of the owner accounts (GitHub search + rig GitLab), treats a PR as owned when a non-done card names
# its URL, its text has the id of a non-done card ("Card: <id>"), or a live job claims it or its branch, and lists the rest on ONE digest card.
CARD_LINE = re.compile(r"^[\s>*_-]*Card[*_]*\s*:[\s`*_]*([a-z0-9][\w.-]{1,80}?)[`*_.,;]*\s*$", re.I | re.M)
# Weaker forms need a hyphen in the id (a plain word is prose): "Card: <id> (text)" and "Card: <id>. More text",
# "Card <id>." alone on a line, "(card <id>)" in a title.
_CARD_ID = r"[`*_]*([a-z0-9]+(?:-[a-z0-9]+)+)(?![\w-]|\.\w)"
CARD_TEXT = re.compile(rf"^[ \t>*_-]*Card[*_]*[ \t]*:[*_]*[ \t]*{_CARD_ID}[`*_]*[ \t]*[.,;(]", re.I | re.M)
CARD_BARE = re.compile(rf"^[ \t>*_-]*Card[ \t]+{_CARD_ID}[`*_.,;]*[ \t]*$", re.I | re.M)
CARD_PAREN = re.compile(rf"\(card[ \t:]+{_CARD_ID}`?\)", re.I)
SWEEP_CARD = "pr-sweep-unowned"
# Rig GitLab users that open MRs for the owner: root (agent pushes, also the GitLab dependabot runner) and jsward.
GITLAB_AUTHORS = {a.strip().lower() for a in (os.environ.get("MC_GITLAB_AUTHORS") or "root,jsward,owner").split(",") if a.strip()}
DEPS_TITLE = re.compile(r"^(?:draft:\s*)?(?:chore|build|fix)\(deps(?:-dev)?\)|^bump ", re.I)


def card_from_body(body, title=""):
    """The card id that a PR/MR names, or None: its 'Card: <id>' line (mc-spawn writes it), else a 'Card <id>.' line, else
    the only '(card <id>)' of the title. In a body '(card <id>)' is often a mention of other work, so it does not count."""
    body = (body or "").replace("\r\n", "\n")  # text edited on the GitHub page
    m = CARD_LINE.search(body) or CARD_TEXT.search(body) or CARD_BARE.search(body)
    if m:
        return m.group(1)
    ids = {x.lower() for x in CARD_PAREN.findall(title or "")}
    return ids.pop() if len(ids) == 1 else None


def _gh_search(args, timeout=60):
    r = subprocess.run(["gh", "search", "prs", "--state", "open", "--archived=false", "--limit", "200", *args,
                        "--json", "url,number,title,body,repository,isDraft,updatedAt"], capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f"gh search prs {' '.join(args)}: {r.stderr.strip()[:160]}")
    rows = json.loads(r.stdout or "[]")
    if len(rows) >= 200:
        raise RuntimeError(f"gh search prs {' '.join(args)}: 200 results, list may be cut off")
    return rows


def open_prs(timeout=60):
    """[{repo, num, url, title, body, draft, updated, head}] for every open PR/MR of the owner accounts. head is the source
    branch; None for GitHub, whose search does not give it (claim_owners reads it when it needs it).
    Raises RuntimeError when a source cannot be read (the caller must not call a partial list complete).
    MC_ORPHAN_SWEEP = fixture JSON list of the same dicts (tests)."""
    fx = os.environ.get("MC_ORPHAN_SWEEP")
    if fx:
        with open(fx) as f:
            return json.load(f)
    out, seen = [], set()
    # PRs the owner account opened (agents open them with its gh login); bot PRs (dependabot, renovate) are excluded:
    # nobody cards them, and on 2026-11-29 they were ~200 of 233 open PRs in owner repos.
    authors = mc_pr_owners.authors()
    if not authors:
        raise RuntimeError("MC_PR_OWNERS names no account, so there is no PR author to search")
    for q in [["--author", o] for o in authors]:
        for d in _gh_search(q, timeout):
            repo = (d.get("repository") or {}).get("nameWithOwner") or ""
            key = f"{repo}#{d.get('number')}"
            if not repo or key in seen:
                continue
            seen.add(key)
            out.append({"repo": repo, "num": str(d["number"]), "url": d.get("url") or pr_url(repo, d["number"]),
                        "title": d.get("title") or "", "body": d.get("body") or "", "draft": bool(d.get("isDraft")),
                        "updated": d.get("updatedAt") or "", "head": None})
    out += _gitlab_open_mrs(min(timeout, 20))
    return out


def _gitlab_archived_projects(tok, timeout=60):
    import urllib.request
    ids, paths, page = set(), set(), 1
    while page <= 20:
        u = f"{GITLAB_API}/projects?archived=true&simple=true&per_page=100&page={page}"
        try:
            with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
                rows = json.load(r)
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f"rig GitLab archived projects: {type(e).__name__}")
        for p in rows:
            if p.get("id") is not None:
                ids.add(p["id"])
            if p.get("path_with_namespace"):
                paths.add(p["path_with_namespace"].lower())
        if len(rows) < 100:
            return ids, paths
        page += 1
    raise RuntimeError("rig GitLab archived projects: over 20 pages, list may be cut off")


def _gitlab_open_mrs(timeout=60):
    import urllib.request
    try:
        tok = open(os.path.expanduser("~/.config/gitlab-rig/token")).read().strip()
    except OSError as e:
        raise RuntimeError(f"rig GitLab token unreadable: {type(e).__name__}")
    archived_ids, archived_paths = _gitlab_archived_projects(tok, timeout)
    out, page = [], 1
    while page <= 20:
        u = f"{GITLAB_API}/merge_requests?state=opened&scope=all&per_page=100&page={page}"
        try:
            with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
                rows = json.load(r)
        except Exception as e:  # noqa: BLE001
            raise RuntimeError(f"rig GitLab MR list: {type(e).__name__}")
        for d in rows:
            if ((d.get("author") or {}).get("username") or "").lower() not in GITLAB_AUTHORS or DEPS_TITLE.match(d.get("title") or ""):
                continue  # imported GitHub PRs (placeholder users, already listed from GitHub) and dependency bumps
            if d.get("project_id") in archived_ids:
                continue
            path = ((d.get("references") or {}).get("full") or "").split("!")[0] or ""
            if not path or path.lower() in archived_paths:
                continue
            repo = f"gitlab:{path}"
            out.append({"repo": repo, "num": str(d.get("iid")), "url": pr_url(repo, d.get("iid")), "title": d.get("title") or "",
                        "body": d.get("description") or "", "draft": bool(d.get("draft") or d.get("work_in_progress")),
                        "updated": d.get("updated_at") or "", "head": d.get("source_branch") or ""})
        if len(rows) < 100:
            return out
        page += 1
    raise RuntimeError("rig GitLab MR list: over 20 pages, list may be cut off")


# ---- live claims as owners (card orphan-sweep-skip-live-claims): on 2026-12-28 all 5 owner PRs in the list had a live job.
HEADS_BUDGET_S = 40  # all head-branch reads of one sweep: mc-tick kills the step at 200 s


def live_claims(mc_bin, coord, timeout=20):
    """The live pr: and branch: claims. `mc claims` applies the liveness rules (mc_coord.dead_reason).
    Raises RuntimeError when they cannot be read (else every claimed PR would look unowned). coord: path of coord.json;
    mc reads a damaged one as "no claims", so it is checked here."""
    try:
        if os.path.exists(coord):
            with open(coord) as f:
                json.load(f)["claims"]
        r = subprocess.run([mc_bin, "claims", "--json"], capture_output=True, text=True, timeout=timeout)
        if r.returncode != 0:
            raise RuntimeError(f"mc claims: {(r.stderr or r.stdout).strip()[:160]}")
        return [c for c in json.loads(r.stdout) if c["resource"].startswith(("pr:", "branch:")) and c["card"] != SWEEP_CARD]
    except (subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError) as e:
        raise RuntimeError(f"mc claims: {type(e).__name__}")


def checkout_names():
    """{repo key in lower case: {folder names}} of the main checkouts ~/Github/<category>/<name>. Claims use the folder
    name (mc_coord), which can differ from the repo name: ~/Github/example-org/os is ExampleOrgAltAI/example-org-os."""
    import glob
    import mc_repo_route
    out = {}
    for p in glob.glob(os.path.expanduser("~/Github/*/*")):
        if not os.path.isdir(os.path.join(p, ".git")):  # a worktree has a .git file
            continue
        for u in sum(_git_remote_urls(p).values(), []):
            host, org, name = mc_repo_route.parse_remote_url(u) or ("", "", "")
            if host == "github":
                key = mc_pr_owners.github_slug(f"{org}/{name}")
            elif host == "gitlab-rig":
                key = f"gitlab:{org}/{name}"
            else:
                continue
            out.setdefault(key.lower(), set()).add(os.path.basename(p).lower())
    return out


def _github_heads(repo, timeout=20):
    """{PR number: head branch} of the open PRs that the owner accounts have in a GitHub repo (an upstream repo can have
    thousands of others)."""
    out = {}
    for author in mc_pr_owners.authors():
        try:
            r = subprocess.run(["gh", "pr", "list", "-R", repo, "--state", "open", "--author", author, "--limit", "200",
                                "--json", "number,headRefName"], capture_output=True, text=True, timeout=timeout)
            rows = json.loads(r.stdout or "[]") if r.returncode == 0 else None
        except (subprocess.TimeoutExpired, OSError, ValueError) as e:
            raise RuntimeError(f"gh pr list {repo}: {type(e).__name__}")
        if rows is None or len(rows) >= 200:
            raise RuntimeError(f"gh pr list {repo}: {'200 results, list may be cut off' if rows else r.stderr.strip()[:160]}")
        out.update({str(d["number"]): d.get("headRefName") or "" for d in rows})
    return out


def claim_owners(prs, claims, folders=None, budget=HEADS_BUDGET_S):
    """(owned, links). owned: {"repo#n"} of the PRs that a live claim holds: pr:<repo>#<n>, or the head branch
    (branch:<repo>:<head>). <repo> is the full name, its last part, or the folder name of a checkout. One claim that fits
    PRs of two repos owns none of them, so pass every open PR. links: {"repo#n": card id} where one card holds the PR and
    that card holds no other open PR (by a claim or by its id in the PR text), so the PR can be its PR link. budget: seconds
    for the head-branch reads. Raises RuntimeError when a head branch cannot be read."""
    held = {}
    for c in claims:
        res = c["resource"].lower()
        if not res.startswith("branch:") or res.rpartition(":")[2] not in ("main", "master"):  # held to merge, not to own
            held[res] = c["card"]
    if not held:
        return set(), {}
    folders = checkout_names() if folders is None else folders
    branch_repos = {r[len("branch:"):].rpartition(":")[0] for r in held if r.startswith("branch:")}
    hits, heads, end = {}, {}, time.monotonic() + budget  # hits: claimed resource -> {(repo, PR key)}
    for p in prs:
        repo, key = p["repo"].lower(), f"{p['repo']}#{p['num']}"
        names = {repo, repo.rpartition(":")[2], repo.split("/")[-1], *folders.get(repo, ())}
        head = p.get("head")
        if head is None and names & branch_repos:
            if repo not in heads:
                left = end - time.monotonic()
                if left <= 0:
                    raise RuntimeError(f"head branches: no time left")
                heads[repo] = _github_heads(p["repo"], min(20, left))
            head = heads[repo].get(str(p["num"]))
        for n in names:
            for res in (f"pr:{n}#{p['num']}", f"branch:{n}:{head.lower()}" if head else None):
                if res in held:
                    hits.setdefault(res, set()).add((repo, key))
    owned, cards, keys = set(), {}, {}  # cards of each PR and PRs of each card; an unclear claim counts here too
    for p in prs:
        keys.setdefault(card_from_body(p.get("body"), p.get("title")), set()).add(f"{p['repo']}#{p['num']}")
    for res, found in hits.items():
        for _, key in found:
            cards.setdefault(key, set()).add(held[res])
            keys.setdefault(held[res], set()).add(key)
        if len({repo for repo, _ in found}) == 1:
            owned |= {key for _, key in found}
    return owned, {k: c for k in owned for c in cards[k] if len(cards[k]) == 1 and len(keys[c]) == 1}


def unowned_prs(items, prs):
    """The PRs no live card owns: no non-done card names the PR (URL or canonical follow-up id) and the card id in the
    PR text (card_from_body) names no existing non-done card. Each row gets 'card' (that id or None)."""
    by_id = {i.get("id"): i for i in items}
    out = []
    for p in prs:
        if owning_cards(items, p["repo"], p["num"]):
            continue
        cid = card_from_body(p.get("body"), p.get("title"))
        if cid and (by_id.get(cid) or {}).get("s") not in (None, "done"):
            continue
        out.append({**p, "card": cid})
    return out


def digest_text(rows, when):
    """Markdown list for the digest file: one line per unowned PR, own repos first."""
    lines = [f"# Open PRs/MRs with no live card ({len(rows)}) - {when}", "",
             "Written by mc-orphanheal (card safo-pr-card-sweep). A PR leaves this list when a non-done card names its URL "
             "(`mc field <card> l <url>`), its body has a `Card: <id>` line for a non-done card, or a live job claims it "
             "(`mc claim <card> pr:<repo>#<n>`) or its branch.", ""]
    for own in (True, False):
        part = [r for r in rows if own_repo(r["repo"]) == own]
        if not part:
            continue
        lines.append("## Owner repos" if own else "## Upstream repos (wait on their maintainers)")
        for r in sorted(part, key=lambda r: (r["repo"], int(r["num"]) if str(r["num"]).isdigit() else 0)):
            extra = f" (Card: {r['card']} is done or missing)" if r.get("card") else ""
            lines.append(f"- {r['url']} {'[draft] ' if r.get('draft') else ''}{(r.get('title') or '')[:90]}"
                         f" (updated {str(r.get('updated') or '')[:10]}){extra}")
        lines.append("")
    return "\n".join(lines)
