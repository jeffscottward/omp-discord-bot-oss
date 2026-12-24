"""fm_ciinfra: one shared card for a CI failure that comes from the runner (card fm-stuck-states-forensic (d), 2026-11-19).

On 2026-11-17 GitHub's ubuntu-latest image dropped python3.12 ("CPython 3.12 is required"). Every vertex-research-public PR
failed CI, the PR cards went blocked one by one, and no card owned the shared cause (RC6).

fm-prwatch calls check() for an open PR whose checks fail. For each failed GitHub Actions run (once per run id) it reads
`gh run view <id> --log-failed` and matches config/ci-infra-signatures.json. On a match:
- the repo's default branch has a successful run newer than the failed run -> the cause is already fixed: the card gets
  the note "[ci-infra <sig> fixed on the base: resume, update the branch, rerun CI]" and, when no job works on it
  (blocked or partial), moves to planned so fm-autogrind resumes it;
- else -> one planned card `ci-infra-<repo>-<sig>` (risk code, a task file) is made once, and the PR card gets it in
  blockedBy. fm-audit F1 moves the PR card to planned when that card is done.
Unknown failures stay normal code failures. At most MAX_LOGS log reads per run (GitHub API cost).
"""
import json
import os
import re
import subprocess
import time

import fm_gates

HERE = os.path.dirname(os.path.realpath(__file__))
SIGS = os.environ.get("FM_CIINFRA_SIGS") or os.path.join(HERE, "..", "..", "config", "ci-infra-signatures.json")
MAX_LOGS = int(os.environ.get("FM_CIINFRA_MAX_LOGS") or 3)
RUN_URL = re.compile(r"/actions/runs/(\d+)")
_BUDGET = [MAX_LOGS]  # log reads left in this process (one fm-prwatch run)


def signatures(path=None):
    try:
        with open(path or SIGS, encoding="utf-8") as f:
            return [dict(s, rx=re.compile(s["re"], re.I)) for s in json.load(f).get("signatures") or []]
    except (OSError, ValueError, KeyError, re.error):
        return []


def match(log_text, sigs):
    """The first signature whose pattern is in the log, else None."""
    for s in sigs:
        if s["rx"].search(log_text or ""):
            return s
    return None


def failed_runs(pr):
    """Run ids of the PR's failed GitHub Actions checks (from gh pr view statusCheckRollup)."""
    out = []
    for c in pr.get("statusCheckRollup") or []:
        if c.get("workflowName") == "review-freshness":
            continue  # a missing or stale PR review line, never CI infrastructure (card safo-review-sha-ci-mr)
        if str(c.get("conclusion") or c.get("state") or "").upper() in ("FAILURE", "ERROR", "TIMED_OUT", "STARTUP_FAILURE"):
            m = RUN_URL.search(str(c.get("detailsUrl") or c.get("targetUrl") or ""))
            if m and m.group(1) not in out:
                out.append(m.group(1))
    return out


def _gh(args, timeout=60):
    try:
        r = subprocess.run(["gh", *args], capture_output=True, text=True, timeout=timeout)
        return r.returncode, r.stdout
    except (subprocess.TimeoutExpired, OSError):
        return 1, ""


def run_log(repo, run_id):
    rc, out = _gh(["run", "view", run_id, "-R", repo, "--log-failed"], timeout=90)
    return out[-400_000:] if rc == 0 else None


def run_time(repo, run_id):
    """(created_at, workflow_id) of a run, "" parts when unreadable."""
    rc, out = _gh(["api", f"repos/{repo}/actions/runs/{run_id}", "--jq", '"\\(.created_at) \\(.workflow_id)"'])
    parts = out.split() if rc == 0 else []
    return (parts[0] if parts else "", parts[1] if len(parts) > 1 else "")


def base_green_after(repo, when):
    """True when the repo's default branch has a successful run OF THE SAME WORKFLOW created after the failed run
    (review M3: a green docs or lint workflow proves nothing). when = (created_at, workflow_id)."""
    created_at, workflow = when if isinstance(when, tuple) else (when, "")
    rc, out = _gh(["api", f"repos/{repo}", "--jq", ".default_branch"])
    branch = out.strip() if rc == 0 else ""
    if not branch or not created_at or not workflow:
        return False
    rc, out = _gh(["run", "list", "-R", repo, "--branch", branch, "--workflow", workflow, "--limit", "10",
                   "--json", "conclusion,createdAt"])
    try:
        runs = json.loads(out) if rc == 0 else []
    except ValueError:
        return False
    return any(r.get("conclusion") == "success" and str(r.get("createdAt")) > created_at for r in runs)


def local_path(repo):
    """~/Github/<category>/<name> for a GitHub owner/name, if one main checkout exists (no worktrees)."""
    import glob
    name = repo.split("/")[-1]
    for p in sorted(glob.glob(os.path.expanduser(f"~/Github/*/{name}"))):
        if os.path.isdir(os.path.join(p, ".git")):
            return p.replace(os.path.expanduser("~"), "~", 1)
    return ""


