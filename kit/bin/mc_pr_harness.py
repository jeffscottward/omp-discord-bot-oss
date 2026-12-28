"""Does a PR/MR change the harness? (card prguard-harness-gate)

Owner rule 2026-12-10: a change of the harness, the review gate, agent rules, skills, prompts or the auto-decider is never
auto-decided. Incident 2026-12-28: the PR guard asked "merge, close or leave open" about MR !375, which changes the review gate,
without a gate, and the bot picked "Merge the PR" by itself. mc_orphans.owner_ask and the run-cap menu of mc_prguard ask here
first. Unsure counts as a harness change: a wrong match costs one tap, a miss lets an agent change its own rules.
"""
import json
import os
import re
import subprocess
import time

import mc_gates

ALERT = "🚨⚠️"
UNREAD = "I could not read all of its changed files, so I treat it as a harness change"

# Repos that hold the harness itself. Everything in them counts, except docs/: a list of "safe" harness files would go stale unseen.
HARNESS_REPO = re.compile(r"(?:^|[-_.])(?:omp|harness|skills?|agents?)(?:[-_.]|$)"
                          r"|^(?:ci-config|elephant-goldfish-model|oh-my-pi(?:-.*)?|pi-plugins|cursor-plugins)$", re.I)
# In any repo: the files that agents load by name.
HARNESS_FILE = re.compile(
    r"(?:^|/)(?:AGENTS|CLAUDE|GEMINI|SKILL)(?:[.-][\w.-]*)?\.md$"
    r"|(?:^|/)(?:\.cursorrules|\.windsurfrules|copilot-instructions\.md|\.?mcp\.json)$"
    r"|(?:^|/)\.(?:omp|claude|codex|cursor|agents?|pi|gemini)/", re.I)
# In any repo, outside docs/ (a plan about the review gate is no gate): skills, prompts, agents, deciders and review gates by their usual names.
HARNESS_PART = re.compile(
    r"(?:^|/)(?:skills?|prompts?|agents|personas?)/"
    r"|(?:^|[/_.-])(?:prompts?|personas?|(?:auto-?)?decider|review[-_]?(?:gate|freshness)|mc_review\w*)(?:[/_.-]|$)", re.I)
HARNESS_TITLE = re.compile(r"\b(?:review|merge)[- ]gates?\b|\bauto[- ]?decid(?:er|e|es|ing)\b|\bdecider\b|\bagent[- ](?:rules?|instructions?|behaviou?rs?)\b"
                           r"|\b(?:system|agent)[- ]prompts?\b|\bAGENTS\.md\b|\bCLAUDE\.md\b|\bSKILL\.md\b", re.I)
ALERT_RX = re.compile(r"🚨\s*⚠|⚠\ufe0f?\s*🚨")


def _fixture_facts(key):
    """(True, facts) when a test fixture replaces the network: MC_ORPHAN_GH, entry {"title", "body", "branch", "labels", "files"}."""
    fx = os.environ.get("MC_ORPHAN_GH")
    if not fx:
        return bool(os.environ.get("MC_PRGUARD_GH")), None
    try:
        with open(fx, encoding="utf-8") as f:
            v = json.load(f).get(key)
    except (OSError, ValueError, AttributeError):
        return True, None
    return True, v if isinstance(v, dict) and isinstance(v.get("files"), list) else None


def _gitlab_facts(path, num, timeout):
    import urllib.parse
    import urllib.request
    import mc_orphans
    with open(os.path.expanduser("~/.config/gitlab-rig/token"), encoding="utf-8") as f:
        tok = f.read().strip()
    # access_raw_diffs: without it GitLab leaves files out of a large diff.
    u = f"{mc_orphans.GITLAB_API}/projects/{urllib.parse.quote(path, safe='')}/merge_requests/{num}/changes?access_raw_diffs=true"
    with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
        d = json.load(r)
    ch = d["changes"]
    if d.get("overflow") or str(d.get("changes_count")) != str(len(ch)):  # "1000+" = cut
        return None
    return {"title": d.get("title"), "body": d.get("description"), "branch": d.get("source_branch"), "labels": d.get("labels"),
            "files": [p for c in ch for p in (c.get("new_path"), c.get("old_path")) if p]}


def _github_facts(repo, num, timeout):
    end = time.monotonic() + timeout  # one deadline for both calls

    def gh(*args):
        r = subprocess.run(["gh", "api", *args], capture_output=True, text=True, timeout=max(0.1, end - time.monotonic()))
        if r.returncode != 0:
            raise OSError(r.stderr[:200])
        return r.stdout
    d = json.loads(gh(f"repos/{repo}/pulls/{num}"))
    rows = [json.loads(x) for x in gh("--paginate", f"repos/{repo}/pulls/{num}/files?per_page=100", "--jq",
                                      ".[] | [.filename, .previous_filename] | tojson").splitlines() if x.strip()]
    if len(rows) != d["changed_files"]:  # GitHub lists at most 3000 files
        return None
    return {"title": d.get("title"), "body": d.get("body"), "branch": (d.get("head") or {}).get("ref"),
            "labels": [x.get("name") for x in d.get("labels") or []], "files": [p for row in rows for p in row if p]}


def pr_facts(repo, num, timeout=15):
    """{"title", "body", "branch", "labels", "files"} of a PR/MR (`files`: old and new names), or None when it cannot be read in full."""
    fixture, facts = _fixture_facts(f"{repo}#{num}")
    if fixture:
        return facts
    try:
        if repo.startswith("gitlab:"):
            return _gitlab_facts(repo[7:], num, timeout)
        return None if repo.startswith("gitlabcom:") else _github_facts(repo, num, timeout)
    except Exception:  # noqa: BLE001  any failed or odd answer = not read = a harness change
        return None


def harness_reason(repo, facts):
    """Why this PR counts as a harness change (one clause for the owner), or "" for an ordinary PR."""
    files = [str(f) for f in (facts or {}).get("files") or []]
    if not files:
        return UNREAD
    own = HARNESS_REPO.search(repo.rstrip("/").split("/")[-1])
    hit = next((f for f in files if HARNESS_FILE.search(f) or (not f.startswith("docs/") and (own or HARNESS_PART.search(f)))), None)
    if hit:
        return f"it changes `{hit[-120:]}`"
    # The description counts only with the alert sign: "Tests pass, as AGENTS.md says" is no harness change.
    head = "\n".join(str(x or "") for x in (facts.get("title"), facts.get("branch"), *(facts.get("labels") or [])))
    m = HARNESS_TITLE.search(head) or mc_gates.harness_change(head) or ALERT_RX.search(f"{head}\n{facts.get('body') or ''}")
    return f'its title or description says "{m.group(0).strip()[:80]}"' if m else ""


def reason(repo, num):
    return harness_reason(repo, pr_facts(repo, num))


def job_rule(why):
    """The line for a job that finishes a harness PR. No "never" or "do not" here: mc_gates.owner_said_no would read the note as his no."""
    return (f'{ALERT} Harness change ({why}): ask the owner before you merge or deploy it, with an ask menu that has '
            f'"gate": "harness" and a question that starts with {ALERT}.')
