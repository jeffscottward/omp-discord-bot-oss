"""Which repos and PR authors belong to the owner (card gr-org-rename-pr-tools). One copy for fm-prwatch, fm_orphans,
fm_prguard, fm_missing_repo and fm_boat (scripts/fm_pr_owners.py links here).

FM_PR_OWNERS is a comma list and replaces the default. An entry is an account ("owner", every repo of it) or one repo ("ExampleOrgAltAI/docs").
GitHub renamed the org ExampleOrgAI to ExampleOrgAltAI on 2026-12-11. Anyone can register the old name, so it is never an owner on
GitHub. The owner archived the other Example Org projects (2026-12-27), so the org is listed repo by repo. The group on the rig
GitLab server keeps the old name.
"""
import os

EXAMPLE_ORG_GITHUB_ORG = "ExampleOrgAltAI"
EXAMPLE_ORG_GITLAB_GROUP = "ExampleOrgAI"
DEFAULT_OWNERS = f"owner,{EXAMPLE_ORG_GITHUB_ORG}/example-org-os,{EXAMPLE_ORG_GITHUB_ORG}/docs"


def _entries():
    raw = os.environ.get("FM_PR_OWNERS") or DEFAULT_OWNERS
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


def archived_example_org(slug):
    """True for a Example Org project ("owner/name") that is not in FM_PR_OWNERS: the owner archived it, although its host
    still lists it as active. A GitLab project has the same name as its GitHub repo."""
    owner, _, name = str(slug or "").partition("/")
    return is_example_org_owner(owner) and not own_repo(f"{EXAMPLE_ORG_GITHUB_ORG}/{name}")