def card_id(repo, sig):
    """ci-infra-<owner>-<name>-<signature> (EGM review: the owner keeps same-name repos apart)."""
    return "ci-infra-" + re.sub(r"[^a-z0-9]+", "-", repo.lower()).strip("-") + "-" + sig["id"]


def rerun(repo, run_id):
    rc, _ = _gh(["run", "rerun", run_id, "--failed", "-R", repo], timeout=60)
    return rc == 0


def task_text(cid, repo, sig, pr_cards, local_repo):
    return (f"# {sig['title']} ({repo})\n\nFlow: full\nCard: {cid}\nRepo: {local_repo or '~/Github/<repo>'}\nRisk: code\n"
            f"Deploy: none\n\n## Problem\nfm-prwatch matched the CI infra signature `{sig['id']}` (`{sig['re'][:120]}`) in the "
            f"failed CI log of these PR cards: {', '.join(pr_cards)}. The failure comes from the runner, not from the "
            "code.\n\n## Steps\n1. Confirm the cause in the failed run log of one PR (gh run view <id> --log-failed).\n"
            "2. Fix the CI workflow or runner setup on a branch (for example pin the runner image or install the tool).\n"
            "3. Get the default branch CI green.\n4. Write the receipt; fm-audit then resumes the waiting PR cards.\n\n"
            "## Acceptance check\n- The default branch CI run is green with the fix.\n- The signature no longer appears "
            "in a new run.\n")


def check(card, repo, num, pr, st, fm, tasks_dir, local_repo="", now=None, gh=None):
    """Handle one failing PR. st = fm-prwatch state (keys ciScanned, ciInfra). fm(argv) -> (ok, out). gh = test hook
    {log(repo, run), time(repo, run), green(repo, created_at)}. Returns a short log line or ""."""
    gh = gh or {"log": run_log, "time": run_time, "green": base_green_after}
    sigs = signatures()
    scanned = st.setdefault("ciScanned", {})
    while len(scanned) > 500:  # keep the newest 500 run ids
        scanned.pop(next(iter(scanned)))
    infra = st.setdefault("ciInfra", {})
    for k in [k for k, v in infra.items() if (now or time.time()) - float(v.get("at") or 0) > 14 * 86400]:
        del infra[k]  # review M2: no unbounded growth
    for run in failed_runs(pr):
        key = f"{repo}#{run}"
        if key in scanned or _BUDGET[0] <= 0:
            continue
        _BUDGET[0] -= 1
        text = gh["log"](repo, run)
        if text is None:
            continue  # unreadable now: try again next run
        sig = match(text, sigs)
        scanned[key] = sig["id"] if sig else ""
        if not sig:
            continue
        cid = card["id"]
        if sig.get("transient"):
            # EGM review: a lost runner is gone on the next run: rerun the failed jobs once (this run id is in
            # ciScanned, so never twice) and make no card.
            ok = (gh.get("rerun") or rerun)(repo, run)
            return f"{cid}: CI infra {sig['id']} (transient) in run {run}: rerun {'started' if ok else 'failed'}"
        if gh["green"](repo, gh["time"](repo, run)):
            mark = f"[ci-infra {sig['id']} fixed on the base: resume, update the branch, rerun CI]"
            n = str(card.get("n") or "")
            if mark not in n and card.get("s") in ("blocked", "partial") and not card.get("q"):
                fm(["set", cid, "planned", fm_gates.cut_note(n + " " + mark), "--from", card["s"]])
                return f"{cid}: CI infra {sig['id']} already fixed on the base -> planned (resume)"
            return f"{cid}: CI infra {sig['id']} already fixed on the base"
        gate = card_id(repo, sig)
        info = st.setdefault("ciInfra", {}).setdefault(gate, {"sig": sig["id"], "repo": repo, "cards": {}})
        info["at"] = now or time.time()  # review r2 N3: refreshed on each match, so an active entry is never pruned
        info["cards"][cid] = {"pr": num, "run": run}
        # Review r2 N3: always read the shared card: missing -> make it; done -> reopen it (the cause came back).
        ok, out = fm(["get", gate])
        try:
            obj = json.loads(out) if ok else None
        except ValueError:
            obj = None
        gs = obj.get("s") if isinstance(obj, dict) else None
        info["made"] = gs is not None
        if gs == "done":
            fm(["set", gate, "planned", f"fm-prwatch: signature {sig['id']} again in run {run} of PR #{num} "
                                        f"(card {cid}); reopened.", "--from", "done"])
        if not info.get("made"):
            tp = os.path.join(tasks_dir, gate + ".md")
            with open(tp, "w", encoding="utf-8") as f:
                f.write(task_text(gate, repo, sig, sorted(info["cards"]), local_repo))
            ok, _ = fm(["add", gate, "planned", "infra", f"CI infra: {sig['title']} ({repo})", "--risk", "code",
                        "--", f"fm-prwatch (card fm-stuck-states-forensic): signature {sig['id']} in run {run} of PR #{num}."])
            if ok:
                fm(["field", gate, "task", tp])
                info["made"] = True
        bb = [b for b in (card.get("blockedBy") if isinstance(card.get("blockedBy"), list) else
                          [x.strip() for x in str(card.get("blockedBy") or "").split(",") if x.strip()])]
        if gate not in bb:
            fm(["field", cid, "blockedBy", ",".join(bb + [gate])])
        return f"{cid}: CI infra {sig['id']} in run {run} -> blocked by {gate}"
    return ""


