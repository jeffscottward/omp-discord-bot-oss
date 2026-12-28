"""Which repos and PR authors belong to the owner (card gr-org-rename-pr-tools). One copy for mc-prwatch, mc_orphans,
mc_prguard, mc_missing_repo and mc_boat (scripts/mc_pr_owners.py links here).

MC_PR_OWNERS is a comma list and replaces the default. An entry is an account ("owner", every repo of it) or one repo ("ExampleOrgAltAI/docs").
GitHub renamed the org ExampleOrgAI to ExampleOrgAltAI on 2026-12-11. Anyone can register the old name, so it is never an owner on
GitHub. The owner archived the other Example Org projects (2026-12-27), so the org is listed repo by repo. The group on the rig
GitLab server keeps the old name.
"""
import json
import os
import time

EXAMPLE_ORG_GITHUB_ORG = "ExampleOrgAltAI"
EXAMPLE_ORG_GITLAB_GROUP = "ExampleOrgAI"
DEFAULT_OWNERS = f"owner,{EXAMPLE_ORG_GITHUB_ORG}/example-org-os,{EXAMPLE_ORG_GITHUB_ORG}/docs"


def _entries():
    raw = os.environ.get("MC_PR_OWNERS") or DEFAULT_OWNERS
    return [e.strip() for e in raw.split(",") if e.strip()]


def authors():
    """The owner accounts, as written. A repo entry is no account: GitHub search fails on an author that does not exist."""
    return [e for e in _entries() if "/" not in e]


def own_repo(repo):
    """True when the owner controls this repo: "owner/name" on GitHub, "gitlab:path" on the rig, "gitlabcom:path" (accounts only)."""
    host, _, path = repo.rpartition(":")
    path = path.lower()
    owner = path.split("/")[0]
    if host == "gitlab" and owner == EXAMPLE_ORG_GITLAB_GROUP.lower():
        return True
    entries = {e.lower() for e in _entries()}
    return owner in entries or (host == "" and path in entries)


def is_example_org_owner(owner):
    """True for the GitHub org and the GitLab group."""
    return str(owner or "").lower() in (EXAMPLE_ORG_GITHUB_ORG.lower(), EXAMPLE_ORG_GITLAB_GROUP.lower())


def github_slug(slug):
    """The GitHub "owner/name" with the current org name, for a slug that a person typed or an old menu holds."""
    owner, sep, name = str(slug or "").partition("/")
    return f"{EXAMPLE_ORG_GITHUB_ORG}/{name}" if sep and is_example_org_owner(owner) else str(slug or "")


CI_RESTART_MAX_MS = 3 * 3600_000  # mc_ci_fallback tries for about 2 hours; an older entry hides no real result


def ci_restarting(repo, num):
    """Card gr-ci-boat-wallet-fallback: True while scripts/mc_ci_fallback.py cancels the CI of this PR, closes it and opens
    it again, and for 10 minutes after the start (a reader can hold an answer from that time, and the new checks can be
    missing). A closed PR or a cancelled check is no result then. An unfinished restart counts for 3 hours at most."""
    path = os.path.join(os.environ.get("MC_SPAWN_STATE") or os.path.expanduser("~/.local/state/mc-spawn"), "ci-fallback.json")
    try:
        with open(path, encoding="utf-8") as f:
            st = json.load(f)
        e = st["prs"][str(num)]
        age = time.time() * 1000 - e["atMs"]
        return st["repo"].lower() == repo.lower() and age < (600_000 if e["step"] == "done" else CI_RESTART_MAX_MS)
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return False


def archived_example_org(slug):
    """True for a Example Org project ("owner/name") that is not in MC_PR_OWNERS: the owner archived it, although its host
    still lists it as active. A GitLab project has the same name as its GitHub repo."""
    owner, _, name = str(slug or "").partition("/")
    return is_example_org_owner(owner) and not own_repo(f"{EXAMPLE_ORG_GITHUB_ORG}/{name}")