def selftest():
    _BUDGET[0] = 100
    sigs = signatures()
    assert sigs, "signatures load"
    real = ("2026-11-19T01:33:11.8000284Z ##[error]CPython 3.12 is required (set VERTEX_RESEARCH_PYTHON or put python3.12 "
            "on PATH).")  # vertex-research-public run 44437634891 (PR #325)
    assert match(real, sigs)["id"] == "python-missing"
    assert match("##[error]The runner has received a shutdown signal.", sigs)["id"] == "runner-lost"
    assert match("OSError: [Errno 28] No space left on device", sigs)["id"] == "disk-full"
    assert match("AssertionError: expected 3, got 4", sigs) is None
    pr = {"statusCheckRollup": [{"conclusion": "FAILURE", "detailsUrl": "https://github.com/o/r/actions/runs/7/job/1"},
                                {"conclusion": "SUCCESS", "detailsUrl": "https://github.com/o/r/actions/runs/8/job/2"}]}
    assert failed_runs(pr) == ["7"]
    assert failed_runs({"statusCheckRollup": [{"workflowName": "review-freshness", "conclusion": "FAILURE",
                                               "detailsUrl": "https://github.com/o/r/actions/runs/9/job/1"}]}) == []
    import tempfile
    calls = []
    fm = lambda argv: (calls.append(argv) or True, "null" if argv[0] == "get" else "")  # noqa: E731
    with tempfile.TemporaryDirectory() as td:
        st = {}
        card = {"id": "pr-card", "s": "blocked", "n": "CI red"}
        line = check(card, "o/vertex-r", "5", pr, st, fm, td, gh={"log": lambda r, i: real, "time": lambda r, i: ("t1", "w1"),
                                                                  "green": lambda r, t: False})
        assert "blocked by ci-infra-o-vertex-r-python-missing" in line, line
        assert any(a[:2] == ["add", "ci-infra-o-vertex-r-python-missing"] for a in calls), calls
        assert ["field", "pr-card", "blockedBy", "ci-infra-o-vertex-r-python-missing"] in calls, calls
        assert os.path.isfile(os.path.join(td, "ci-infra-o-vertex-r-python-missing.md"))
        calls.clear()
        assert check(card, "o/vertex-r", "5", pr, st, fm, td) == "", "a scanned run is not read again"
        st2, calls2 = {}, []
        fm2 = lambda argv: (calls2.append(argv) or True, "null" if argv[0] == "get" else "")  # noqa: E731
        line = check(card, "o/vertex-r", "5", pr, st2, fm2, td, gh={"log": lambda r, i: real, "time": lambda r, i: ("t1", "w1"),
                                                                    "green": lambda r, t: True})
        assert "already fixed" in line and calls2 and calls2[0][:3] == ["set", "pr-card", "planned"], (line, calls2)
        # review M2: the gate card is done and the cause comes back in a new run -> reopened
        calls4 = []
        def fm4(argv):
            calls4.append(argv)
            return (True, json.dumps({"s": "done"})) if argv[0] == "get" else (True, "")
        pr2 = {"statusCheckRollup": [{"conclusion": "FAILURE", "detailsUrl": "https://github.com/o/r/actions/runs/9/job/1"}]}
        check(card, "o/vertex-r", "6", pr2, st, fm4, td, gh={"log": lambda r, i: real, "time": lambda r, i: ("t2", "w1"),
                                                             "green": lambda r, t: False})
        assert any(a[:3] == ["set", "ci-infra-o-vertex-r-python-missing", "planned"] for a in calls4), calls4
        reruns = []
        pr3 = {"statusCheckRollup": [{"conclusion": "FAILURE", "detailsUrl": "https://github.com/o/r/actions/runs/11/job/1"}]}
        line = check(card, "o/r", "7", pr3, {}, fm, td, gh={"log": lambda r, i: "The runner has received a shutdown signal.",
                                                            "time": lambda r, i: ("", ""), "green": lambda r, t: False,
                                                            "rerun": lambda r, i: reruns.append(i) or True})
        assert reruns == ["11"] and "transient" in line, (reruns, line)
        st3 = {}
        assert check(card, "o/r", "5", pr, st3, fm, td, gh={"log": lambda r, i: "assert 1 == 2", "time": lambda r, i: ("", ""),
                                                            "green": lambda r, t: False}) == ""
        assert st3["ciScanned"] == {"o/r#7": ""}, "unknown failure is remembered, no card"
    print("fm_ciinfra self-test: OK")


if __name__ == "__main__":
    selftest()
