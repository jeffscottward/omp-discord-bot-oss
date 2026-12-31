"""Per-stack cap, CI-wait watch/resume, queue persistence, and drain_queue for mc-spawn (P0-3)."""
import contextlib
import atexit
import datetime
import fcntl
import importlib.machinery
import importlib.util
import json
import os
import re
import subprocess
import sys
import time


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


# ---------- per-stack job cap + queue (owner 2026-11-01, card fm-job-cap-ci-wait) ----------
# 2026-11-01: 9 Vertex jobs ran at once and jammed CI (card vertex-ci-jam-1101). A stack with a cap runs at most `cap`
# jobs; a further spawn is queued (exit 6, nothing created) and `mc-spawn --drain-queue` (mc-tick step spawnq, after
# mc-autoclear) starts it when a slot frees. A slot = a live Herdr pane that works for a card of the stack: the card's
# `job` while it is running, or the pane mc-spawn started for it while that pane's agent works or is blocked (Herdr
# status or spinner, like mc-tabwatch looks_finished) or the card's receipt since the spawn waits on CI ("waiting on
# CI: ...", task-template.md). A done card, a done/failed/other blocked receipt, a gone pane, or a done/idle pane of a
# card that is not running (e.g. paused, card fm-spawn-dead-slots 2026-11-01) frees it.
EXIT_QUEUED = 6

DEFAULT_CAPS = {"vertex": 3}  # other stacks: no cap unless stack-caps.json names one

RESERVE_MAX_S = 20 * 60

@contextlib.contextmanager
def slots_lock(*, deps):
    lk = None
    for target in (deps.SLOTS_LOCK, deps._wall_alert_fallback_path(deps.SLOTS_LOCK)):
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            lk = open(target, "w")
            fcntl.flock(lk, fcntl.LOCK_EX)
            break
        except OSError:
            if lk is not None:
                try:
                    lk.close()
                except OSError:
                    pass
                lk = None
    if lk is None:
        yield
        return
    try:
        yield
    finally:
        try:
            lk.close()
        except OSError:
            pass

def stack_caps(*, deps):
    """DEFAULT_CAPS, then stack-caps.json ({"vertex": 3, "kb": 2}; 0 or null removes a cap)."""
    caps = dict(DEFAULT_CAPS)
    d = deps._json(deps.CAPS_FILE, None)
    if isinstance(d, dict):
        for k, v in d.items():
            if isinstance(v, int) and not isinstance(v, bool) and v > 0:
                caps[str(k)] = v
            elif v in (None, 0, False):
                caps.pop(str(k), None)
    elif d is not None or os.path.exists(deps.CAPS_FILE):
        deps.log(f"caps: {deps.CAPS_FILE} is not a JSON object; using the defaults")
    return caps

CI_WAIT = re.compile(r"waiting on CI", re.I)

HANDOFF_CAP = 4  # zero-idle 2026-11-25: 2 -> 4; live jobs per uncapped stack for sweep hand-offs (= mc-autogrind's default cap)

def _autogrind_conf(*, deps):
    """mc-autogrind's config (MC_AUTOGRIND_CONFIG, default ~/.config/omp-discord/autogrind.json); {} when unreadable.
    The env override keeps the host's config out of tests (card fm-stuck-states-post-review)."""
    path = os.environ.get("MC_AUTOGRIND_CONFIG") or os.path.expanduser("~/.config/omp-discord/autogrind.json")
    try:
        d = json.load(open(path))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}

def _usage_max(*, deps):
    """mc-autogrind's usageMax (owner 2026-11-20: Claude usage no longer holds automatic starts, because
    claude-quota-failover switches to the free promo model when Claude runs out). null or >= 1 turns the usage gate
    off; a missing or unreadable config keeps the 0.9 gate."""
    conf = _call(deps, "_autogrind_conf", _autogrind_conf)
    v = conf.get("usageMax", 0.9) if conf else 0.9
    try:
        return None if v is None or float(v) >= 1 else float(v)
    except (TypeError, ValueError):
        return 0.9

def _handoff_per_run(*, deps):
    """Sweep hand-offs started per drain run (mc-tick, every minute): autogrind.json `handoffPerRun`, default 2
    (card fm-spawnq-risk-gate: it was hardcoded, so more capacity could not be used without a code change)."""
    try:
        return max(0, int(_call(deps, "_autogrind_conf", _autogrind_conf).get("handoffPerRun", 2)))
    except (TypeError, ValueError):
        return 2

def handoff_hold(now=None, *, deps):
    """Why sweep hand-offs wait now (mc-autogrind's limits for automatic starts), or None (card sweep-cap-handoff,
    review finding 1): quiet hours 23:00-07:00 America/New_York, or Claude usage above 90 % (unreadable = wait)."""
    if deps.HANDOFF_QUIET:
        try:
            from zoneinfo import ZoneInfo
            t = now or datetime.datetime.now(ZoneInfo("America/New_York"))
        except Exception:
            t = now or datetime.datetime.now()
        a, b = ((int(x.split(":")[0]) * 60 + int(x.split(":")[1])) for x in deps.HANDOFF_QUIET.split("-"))
        cur = t.hour * 60 + t.minute
        if (a <= cur or cur < b) if a > b else (a <= cur < b):
            return f"quiet hours {deps.HANDOFF_QUIET}"
    if deps.HANDOFF_USAGE_MAX is None and not deps.HANDOFF_USAGE:
        return None
    try:
        if deps.HANDOFF_USAGE:
            u = json.load(open(deps.HANDOFF_USAGE))
        else:
            p = subprocess.run(["omp", "usage", "--json", "--redact"], capture_output=True, text=True, timeout=45, cwd="/tmp")
            u = json.loads(p.stdout)
    except Exception as e:
        return f"usage unreadable ({str(e)[:60]})"
    worst = 0.0
    for w in (u.get("capacity") or {}).get("anthropic") or []:
        acc = float(w.get("accounts") or 0)
        if acc > 0:
            worst = max(worst, float(w.get("usedAccounts") or 0) / acc)
    reps = [r for r in u.get("reports") or [] if r.get("provider") == "anthropic"]
    if reps and all((r.get("metadata") or {}).get("limitReached") for r in reps):
        worst = 1.0
    if not (u.get("capacity") or {}).get("anthropic"):
        return "no anthropic usage rows"
    return f"Claude usage {round(worst * 100)}%" if deps.HANDOFF_USAGE_MAX is not None and worst > deps.HANDOFF_USAGE_MAX else None

QUEUE_MAX_ATTEMPTS = 3  # a queued start that fails this often leaves the queue; the card gets a "needs check" note

LAUNCH_HOLD_S = 180  # a drained start's reservation (until the started mc-spawn reserves its own slot), and a new

def _receipt(card, *, deps):
    r = deps._json(os.path.join(os.environ.get("MC_SPAWN_RECEIPTS") or os.path.join(os.path.dirname(deps.ITEMS), "receipts"),
                           f"{card}.json"), {})
    return r if isinstance(r, dict) else {}

def slot_freed_ms(card, *, deps):
    """tsMs of the card's receipt when it frees the slot, else 0. done/failed free it; a blocked receipt frees it
    unless it waits on CI ("waiting on CI: PR #N ..." keeps the slot, owner 2026-11-01)."""
    r = _call(deps, "_receipt", _receipt, card)
    res = r.get("result")
    if res in ("done", "failed") or (res == "blocked" and not CI_WAIT.search(str(r.get("summary") or ""))):
        return int(r.get("tsMs") or 0)
    return 0

def ci_wait_ms(card, *, deps):
    """tsMs of the card's receipt when it is a blocked receipt that waits on CI (0 when it has no tsMs), else None."""
    r = _call(deps, "_receipt", _receipt, card)
    if r.get("result") == "blocked" and CI_WAIT.search(str(r.get("summary") or "")):
        return int(r.get("tsMs") or 0)
    return None

GH_TIMEOUT_S = 10

REPO_RE = re.compile(r"github\.com/([\w.-]+/[\w.-]+?)/(?:pull|actions|commit)/")

# Card ciwait-gitlab-mr (2026-12-27): most repos live on the rig GitLab. Their receipts say "PR #342" or "MR !342" with
# rig GitLab links; `gh pr view 342` then read the GitHub mirror, so the wait never ended. Such a repo has the key
# "gitlab:<project path>" (as in kit/bin/mc_prguard.py); "gitlab:" alone = an MR whose project the job folder names.
GITLAB_KEY = "gitlab:"

# the first PR or MR number; group 1 is set for an MR
PR_OR_MR_RE = re.compile(r"(?:\bPR\s*#|/pull/|(\bMR\s*[!#]?\s*|/-/merge_requests/))(\d+)", re.I)

GITHUB_PR_RE = re.compile(r"github\.com/([\w.-]+/[\w.-]+?)/pull/(\d+)", re.I)

GITLAB_REPO_RE = re.compile(
    r"https?://(?:omarchy-rig[\w.-]*(?::\d+)?|[\w.-]+\.ts\.net:8446|(?:127\.0\.0\.1|localhost):\d+)/"
    r"([\w.-]+(?:/[\w.-]+)+)/-/(?:merge_requests/(\d+)|pipelines/|jobs/|commits?/)", re.I)

GITLAB_CI_BAD = {"failed", "canceled", "skipped", "manual"}  # finished without a pass (manual = waits for a person)

ORIG_TASK_RE = re.compile(r"^Original task file: `([^`]+)`", re.M)

CI_RUNNING = {"QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "REQUESTED", "EXPECTED"}

CI_BAD = {"FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "STALE"}

def ci_ledger(*, deps):
    d = deps._json(deps.CI_LEDGER, {})
    return d if isinstance(d, dict) else {}

def _save_ci_ledger(d, *, deps):
    os.makedirs(deps.STATE, exist_ok=True)
    tmp = deps.CI_LEDGER + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, ensure_ascii=False, indent=1)
    os.replace(tmp, deps.CI_LEDGER)

def ci_key(card, r, *, deps):
    """Ledger key of a CI-wait receipt: card:tsMs; without tsMs card:0:<hash of summary + evidence>."""
    ts = int(r.get("tsMs") or 0)
    if ts:
        return f"{card}:{ts}"
    import hashlib
    h = hashlib.sha1(json.dumps([r.get("summary"), r.get("evidence")], sort_keys=True, default=str).encode()).hexdigest()
    return f"{card}:0:{h[:10]}"

def ci_wait_done(card, ts, ledger=None, *, deps):
    """The CI wait of the card's current receipt has ended (ci_watch saw every check finish)."""
    key = f"{card}:{ts}" if ts else _call(deps, "ci_key", ci_key, card, _call(deps, "_receipt", _receipt, card))
    return key in deps.CI_DONE_EXTRA or bool((ledger if ledger is not None else _call(deps, "ci_ledger", ci_ledger)).get(key, {}).get("ciDone"))

def ci_target(r, *, deps):
    """(PR/MR number, repo) named by a CI-wait receipt's summary/evidence; (None, None) when it names none.
    repo: "owner/repo" on GitHub, "gitlab:<path>" on the rig GitLab, "gitlab:" for an MR without a link, else None."""
    summary = str(r.get("summary") or "")
    text = " ".join([summary] + [str(x) for x in (r.get("evidence") or []) if x])
    wait = CI_WAIT.search(summary)
    # the number after "waiting on CI" first: text before it and evidence may name other PRs
    m = next((x for t in (summary[wait.end():] if wait else "", summary, text) if (x := PR_OR_MR_RE.search(t))), None)
    num, is_mr = (int(m.group(2)), bool(m.group(1))) if m else (None, False)
    # The link of this very PR/MR names the repo: a GitHub PR can have its pipelines on the rig GitLab, and a GitLab MR
    # receipt can link a GitHub commit. Other links count only when no PR/MR link has the number.
    links = sorted([(is_mr, x.start(), x.group(1)) for x in GITHUB_PR_RE.finditer(text) if int(x.group(2)) == num]
                   + [(False, x.start(), GITLAB_KEY + x.group(1)) for x in GITLAB_REPO_RE.finditer(text)
                      if x.group(2) and int(x.group(2)) == num])
    if links:
        return num, links[0][2]
    gh = REPO_RE.search(text)
    gl = next((x for x in GITLAB_REPO_RE.finditer(text) if not x.group(2)), None)  # not the link of another MR
    if is_mr:
        return num, GITLAB_KEY + (gl.group(1) if gl else "")
    if gh or not gl:
        return num, gh.group(1) if gh else None
    import mc_boat
    copy_of = mc_boat.GITLAB_COPIES.get(gl.group(1).lower())  # its PRs are on GitHub, only the pipelines run here
    return num, copy_of or GITLAB_KEY + gl.group(1)

def ci_folder_repo(repo, cwd, *, deps):
    """The repo of a receipt that has a PR/MR number but no link, from the origin of the job folder: "gitlab:<path>"
    for a rig GitLab origin, None = gh reads the folder's GitHub repo, False = the folder does not name the repo."""
    if not (cwd and os.path.isdir(cwd)):
        return False  # gh would read PR #N of whatever repo mc-spawn runs in
    import mc_boat
    try:
        p = subprocess.run(["git", "-C", cwd, "remote", "get-url", "origin"], capture_output=True, text=True, timeout=5)
        origin = p.stdout.strip() if p.returncode == 0 else ""
    except (OSError, subprocess.TimeoutExpired):
        origin = ""
    path = mc_boat._rig_gitlab_path_any(origin)
    if path and (repo == GITLAB_KEY or not mc_boat.gitlab_copy_source(origin)):  # a copy's PRs are on GitHub
        return GITLAB_KEY + path
    return False if repo == GITLAB_KEY else None

def gitlab_get(path, *, deps):
    """JSON of a rig GitLab API GET. Raises on any failure."""
    import urllib.request
    tokfile = os.environ.get("OMP_GITLAB_TOKEN_FILE") or os.path.expanduser("~/.config/gitlab-rig/token")
    api = (os.environ.get("OMP_GITLAB_API") or "http://127.0.0.1:8080/api/v4").rstrip("/")
    with open(tokfile, encoding="utf-8") as f:
        req = urllib.request.Request(f"{api}/{path}", headers={"PRIVATE-TOKEN": f.read().strip()})
    with urllib.request.urlopen(req, timeout=GH_TIMEOUT_S) as res:
        return json.load(res)

def gitlab_ci_state(mr, project, *, deps):
    """ci_state for a rig GitLab MR: the pipelines of its exact head commit."""
    from urllib.parse import quote
    base = f"projects/{quote(project, safe='')}"
    try:
        d = _call(deps, "gitlab_get", gitlab_get, f"{base}/merge_requests/{mr}")
        st, sha = d.get("state"), d.get("sha")
        if st == "merged":
            return "merged", "MR merged"
        if st == "closed":
            return "closed", "MR closed without merge"
        if st == "locked":
            return "pending", "MR is being merged"
        if not sha:
            return "unknown", f"GitLab MR !{mr} of {project} has no head commit"
        rows = _call(deps, "gitlab_get", gitlab_get, f"{base}/pipelines?sha={sha}&order_by=id&sort=desc&per_page=100")
        return _call(deps, "pipelines_state", pipelines_state, [p for p in rows if p.get("sha") == sha])
    except Exception as e:  # never str(e): an invalid header error holds the token
        why = " ".join([type(e).__name__] + ([str(e.code)] if hasattr(e, "code") else []))
        return "unknown", f"GitLab MR !{mr} of {project} is not readable: {why}"

def pipelines_state(rows, *, deps):
    """(state, detail) for the GitLab pipelines of one commit, newest first. A head has a branch pipeline, an MR pipeline
    or both, and all must finish. Branch: any success counts, else the newest (as scripts/ci-green.sh). MR: the newest.
    A canceled or skipped branch pipeline does not count when the newest MR pipeline passed (live case: MR !367)."""
    mr = [p for p in rows if p.get("source") == "merge_request_event"]
    branch = [p for p in rows if p.get("source") != "merge_request_event"]
    note = ""
    if mr and mr[0].get("status") == "success":
        ran = [p for p in branch if p.get("status") not in ("canceled", "skipped")]
        if branch and not ran:
            note = f" (branch pipeline {branch[0].get('id')} {branch[0].get('status')}, not counted)"
        branch = ran
    cur = mr[:1] + ([p for p in branch if p.get("status") == "success"] or branch)[:1]
    if not cur:
        return "pending", "no checks yet"
    names = {id(p): f"{'MR' if p in mr else 'branch'} pipeline {p.get('id')}" for p in cur}
    running = [p for p in cur if p.get("status") != "success" and p.get("status") not in GITLAB_CI_BAD]
    if running:
        return "pending", ", ".join(f"{names[id(p)]} {p.get('status')}" for p in running)
    bad = [p for p in cur if p.get("status") != "success"]
    if bad:
        return "failed", ", ".join(f"{names[id(p)]} {p.get('status')}" for p in bad)
    return "green", ", ".join(names[id(p)] for p in cur) + " passed" + note

def ci_state(pr, repo, cwd, *, deps):
    """("pending"|"green"|"failed"|"merged"|"closed"|"unknown", detail) for the PR's checks (gh pr view), or for the
    pipelines of a rig GitLab MR (repo "gitlab:<path>")."""
    if repo and repo.startswith(GITLAB_KEY):
        return _call(deps, "gitlab_ci_state", gitlab_ci_state, pr, repo[len(GITLAB_KEY):])
    cmd = [deps.GH, "pr", "view", str(pr), "--json", "state,statusCheckRollup,url"] + (["-R", repo] if repo else [])
    try:
        p = subprocess.run(cmd, cwd=cwd if cwd and os.path.isdir(cwd) else None, capture_output=True, text=True,
                           timeout=GH_TIMEOUT_S)
        d = json.loads(p.stdout) if p.returncode == 0 else None
    except Exception as e:
        return "unknown", str(e)[:200]
    if not isinstance(d, dict):
        return "unknown", (p.stderr or p.stdout).strip()[:200]
    if d.get("state") == "MERGED":
        return "merged", "PR merged"
    if d.get("state") == "CLOSED":
        state = "closed", "PR closed without merge"
    else:
        state = _call(deps, "rollup_state", rollup_state, d.get("statusCheckRollup") or [])
    if state[0] in ("closed", "failed"):
        import mc_pr_owners
        if mc_pr_owners.ci_restarting(repo or "/".join(str(d.get("url") or "").split("/")[3:5]), pr):
            return "pending", "its CI starts again on another runner"
    return state

RUN_ID_RE = re.compile(r"/actions/runs/(\d+)(?:/|$)")

# Workflows that only run on pull_request and read the PR body (card safo-review-sha-ci-mr): an edit of the body starts
# a new run on the same head, so the newest run decides and older runs of any result are superseded. Same list in
# kit/bin/mc_prguard.py (NEWEST_RUN_WINS).
NEWEST_RUN_WINS = {"review-freshness"}

def current_checks(checks, *, deps):
    """Checks without superseded runs: for an Actions workflow with several runs on the head, drop an older run
    that was cancelled (any CANCELLED check) when a newer run of the same workflow exists. For a NEWEST_RUN_WINS
    workflow, drop every older run."""
    runs = {}
    for c in checks:
        m = RUN_ID_RE.search(str(c.get("detailsUrl") or "")) if c.get("workflowName") else None
        if m:
            runs.setdefault(c["workflowName"], {}).setdefault(int(m.group(1)), []).append(c)
    drop = set()
    for wf, byrun in runs.items():
        newest = max(byrun)
        for rid, cs in byrun.items():
            if rid != newest and (wf in NEWEST_RUN_WINS
                                  or any(str(x.get("conclusion") or "").upper() == "CANCELLED" for x in cs)):
                drop.update(id(x) for x in cs)
    return [c for c in checks if id(c) not in drop]

def rollup_state(checks, *, deps):
    """(state, detail) for a statusCheckRollup list; superseded cancelled runs are ignored."""
    checks = _call(deps, "current_checks", current_checks, checks)
    if not checks:
        return "pending", "no checks yet"
    running = [c for c in checks if str(c.get("status") or c.get("state") or "").upper() in CI_RUNNING]
    if running:
        return "pending", f"{len(running)} of {len(checks)} checks not finished"
    bad = [c.get("name") or c.get("context") or "?" for c in checks
           if str(c.get("conclusion") or c.get("state") or "").upper() in CI_BAD]
    if bad:
        return "failed", f"{len(bad)} of {len(checks)} checks failed: {', '.join(bad[:5])}"
    return "green", f"{len(checks)} checks passed"

def _orig_task(task, *, deps):
    """The first task file of a job: a resume task file names it on its "Original task file:" line."""
    for _ in range(5):
        if not task or not os.path.isfile(task) or not deps.inside(task, deps.RESUME_DIR):
            return task
        try:
            m = ORIG_TASK_RE.search(open(task, encoding="utf-8").read(20_000))
        except OSError:
            return task
        if not m:
            return task
        task = m.group(1)
    return task

def _read_task_with_orig(task_path, *, deps):
    """Read task text; if task_path is a CI resume brief in RESUME_DIR, prepend the original task file text
    so local-only header checks (first 25 lines + write_brief `---` divider) never lose original Risk:/Deploy:/Host:/Tags:."""
    if not task_path:
        return ""
    try:
        txt = open(task_path, encoding="utf-8", errors="replace").read(200_000)
    except OSError:
        return ""
    orig = _call(deps, "_orig_task", _orig_task, task_path)
    if orig and orig != task_path and os.path.isfile(orig):
        try:
            orig_txt = open(orig, encoding="utf-8", errors="replace").read(200_000)
            if orig_txt:
                txt = orig_txt + "\n---\n" + txt
        except OSError:
            pass
    return txt

def _card_for_boat(card_id, by_id=None, *, deps):
    """Look up card dict from by_id or ITEMS; if ITEMS exists but is corrupt for a carded spawn, fail closed (local)."""
    if not card_id:
        return None
    if by_id is not None and card_id in by_id:
        return by_id[card_id]
    if os.path.exists(deps.ITEMS) and deps._json(deps.ITEMS, None) is None:
        return {"id": card_id, "boat": "off", "rigNeed": "Boat fallback: items.json unreadable (fail closed)"}
    if by_id is not None:
        return None
    return next((c for c in deps.card_list() if c.get("id") == card_id), None)

def resume_task(card, r, state, detail, pr, repo, ctx, *, deps):
    """Text of the resume task file for a card whose CI wait ended."""
    orig = ctx.get("task")
    orig_body = ""
    flow = "full"
    try:
        if orig:
            orig_body = open(orig, encoding="utf-8", errors="replace").read(200_000)
            m = re.search(r"(?im)^\s*Flow:\s*(full|short)\b", orig_body)
            flow = m.group(1).lower() if m else flow
    except OSError:
        pass
    wt = ctx.get("wt") or {}
    on_gitlab = bool(repo and repo.startswith(GITLAB_KEY))
    read_checks = (f"the failed jobs of the named pipeline in rig GitLab project {repo[len(GITLAB_KEY):]}; "
                   f"`gh` cannot read MR !{pr}" if on_gitlab else "`gh pr checks <PR>`")
    is_boat = bool(ctx.get("boat_env") or ctx.get("boat_worker") or ctx.get("boat_branch"))
    if is_boat:
        bbr = ctx.get("boat_branch")
        where_line = (
            f"- Continue the job of card {card} on existing pushed remote branch `{bbr}` "
            "(see `/tmp/mc-boat-context.md` for the checked-out repository path). Do not create a new branch."
            if bbr else
            f"- Continue the job of card {card} in the checked-out repository (see `/tmp/mc-boat-context.md`)."
        )
        read_line = "- Read `/tmp/mc-boat-context.md` and the original task context below before continuing."
    elif ctx.get("mac_branch"):  # card mac-lane-first: the job ran on omarchy-mac; its work is only on its branch
        mbr = ctx["mac_branch"]
        where_line = (f"- Continue the job of card {card} on its branch `{mbr}`: this checkout has its commits. "
                      f"Push new commits to `{mbr}` on origin, so PR #{pr} gets them. Do not open a second PR.")
        read_line = f"- Read the card (`mc get {card}`) and the original task context below before continuing."
    else:
        where_line = (
            f"- Continue the job of card {card} in {ctx['cwd']}: the same folder"
            + (f", worktree and branch {wt.get('branch')}" if wt.get("branch") else "") + ". Do not make a new worktree."
        )
        read_line = f"- Read the card (`mc get {card}`) and the original task file first."
    lines = [f"# Resume card {card}: CI wait ended ({state})", "", f"Flow: {flow}", "",
             f"Original task file: `{orig}`" if orig else "Original task file: none recorded (read the card).", "",
             "## Target",
             f"- CI for PR #{pr}{f' ({repo})' if repo else ''} finished: {state} ({detail}).",
             f"- The previous session (pane {r.get('pane') or '?'}) stopped with this receipt: blocked \"{r.get('summary')}\".",
             where_line,
             read_line,
             ("- CI is green or the PR is merged: continue with the next flow step (review, merge, deploy, verify live)."
              if state in ("green", "merged") else
              f"- CI did not pass: read the failed checks ({read_checks}), fix the cause or hand it to its owning card. "
              "Re-run CI at most once per commit."), ""]
    if not is_boat and wt.get("repo") and wt.get("path") and wt.get("branch") and wt.get("base"):
        lines += ["## Merge back", deps.merge_steps(wt["repo"], wt["path"], wt["branch"], wt["base"], card=card, push=wt.get("push")), ""]
    if (is_boat or ctx.get("mac_branch")) and orig_body.strip():
        lines += ["## Original task", orig_body.strip()[:12_000], ""]
    lines += ["## Acceptance check", "- The acceptance check of the original task file applies.", ""]
    return "\n".join(lines)

def queue_entry(args, stack, ws, attempts=0, *, deps):
    handoff = getattr(args, "queue", None) if not args.queue_id else getattr(args, "queue_handoff", None)
    return {"id": args.queue_id or f"q{deps._now_ms()}-{os.getpid()}", "tsMs": int(args.queue_ts or 0) or deps._now_ms(),
            "stack": stack, "label": args.label, "cwd": deps.real(args.cwd), "task": deps.real(args.task), "card": args.card,
            "slug": args.slug, "base": args.base, **({"model": qm} if (qm := (args.queue_spilled_from if getattr(args, "queue_spilled_from", None) is not None else getattr(args, "model", None))) else {}), **({"boat": args.boat} if getattr(args, "boat", None) else {}), **({"rigNeed": args.rig_need} if getattr(args, "rig_need", None) else {}), "workspace": ws, "no_worktree": bool(args.no_worktree),
            "attempts": attempts, **({"alerted": args.queue_alerted} if getattr(args, "queue_alerted", 0) else {}),
            **({"handoff": handoff} if handoff else {}),
            # card autogrind-dup-of-bot-run: the Discord bot run that asked for this start does not hold it (bot_run)
            **({"byRun": run} if (run := os.environ.get("OMP_GATE_RUN")) else {}),
            **({"isolate": iso} if (iso := getattr(args, "isolate", None)) and iso != "auto" else {}),
            # card boat-only-guard-and-watchdog: only a cardless start keeps the flag on its row; with a card the
            # drain re-reads the card field each tick (the owner can lift the rule while the entry waits)
            **({"boatOnly": True} if getattr(args, "boat_only", False) and not args.card else {}),
            **({"macOverflow": args.mac_overflow} if getattr(args, "mac_overflow", None) and not (args.queue_id and args.mac_overflow == "on") else {}),
            **({"freshAttempt": args.fresh_attempt} if getattr(args, "fresh_attempt", None) else {}),
            **({"keepTests": list(args.keep_tests)} if getattr(args, "keep_tests", None) else {}),
            **({"priorBranch": args.prior_branch} if getattr(args, "prior_branch", None) else {}),
            **({"failureNote": args.failure_note} if getattr(args, "failure_note", None) else {}),
            **({"allowLowDisk": True} if getattr(args, "allow_low_disk", False) else {})}

def _mac_first(boat, mode, cwd, conf):
    """True when a job tries the Mac before Boat (card mac-lane-first): the settings allow it, and the repo is not one that
    Boat refuses for its GitHub owner (a third-party or private-org repo). KB repos, rig GitLab repos and folders without
    a GitHub origin have no Boat route and go to the Mac (card mac-takes-file-jobs)."""
    import mc_boat
    import mc_mac
    if mc_mac.mac_first_skip(conf, boat, mode):
        return False
    try:
        return bool(mc_boat.resolve_boat_env("auto", cwd, off_flag="") or mc_mac.is_kb_repo(cwd)
                    or not mc_boat.github_slug_from_remote(mc_boat.git_origin_url(cwd)))
    except ValueError:
        return False

def _other_branches(card, repo, *, deps):
    """Unmerged branches of earlier Boat or rig runs of the card, the newest first: a Mac run goes on from the first."""
    if not card or (deps._receipt(card) or {}).get("result") == "done":
        return []
    import mc_boat
    import mc_mac
    rows = deps.spawned_rows()
    names = [*mc_boat.saved_boat_branches([r for r in rows if r.get("mode") == "boat"], card), *deps.earlier_rig_branches(repo, card)]
    # The branch of a last run on the Mac is a matter of earlier_mac_branch (another base asked for = other work).
    # A name that the rig has no copy of is Boat work that a Mac run without commits started from.
    mac = mc_mac.earlier_branch(rows, card, os.path.join(deps.STATE, "mac-jobs.jsonl"))
    return deps.unmerged_branches(repo, [b for b in names if b != mac or not deps._ref_ok(repo, f"refs/heads/{b}")])

def _row_wants_mac(r, conf):
    """A queue row may take the Mac while Boat cannot start it: Mac first, or an explicit --mac-overflow on."""
    mode = r.get("macOverflow")
    return str(mode or "").strip().lower() == "on" or _mac_first(r.get("boat"), mode, r.get("cwd"), conf)

def _row_mac_kw(r, stack, by_id, *, deps):
    """The facts of a queue row that the Mac safety rules read (mc_mac.mac_ineligible_reason)."""
    card = _call(deps, "_card_for_boat", _card_for_boat, r.get("card"), by_id)
    return {
        "cwd": r.get("cwd"), "card": card, "card_id": r.get("card"), "risk": (card or {}).get("risk"), "stack": stack,
        "task_text": _call(deps, "_read_task_with_orig", _read_task_with_orig, r.get("task")), "label": r.get("label") or "",
        "receipt": _call(deps, "_receipt", _receipt, r["card"]) if r.get("card") else None,
        "boat_mode": r.get("boat"), "rig_need": r.get("rigNeed"), "boat_only": bool(r.get("boatOnly")),
        "iso_profile": r.get("isolate"), "keep_tests": bool(r.get("keepTests")),
        "fresh_attempt": bool(r.get("freshAttempt")), "no_worktree": bool(r.get("no_worktree")),
        "model": r.get("model"),
    }

def _waits_for_mac(rows, card, stack, by_id, conf, rig, *, deps):
    """True when a new job of `card` must not take a Mac slot before these older queue rows of its lane: the drain can start
    one of them on the Mac, or the card itself is in the queue (any lane). A row that never runs on the Mac loses nothing
    (card mac-takes-queued-jobs). `rig`: rows of the rig lane, which the drain also offers to the Mac when the rig is full."""
    import mc_mac
    if rows and card and any(r.get("card") == card for r in deps.read_jsonl(deps.QUEUE)):
        return True
    def offered(r):
        return _row_wants_mac(r, conf) or rig and mc_mac.mac_overflow_enabled(r.get("macOverflow"))[0] \
            and not deps.boat_claude_wait(deps.row_lane_model(r, conf, by_id))
    return any(r.get("cwd") and offered(r) and not mc_mac.mac_ineligible_reason(**_row_mac_kw(r, stack, by_id, deps=deps))
               for r in rows)

def cap_check(args, stack, ws, task_text="", repo_cwd=None, *, deps):
    """None when the spawn may start (a capped stack then has a slot reserved for this process); else the queued result.
    A new spawn never jumps the queue: while the stack has queued jobs it queues behind them. A card that is already
    queued keeps its place (no second entry)."""
    fz = deps.dev_freeze()
    if fz is not None and stack not in deps.FREEZE_ALLOWED:
        # Card dev-freeze-gate: hold the spawn in the queue; drain_queue keeps it until the freeze flag is cleared.
        entry = _call(deps, "queue_entry", queue_entry, args, stack, ws, int(args.queue_attempts or 0))
        if not args.dry_run:
            with _call(deps, "slots_lock", slots_lock):
                rows = [r for r in deps.read_jsonl(deps.QUEUE) if r.get("id") != entry["id"]]
                same = next((r for r in rows if args.card and r.get("card") == args.card), None)
                if same is None:
                    deps.write_jsonl(deps.QUEUE, [entry] + rows if args.queue_id else rows + [entry])
                if args.queue_id:
                    deps._write_reserved(deps.reservations(skip_qid=args.queue_id))
        return {"queued": True, "frozen": fz, "position": 0, "stack": stack, "cap": 0, "used": 0, "live": [],
                "id": entry["id"], "label": args.label, "card": args.card, "workspace": ws}
    cards = deps.card_list()
    by_id = {c["id"]: c for c in cards}
    orig_model = getattr(args, "model", None)
    txt = task_text or _call(deps, "_read_task_with_orig", _read_task_with_orig, getattr(args, "task", None))
    card_obj = _call(deps, "_card_for_boat", _card_for_boat, args.card, by_id) if args.card else None
    args.mac_prev, on_origin = deps.earlier_mac_branch(repo_cwd or args.cwd, args)
    model, start_model = deps.lane_model(
        orig_model, getattr(args, "boat", None), repo_cwd or args.cwd,
        card=card_obj, card_id=args.card, task_text=txt, label=getattr(args, "label", "") or "",
        receipt=_call(deps, "_receipt", _receipt, args.card) if args.card else None,
        stack=stack, boat_only=bool(getattr(args, "boat_only", False)),
    )
    if deps.lane_of(model) in ("claude", "neon") or deps.is_boat_claude(model):
        # a Boat Claude model without a Boat route starts on the rig's own model; an Antigravity lane job starts on
        # the active lane model (card lane-auto-group-switch); a Claude-only card with an explicit Neon model upgrades
        # to Boat Claude or drops to rig Claude (card autogrind-claude-lane-still-routes-omp-public-1128)
        args.model = start_model
    import mc_mac
    nconf = deps.neon_conf()
    mac_mode = getattr(args, "mac_overflow", None)
    rig_thresh = mc_mac.rig_overflow_threshold(nconf)
    wait = deps.boat_claude_wait(model)  # a Claude Boat start would exit at once: it queues, whatever its lane
    paused = not wait and deps.lane_paused(deps.lane_of(model))
    cap = 0 if wait or paused else deps.lane_cap(stack, model)  # card autogrind-dual-model-throughput: each lane has its own cap

    def _try_mac_overflow(trigger, all_panes_now, res_all):
        counts = deps.live_lane_counts(all_panes_now, cards, res=res_all, conf=nconf)
        use_mac, mac_why = mc_mac.decide_mac_overflow(
            trigger=trigger,
            active_mac=counts.get("mac", 0),
            mode=mac_mode,
            conf=nconf,
            dry_run=bool(args.dry_run),
            cwd=repo_cwd or args.cwd,
            card=card_obj,
            card_id=args.card,
            risk=(card_obj or {}).get("risk"),
            stack=stack,
            task_text=txt,
            label=getattr(args, "label", "") or "",
            receipt=_call(deps, "_receipt", _receipt, args.card) if args.card else None,
            boat_mode=getattr(args, "boat", None),
            rig_need=getattr(args, "rig_need", None),
            boat_only=bool(getattr(args, "boat_only", False)),
            iso_profile=getattr(args, "isolate", None),
            keep_tests=bool(getattr(args, "keep_tests", None)),
            fresh_attempt=bool(getattr(args, "fresh_attempt", None)),
            model=orig_model,
            no_worktree=bool(getattr(args, "no_worktree", False)),
        )
        if use_mac:
            args.mac_others = [] if getattr(args, "no_worktree", False) else _other_branches(args.card, repo_cwd or args.cwd, deps=deps)
            args._mac_overflow = True
            args._mac_overflow_why = mac_why
            args._mac_host = mc_mac.mac_host()
            if not args.dry_run:
                rs = deps.reservations(skip_qid=args.queue_id)
                deps._write_reserved(rs + [{"stack": stack, "pid": os.getpid(), "tsMs": deps._now_ms(), "label": args.label,
                                       "card": args.card, **({"model": args.model} if args.model else {}),
                                       "laneModel": mc_mac.MAC_LANE_SENTINEL}])
                atexit.register(deps.release_slot)
            deps.log(f"mac overflow: {args.card or args.label} -> {args._mac_host} ({mac_why})")
            return True
        deps.log(f"mac overflow skipped for {args.card or args.label}: {mac_why}")
        return False

    # Card mac-lane-first (owner 2026-12-27): Mac, then Boat, then rig. The Mac needs no Boat or rig slot, so a paused or
    # full lane does not matter; jobs of the same stack and lane that wait and can run on the Mac keep their turn.
    def _older():
        return deps.lane_rows([r for r in deps.read_jsonl(deps.QUEUE) if deps.job_stack(r.get("stack")) == stack
                               and r.get("id") != args.queue_id], model, by_id=by_id)
    turn = True
    if _mac_first(getattr(args, "boat", None), mac_mode, repo_cwd or args.cwd, nconf):
        with _call(deps, "slots_lock", slots_lock):
            turn = bool(args.queue_id) or not _waits_for_mac(_older(), args.card, stack, by_id, nconf, deps.lane_of(model) == "claude", deps=deps)
            if turn and _try_mac_overflow("Mac first", deps.panes(), deps.reservations(skip_qid=args.queue_id)):
                return None
    if str(mac_mode or "").strip().lower() == "on":
        with _call(deps, "slots_lock", slots_lock):
            if _try_mac_overflow("explicit --mac-overflow on", deps.panes(), deps.reservations(skip_qid=args.queue_id)):
                return None
    if args.mac_prev and not on_origin and not (wait and args.queue_id) and str(args.boat).lower() != "off" and not getattr(args, "boat_only", False):
        # Boat cannot see a branch that exists only in the rig's repo: from here the job is a rig job. (Not a drained row
        # that the Mac refused during a token wait: it goes back to the queue.) A card that is already queued keeps its place.
        rows = [] if args.queue_id else _older()
        at = next((i for i, r in enumerate(rows) if args.card and r.get("card") == args.card), None)
        if at is not None:
            waits = "the card is already in the queue"
            return {"queued": True, "position": at + 1, "stack": stack, "cap": 0, "used": 0, "live": [], "id": rows[at].get("id"),
                    "label": rows[at].get("label"), "card": args.card, "workspace": rows[at].get("workspace"), "already": True,
                    "ahead": at, "hold": {"why": waits, "note": waits, "ends": "its turn comes"}}
        args.boat, args.rig_need = "off", f"rig files: unfinished Mac commits on the local branch {args.mac_prev}"
        args.model = orig_model
        return cap_check(args, stack, ws, task_text, repo_cwd, deps=deps)
    if not wait and not cap and deps.lane_of(model) == "claude":
        if rig_thresh > 0 and str(mac_mode or "").strip().lower() != "off":
            with _call(deps, "slots_lock", slots_lock):
                all_p = deps.panes()
                res_all = deps.reservations(skip_qid=args.queue_id)
                total_rig = deps.live_lane_counts(all_p, cards, res=res_all, conf=nconf).get("claude", 0)
                if total_rig >= rig_thresh:
                    _try_mac_overflow(f"rig local jobs {total_rig}/{rig_thresh}", all_p, res_all)
        return None
    cap = cap or 0  # a Neon / Boat Claude cap of 0 = no such lane on this stack: the start queues
    # card fm-spawn-queue-wait-reason: 0 slots is a wait, a lane pause or a setting, never a full stack: name the cause
    hold = {} if cap else {"hold": deps.lane_hold(stack, deps.lane_of(model), wait, paused)}
    with _call(deps, "slots_lock", slots_lock):
        why = {}
        all_p = deps.panes()
        res_all = deps.reservations(skip_qid=args.queue_id)
        held = deps.lane_split(deps.live_slots(stack, all_p, cards, why), cards, model)  # pane list read under the lock
        res = deps.lane_rows(deps.reservations(stack, skip_qid=args.queue_id), model, by_id=by_id)
        rows = deps.read_jsonl(deps.QUEUE)
        ahead = deps.lane_rows([r for r in rows if deps.job_stack(r.get("stack")) == stack and r.get("id") != args.queue_id], model, by_id=by_id)
        used = len(set(held.values())) + len(res)
        live = sorted(held) + [f"starting: {r.get('label')}" for r in res]
        if not wait and deps.own_ci_slot(args.card, why, cards, res_all):  # its own CI-wait slot
            if not args.dry_run:
                deps._write_reserved(res_all + [{"stack": stack, "pid": os.getpid(), "tsMs": deps._now_ms(), "label": args.label,
                                            "card": args.card, "own": True}])
                deps.OWN_START.append(args.card)  # spawn() drops the card's queued entry once spawned.jsonl records it
                atexit.register(deps.release_slot)
                deps.log(f"slot: {args.label} takes over the CI-wait slot of its card {args.card} ({held.get(args.card)})")
            return None
        same = next((i for i, r in enumerate(ahead) if args.card and r.get("card") == args.card), None)
        if same is not None and not args.queue_id:
            e = ahead[same]
            return {"queued": True, "position": same + 1, "stack": stack, "cap": cap, "used": used, "live": live,
                    "id": e.get("id"), "label": e.get("label"), "card": args.card, "workspace": e.get("workspace"),
                    "already": True, "ahead": same, **hold}
        total_rig = deps.live_lane_counts(all_p, cards, res=res_all, conf=nconf).get("claude", 0) if (rig_thresh > 0 and deps.lane_of(model) == "claude") else 0
        if not wait and deps.lane_of(model) == "claude" and str(mac_mode or "").strip().lower() != "off":
            if used >= cap:
                if turn and _try_mac_overflow(f"stack {stack} rig cap {used}/{cap}", all_p, res_all):
                    return None
            elif rig_thresh > 0 and total_rig >= rig_thresh and (args.queue_id or not ahead):
                if _try_mac_overflow(f"rig local jobs {total_rig}/{rig_thresh}", all_p, res_all):
                    return None
        if used < cap and (args.queue_id or not ahead):
            if not args.dry_run:
                deps._write_reserved(res_all + [{"stack": stack, "pid": os.getpid(), "tsMs": deps._now_ms(), "label": args.label,
                                            "card": args.card, **({"model": model} if model else {}), "laneModel": model}])
                atexit.register(deps.release_slot)
            return None
        args.model = orig_model  # a queued entry keeps its own model (review round 3)
        entry = _call(deps, "queue_entry", queue_entry, args, stack, ws, int(args.queue_attempts or 0))
        position = 1 if args.queue_id else len(ahead) + 1
        if not args.dry_run:
            rest = [r for r in rows if r.get("id") != entry["id"]]
            deps.write_jsonl(deps.QUEUE, [entry] + rest if args.queue_id else rest + [entry])
            if args.queue_id:
                deps._write_reserved(res_all)
    return {"queued": True, "position": position, "stack": stack, "cap": cap, "used": used, "live": live,
            "id": entry["id"], "label": args.label, "card": args.card, "workspace": ws, "ahead": len(ahead), **hold}

PRI_RANK = {"p0": 0, "p1": 1, "p2": 2, "p3": 3}  # mc field <id> priority (card mc-autogrind); none = p2

def card_rank(card, by_id, *, deps):
    return PRI_RANK.get(str((by_id.get(card) or {}).get("priority") or "p2").strip().lower(), 2)

def enqueue(args, stack, ws, *, deps):
    """--queue WHY (card sweep-cap-handoff, owner 2026-11-15): hand the job to the mc-spawn queue now and start nothing.
    The Chief sweep uses it when its cap of new sessions is reached: before, an unblocked card stayed partial with
    "sweep cap reached, next sweep" and waited 2 h for the next sweep. mc-tick (spawnq) starts the entry as soon as the
    stack has a free slot. The card's priority is kept: the entry goes in front of the first same-stack entry of a lower
    priority (FIFO inside one priority), but never in front of the stack's head entry: a CI-wait resume or a failed start
    goes back to the head on purpose (ci_requeue, requeue_front). A card that is already queued (any stack) keeps its place."""
    by_id = {c["id"]: c for c in deps.card_list()}
    entry = _call(deps, "queue_entry", queue_entry, args, stack, ws)
    rank = _call(deps, "card_rank", card_rank, args.card, by_id) if args.card else 2
    base = {"queued": True, "handoff": args.queue, "stack": stack, "cap": _call(deps, "stack_caps", stack_caps).get(stack) or 0, "used": 0,
            "live": [], "label": args.label, "card": args.card, "workspace": ws}
    with _call(deps, "slots_lock", slots_lock):
        rows = deps.read_jsonl(deps.QUEUE)
        old = next((r for r in rows if args.card and r.get("card") == args.card), None)
        if old is not None:
            mine = [r for r in rows if r.get("stack") == old.get("stack")]
            return {**base, "stack": old.get("stack") or stack, "position": mine.index(old) + 1, "id": old.get("id"),
                    "label": old.get("label"), "workspace": old.get("workspace"), "already": True}
        same = [i for i, r in enumerate(rows) if r.get("stack") == stack]
        at = next((i for i in same[1:] if _call(deps, "card_rank", card_rank, rows[i].get("card"), by_id) > rank), len(rows))
        position = 1 + sum(1 for r in rows[:at] if r.get("stack") == stack)
        if not args.dry_run:
            deps.write_jsonl(deps.QUEUE, rows[:at] + [entry] + rows[at:])
    return {**base, "position": position, "id": entry["id"], "priority": f"p{rank}"}

def report_queued(args, q, *, deps):
    if q.get("handoff") is not None:
        stderr_line = (f"mc-spawn: queued ({q['handoff']}): stack {q['stack']}, position {q['position']}"
                       + (" (this card was already queued; no second entry)" if q.get("already") else "")
                       + "; mc-tick (spawnq) starts it when the stack has a free slot. Nothing was created.")
        log_line = (None if (args.dry_run or q.get("already")) else
                    f"QUEUED {args.label}: card {args.card or '-'} handed to the queue ({q['handoff']}); stack {q['stack']} "
                    f"position {q['position']} priority {q.get('priority')}")
        writes_card = bool(args.card and not args.dry_run and not q.get("already"))
        card_note = (f"📥 Queued ({q['handoff']}): mc-tick starts it when stack {q['stack']} has a free slot; position "
                     f"{q['position']} (queue {deps.QUEUE}).")
    elif q.get("frozen") is not None:
        stderr_line = (f"mc-spawn: held: regular work is frozen ({q['frozen']}); stack {q['stack']} waits in the queue until "
                       "`mc-freeze off`. Nothing was created.")
        log_line = None if args.dry_run else f"FROZEN-HELD {args.label}: stack {q['stack']} ({q['frozen']})"
        writes_card = bool(args.card and not args.dry_run and not args.queue_id)
        card_note = (f"⏸️ Held by dev-freeze-gate: regular work is frozen ({q['frozen']}); "
                     "mc-tick starts it when the freeze ends.")
    else:
        # Card fm-spawnq-risk-gate: a spawn also queues when the stack has a free slot but older entries wait (a new
        # spawn never jumps the queue). Then the message said "at its cap (0 live job tabs of 9)": name the real cause.
        capped = int(q.get("used") or 0) >= int(q.get("cap") or 0)
        live = ", ".join(q["live"]) or "none"
        hold = q.get("hold")  # card fm-spawn-queue-wait-reason
        starts = f"when {hold['ends']}" if hold else "when a slot frees"
        if hold:
            why, why_note = hold["why"], hold["note"]
        elif capped:
            why = f"stack {q['stack']} is at its cap ({q['used']} live job tabs of {q['cap']}: {live})"
            why_note = f"stack {q['stack']} is at its cap of {q['cap']} live jobs"
        else:
            n = int(q.get("ahead") or 0)
            why = (f"stack {q['stack']} has a free slot ({q['used']} live job tabs of {q['cap']}: {live}), " +
                   (f"but {n} older queued job{'s start' if n != 1 else ' starts'} first" if n else "and it is first in line"))
            why_note = f"{n} older queued job{'s' if n != 1 else ''} of stack {q['stack']} {'start' if n != 1 else 'starts'} first ({q['used']} of {q['cap']} slots used)"
        stderr_line = (f"mc-spawn: queued: {why}. Position {q['position']}"
                       + (" (this card was already queued; no second entry)" if q.get("already") else "")
                       + "; mc-tick (spawnq) starts it " + (starts if capped else "on its next run (about 1 min) unless the older entries take the free slots first")
                       + ". Nothing was created.")
        log_line = None if (args.dry_run or q.get("already")) else f"QUEUED {args.label}: {why}; position {q['position']}"
        writes_card = bool(args.card and not args.dry_run and not q.get("already") and not args.queue_id)
        card_note = (f"📥 Queued by mc-spawn: {why_note}; position {q['position']}. "
                     f"mc-tick starts it " + (starts if capped else "on its next run while a slot is free") + f" (queue {deps.QUEUE}).")
    if not args.dry_run and args.card:
        if writes_card:
            r_set = deps.run([deps.MC, "set", args.card, "planned", card_note, "--from", deps.OPEN_STATES], check=False)
            moved = r_set.returncode == deps.EXIT_MOVED
        else:
            moved = deps._card_is_done(args.card)
        if moved:
            deps._drop_queued(qid=q.get("id"), card=args.card)
            abort_why = f"mc-spawn: aborted: card {args.card} moved (done) before queueing; queue entry removed. Nothing was created."
            deps.log(f"ABORTED-QUEUE {args.label}: card {args.card} moved (exit {deps.EXIT_MOVED}); removed queue entry {q.get('id')}")
            deps.record_refusal(args, deps.EXIT_MOVED, abort_why)
            print(abort_why, file=sys.stderr)
            return deps.EXIT_MOVED
    print(json.dumps({"dry_run": True, **q} if args.dry_run else q, ensure_ascii=False))
    print(stderr_line, file=sys.stderr)
    if log_line:
        deps.log(log_line)
    return EXIT_QUEUED

def requeue_front(args, rc, *, deps):
    """A drained spawn that did not start goes back to the head of the queue. Tab cap (4) and pause (5 before the
    start) wait without limit; other failures count, and after QUEUE_MAX_ATTEMPTS the entry leaves the queue and the
    card gets a "needs check" note (never silent)."""
    if args.dry_run:
        return
    # card boat-only-guard-and-watchdog: a boat-only refusal (10) waits for Boat like the tab cap; it never counts
    attempts = int(args.queue_attempts or 0) + (0 if rc in (4, "pause", deps.EXIT_CLAIMED, deps.EXIT_BOAT_ONLY, deps.EXIT_DISK_LOW) else 1)
    entry = _call(deps, "queue_entry", queue_entry, args, args.stack, args.workspace, attempts)
    with _call(deps, "slots_lock", slots_lock):
        rows = [r for r in deps.read_jsonl(deps.QUEUE) if r.get("id") != args.queue_id]
        if attempts < QUEUE_MAX_ATTEMPTS:
            deps.write_jsonl(deps.QUEUE, [entry] + rows)
        else:
            deps.write_jsonl(deps.QUEUE, rows)
        deps._write_reserved(deps.reservations(skip_qid=args.queue_id))
    if attempts < QUEUE_MAX_ATTEMPTS:
        deps.log(f"queue: {args.label} ({args.queue_id}) back at the head of the {args.stack} queue (exit {rc}, attempt {attempts})")
        return
    deps.log(f"queue: DROPPED {args.label} ({args.queue_id}) after {attempts} failed starts (last exit {rc})")
    if args.card:
        deps.run([deps.MC, "set", args.card, "partial", f"📥 mc-spawn queue: the queued start failed {attempts} times (last exit {rc}; "
             f"log {deps.LOG}); left the queue; needs check", "--from", "planned,partial"], check=False)  # sma-fm-set-cas: skip a moved card

def run_queued(a, *, deps):
    """A drained spawn (--queue-id): every start that does not happen goes back to the queue (requeue_front)."""
    orig_model = getattr(a, "model", None)
    pause = deps.maint_pause()
    if pause is not None:
        print(f"mc-spawn: agent work is paused ({pause}); queued job kept", file=sys.stderr)
        _call(deps, "requeue_front", requeue_front, a, "pause")
        return 5
    try:
        rc = deps.spawn(a)
    except SystemExit as e:
        rc = e.code if isinstance(e.code, int) else 1
        if e.code and not isinstance(e.code, int):
            print(e.code, file=sys.stderr)
    except Exception as e:
        print(f"mc-spawn: queued start failed: {e}", file=sys.stderr)
        rc = 1
    if rc == deps.EXIT_MOVED:
        if not a.dry_run:
            deps._drop_queued(qid=a.queue_id, card=a.card, skip_qid=a.queue_id)
            deps.log(f"queue: {a.label} ({a.queue_id}) dropped: card {a.card or '-'} moved (exit {deps.EXIT_MOVED})")
        return deps.EXIT_MOVED
    if rc not in (0, EXIT_QUEUED, deps.EXIT_MOVED):
        if deps.STARTED:
            deps.log(f"queue: {a.label} ({a.queue_id}) failed after its tab {deps.STARTED[0]} was made (exit {rc}); not requeued")
        else:
            a.model = orig_model  # never bake cap_check/spawn model mutations into the requeued entry
            _call(deps, "requeue_front", requeue_front, a, rc)
    return rc

def queued_cmd(r, *, deps):
    cmd = [sys.executable, deps.SELF, "--label", r["label"], "--cwd", r["cwd"], "--task", r["task"],
           "--stack", r["stack"], "--workspace", r["workspace"], "--queue-id", r["id"],
           "--queue-attempts", str(int(r.get("attempts") or 0)), "--queue-ts", str(int(r.get("tsMs") or 0)),
           "--queue-alerted", str(int(r.get("alerted") or 0))]
    for k in ("card", "slug", "base", "model", "boat", "isolate"):
        if r.get(k):
            cmd += [f"--{k}", str(r[k])]
    if r.get("rigNeed"):  # card boat-override-guard: a queued `--boat off` keeps its named rig need
        cmd += ["--rig-need", str(r["rigNeed"])]
    if r.get("boatOnly") and not r.get("card"):  # card boat-only-guard-and-watchdog: a cardless boat-only start
        cmd += ["--boat-only"]  # stays boat-only; with a card the card field decides (the owner can lift it in flight)
    if "spilledFrom" in r:  # a spilled start that queues again keeps its own model (review round 2)
        cmd += ["--queue-spilled-from", str(r["spilledFrom"])]
    if r.get("handoff"):  # a re-queued hand-off keeps its mark (and the drain's hand-off throttle)
        cmd += ["--queue-handoff", str(r["handoff"])]
    if r.get("freshAttempt"):
        cmd += ["--fresh-attempt", str(r["freshAttempt"])]
    for kt in (r.get("keepTests") or []):
        cmd += ["--keep-tests", str(kt)]
    if r.get("priorBranch"):
        cmd += ["--prior-branch", str(r["priorBranch"])]
    if r.get("failureNote"):
        cmd += ["--failure-note", str(r["failureNote"])]
    if r.get("macOverflow"):
        cmd += ["--mac-overflow", str(r["macOverflow"])]
    return cmd + (["--no-worktree"] if r.get("no_worktree") else []) + (["--allow-low-disk"] if r.get("allowLowDisk") else [])

def launch_queued(r, *, deps):
    """Start a queued spawn in its own transient --user unit (KillMode=process): the mc-tick oneshot ends at once,
    and the spawn's detached channel waiter must survive both."""
    cmd = _call(deps, "queued_cmd", queued_cmd, r)
    env = {k: v for k, v in os.environ.items() if k != "OMP_GATE_RUN"}
    if r.get("byRun"):
        env["OMP_GATE_RUN"] = str(r["byRun"])
    if deps.LAUNCHER:
        full = [deps.LAUNCHER] + cmd
    else:
        unit = "mc-spawn-q-" + re.sub(r"[^A-Za-z0-9_.-]", "-", r["id"])
        full = ["systemd-run", "--user", "--collect", "--quiet", "--unit", unit, "-p", "KillMode=process",
                f"--setenv=PATH={os.environ.get('PATH', '')}", f"--setenv=HOME={deps.HOME}"] + [
                    f"--setenv={k}={env[k]}"
                    for k in ("OMP_GATE_RUN", "MC_SPAWN_MAX_TABS", "MC_MAC_OVERFLOW", "MC_MAC_HOST", "MC_MAC_MAX_JOBS",
                              "MC_RIG_OVERFLOW_CAP", "MC_SPAWN_STATE", "MC_CROSS_MODEL_REVIEW",
                              "MC_BOAT_RESEARCH_LEAST_SECRETS",
                              "MC_PROVIDERS_JSON", "MC_NEON_LANE_JSON",
                              "MC_DISK_GUARD", "MC_DISK_PATH", "MC_DISK_MIN_FREE_GIB", "MC_DISK_WARN_FREE_GIB",
                              "MC_DISK_HARD_FLOOR_GIB", "MC_BTRFS_MIN_UNALLOC_GIB", "MC_BTRFS_WARN_UNALLOC_GIB",
                              "MC_BTRFS_HARD_FLOOR_GIB")
                    if env.get(k)
                ] + cmd
    try:
        p = subprocess.run(full, capture_output=True, text=True, timeout=20, env=env)
        return p.returncode == 0, (p.stderr or p.stdout).strip()[:300]
    except Exception as e:
        return False, str(e)[:300]

def ci_watch(dry_run=False, *, deps):
    """mc-tick spawnq, before the drain (card fm-ci-wait-no-resume): end finished CI waits and queue their resumes.
    For every open card (not done/backlog/stopped) whose receipt is a blocked "waiting on CI" receipt younger than
    CI_MAX_AGE_S: read the PR's checks (a rig GitLab MR: the pipelines of its head). When all finished (green/failed) or the PR is merged/closed, mark the wait done
    in ci-wait.json (live_slots frees its slot) and, unless the card already runs again, put the card's resume at the
    head of the queue (its existing queue entry, else a new one with a resume task file, --no-worktree in the same
    folder). A finished CI whose job has not started again CI_ALERT_S later gets one #omp-alerts line; so does a
    wait mc-spawn cannot watch (no PR number; no repo URL and no job folder) and, after 4 x CI_ALERT_S, one whose gh
    lookup keeps failing or whose PR shows no checks. A receipt without tsMs is keyed by a hash of its text (ci_key).
    A card with an open blocker is not resumed (ci_open_blockers): its record gets `held` and its slot is free. When the
    blockers are done, the PR is read again and the resume is queued as usual. A record that was held (`heldAt`) has no
    age limit: mc-autogrind leaves a CI wait to this watch, so nothing else resumes the card.
    Returns the queue rows a dry run would leave (None when the queue would not change)."""
    cards, now = deps.card_list(), deps._now_ms()
    by_id = {c["id"]: c for c in cards}
    ledger, changed, sim, cache = _call(deps, "ci_ledger", ci_ledger), False, None, {
        "deadline": time.time() + deps.CI_BUDGET_S, "skipped": [], "byId": by_id}
    for c in cards:
        cid = c["id"]
        if c.get("s") in ("done", "backlog") or deps.STOPNOTE.search(str(c.get("n") or "")):
            continue
        r = _call(deps, "_receipt", _receipt, cid)
        if r.get("result") != "blocked" or not CI_WAIT.search(str(r.get("summary") or "")):
            continue
        ts, key = int(r.get("tsMs") or 0), _call(deps, "ci_key", ci_key, cid, r)
        L = dict(ledger.get(key) or {"card": cid, "first": now})
        if ts and now - ts > deps.CI_MAX_AGE_S * 1000 and not L.get("heldAt"):
            continue
        try:
            sim = _call(deps, "ci_watch_one", ci_watch_one, c, r, key, L, now, dry_run, sim, cache)
        except Exception as e:  # one bad card never stops the others or the drain; its record is not saved (retry)
            deps.CI_DONE_EXTRA.discard(key)
            print(f"{'DRY ' if dry_run else ''}CI wait {cid}: watch failed: {e}")
            if not dry_run:
                deps.log(f"ci: {cid}: watch failed: {e!r}")
            continue
        if L != ledger.get(key):
            ledger[key], changed = L, True
    if cache["skipped"]:
        print(f"{'DRY ' if dry_run else ''}CI watch: time budget ({deps.CI_BUDGET_S:g} s) used up; next tick checks "
              f"{', '.join(cache['skipped'])}")
        if not dry_run:
            deps.log(f"ci: budget {deps.CI_BUDGET_S:g} s used up; skipped {', '.join(cache['skipped'])}")
    if changed and not dry_run:
        keep = {k: v for k, v in ledger.items() if now - int(v.get("first") or now) < 14 * 86400 * 1000
                or (v.get("heldAt") and (by_id.get(v.get("card")) or {}).get("s") not in (None, "done"))}
        _call(deps, "_save_ci_ledger", _save_ci_ledger, keep)
    return sim

def ci_open_blockers(c, by_id, *, deps):
    """The open blockers of card c (card ci-watch-respect-blockedby): the cards in its blockedBy that are not done, or
    done with a pending Boat MR (mc-autogrind's rule). A ref that is no card holds nothing: no one would end that hold.
    blockedBy of a receipt is not read: mc-autoclear R11 checks it and copies it to the card earlier in the same tick.
    Raises when the rule cannot be read; the caller then starts nothing."""
    refs = [b for b in deps._tags(c.get("blockedBy")) if b in by_id]
    done = [b for b in refs if by_id[b].get("s") == "done"]
    pending = _call(deps, "autogrind_mod", autogrind_mod)._pending_done_blockers(done, by_id) if done else {}
    return [b for b in refs if b not in done or b in pending]

def ci_watch_one(c, r, key, L, now, dry_run, sim, cache, *, deps):
    """ci_watch for one card's CI-wait receipt; updates the ledger record L in place. Returns the dry-run queue.
    `cache` keeps the Herdr pane list for the whole watch (read once, only when needed)."""
    cid, pre = c["id"], "DRY " if dry_run else ""
    if "panes" not in cache:
        cache["panes"] = None
    blockers = _call(deps, "ci_open_blockers", ci_open_blockers, c, cache["byId"])
    if L.get("held"):
        if c.get("s") == "running":  # started by hand: this wait is over
            L.pop("held")
            L.update(ciDone=now, resumed="card already running")
        elif blockers:
            L["held"] = blockers
            if dry_run:
                print(f"DRY CI wait {cid}: PR #{L.get('pr')} {L.get('ci')}; not resumed, waits for {', '.join(blockers)}")
            return sim
        else:  # an ordinary CI wait again: the PR can have a new head or a new CI run by now
            for k in ("held", "ciDone", "alerted", "stuck", "alertedStuck"):  # no alert counts the hold
                L.pop(k, None)
            print(f"{pre}CI wait {cid}: its blockers are done; reads PR #{L.get('pr')} again")
            if not dry_run:
                deps.log(f"ci: {cid}: blockers done; reads PR #{L.get('pr')} again")
    elif blockers and L.get("ciDone") and c.get("s") != "running":
        handled, sim = _call(deps, "ci_late_blocker", ci_late_blocker, cid, r, L, blockers, now, dry_run, sim)
        if handled:
            return sim
    if not L.get("ciDone"):
        pr, repo = _call(deps, "ci_target", ci_target, r)
        if pr and repo in (None, GITLAB_KEY):
            cache["panes"] = cache["panes"] if cache["panes"] is not None else deps.panes()
            ctx = deps._job_ctx(cid, r, cache["panes"])
            repo = _call(deps, "ci_folder_repo", ci_folder_repo, repo, ctx.get("cwd"))
            if repo is False:
                pr = None
        if not pr:
            if not L.get("cannot"):
                L["cannot"] = now
                print(f"{pre}CI wait {cid}: the receipt names no PR (or no repo URL and no job folder); cannot watch it")
                if not dry_run:
                    deps.log(f"ci: {cid} receipt {r.get('tsMs')} cannot be watched (no PR, or no repo and no folder)")
            _call(deps, "ci_alert", ci_alert, cid, L, now, dry_run, "mc-spawn cannot watch its CI-wait receipt (no PR number, or no repo URL "
                     "and no job folder), so nothing frees its slot or resumes it", since=int(L["cannot"]),
                     flag="alertedStuck")
            return sim
        if L.pop("cannot", None):  # watched after all (an older version could not): its alert was about something else
            L.pop("alertedStuck", None)
        if time.time() > cache["deadline"]:  # budget used up: this card waits for the next tick
            cache["skipped"].append(cid)
            return sim
        cache["panes"] = cache["panes"] if cache["panes"] is not None else deps.panes()
        ctx = deps._job_ctx(cid, r, cache["panes"])
        state, detail = _call(deps, "ci_state", ci_state, pr, repo, ctx["cwd"])
        L.update(pr=pr, repo=repo, ci=state, detail=detail, checked=now)
        if state in ("pending", "unknown"):
            if dry_run:
                print(f"DRY CI wait {cid}: PR #{pr} {state} ({detail})")
            if state == "unknown" or detail == "no checks yet":  # gh keeps failing, or the PR has no CI at all
                L.setdefault("stuck", now)
                _call(deps, "ci_alert", ci_alert, cid, L, now, dry_run, f"the CI state of PR #{pr} cannot be read ({state}: {detail})",
                         since=int(L["stuck"]), delay_s=4 * deps.CI_ALERT_S, flag="alertedStuck")
            else:
                L.pop("stuck", None)
            return sim
        L["ciDone"] = now
        if dry_run:
            deps.CI_DONE_EXTRA.add(key)
        else:
            deps.log(f"ci: {cid} PR #{pr} {state} ({detail}); CI wait ended, slot freed")
        if c.get("s") == "running":
            L["resumed"] = "card already running"
            print(f"{pre}CI wait {cid}: PR #{pr} {state} ({detail}); card already runs again")
        elif blockers:
            L.update(held=blockers, heldAt=now)
            print(f"{pre}CI wait {cid}: PR #{pr} {state} ({detail}); not resumed, waits for {', '.join(blockers)}")
            if not dry_run:
                deps.log(f"ci: {cid}: not resumed, waits for {', '.join(blockers)}")
            return sim
        else:
            sim = _call(deps, "ci_requeue", ci_requeue, c, r, L, ctx, state, detail, dry_run, sim)
    if not L.get("alerted"):
        started = c.get("s") in ("running", "done") or any(
            e.get("card") == cid and int(e.get("tsMs") or 0) >= int(L["ciDone"]) for e in deps.read_jsonl(deps.SPAWNED))
        if not started:
            why = L.get("resumed") or "not queued"
            q = sim if sim is not None else deps.read_jsonl(deps.QUEUE)
            pos = next((i + 1 for i, x in enumerate(q) if x.get("card") == cid), None)
            if pos:
                why = f"queue position {pos}" + (f"; dev freeze ({deps.dev_freeze()})" if deps.dev_freeze() is not None else "")
            _call(deps, "ci_alert", ci_alert, cid, L, now, dry_run, f"CI for PR #{L.get('pr')} went {L.get('ci')} and the job has not started "
                     f"again ({why})", since=int(L["ciDone"]))
    return sim

def ci_late_blocker(cid, r, L, blockers, now, dry_run, sim, *, deps):
    """A blocker came after the resume was queued: take the resume out of the queue and hold the card as if the blocker
    had been there when CI ended. A start that a person or Chief queued stays. Returns (handled, dry-run queue);
    not handled = no queued resume of the CI watch."""
    rows = sim if sim is not None else deps.read_jsonl(deps.QUEUE)
    path = _call(deps, "ci_resume_path", ci_resume_path, cid, r)
    mine = next((x for x in rows if x.get("card") == cid and x.get("task") == path), None)
    if not mine:
        return False, sim
    print(f"{'DRY ' if dry_run else ''}CI wait {cid}: its resume leaves the queue, waits for {', '.join(blockers)}")
    if dry_run:
        return True, [x for x in rows if x is not mine]
    # partial, as before the resume: mc-autogrind starts planned cards and must leave this one to the CI watch
    if deps.run([deps.MC, "set", cid, "partial", f"⏳ CI wait: PR #{L.get('pr')} {L.get('ci')}; the resume waits for "
                 f"{', '.join(blockers)}.", "--from", "planned,partial,blocked,open,waiting"], check=False).returncode == deps.EXIT_MOVED:
        return True, sim  # it started or closed meanwhile: the drain and the next tick see its new state
    deps._drop_queued(qid=mine.get("id"))
    L.update(held=blockers, heldAt=now)
    deps.log(f"ci: {cid}: queued resume held, waits for {', '.join(blockers)}")
    return True, sim

def ci_alert(cid, L, now, dry_run, what, since, delay_s=None, flag="alerted", *, deps):
    """One #omp-alerts line per CI wait and `flag` once `since` is CI_ALERT_S (or delay_s) old; never while paused."""
    if L.get(flag) or now - since < (deps.CI_ALERT_S if delay_s is None else delay_s) * 1000 or deps.maint_pause() is not None:
        return
    text = (f"🔁 mc-spawn CI wait: `{cid}`: {what} for {round((now - since) / 60000)} min. Check the card and start "
            f"its resume (mc-spawn --drain-queue --dry-run shows the queue). ⚓ item:{cid}")
    print(("DRY " if dry_run else "") + text)
    if dry_run:
        return
    ok, detail = deps.post("omp-alerts", text, timeout=5)
    deps.log(f"ci: alert for {cid}: {'posted ' + detail if ok else 'FAILED ' + detail}")
    if ok:  # once per CI wait; a failed post is tried again next tick
        L[flag] = now

def ci_resume_path(cid, r, *, deps):
    """The resume task file that ci_requeue writes for CI-wait receipt r. It also names the queue entry that the CI
    watch made (ci_late_blocker), also after a failed start put that entry back."""
    return os.path.join(deps.RESUME_DIR, f"{re.sub(r'[^A-Za-z0-9_.-]', '-', cid)}-{int(r.get('tsMs') or 0)}.md")

def ci_requeue(c, r, L, ctx, state, detail, dry_run, sim, *, deps):
    """Put the card's resume at the head of the queue: its queued entry moves there, else a new entry with a resume
    task file (same folder, no new worktree). Returns the simulated queue for a dry run."""
    cid, pr = c["id"], L.get("pr")
    st = ctx.get("stack") or deps.card_stack(c)
    with _call(deps, "slots_lock", slots_lock):
        rows = sim if sim is not None else deps.read_jsonl(deps.QUEUE)
        mine = [x for x in rows if x.get("card") == cid]
        others = [x for x in rows if x.get("card") != cid]
        resume_path = None
        if mine:
            head = {**mine[0], "resume": "ci"}
            how = "moved its queued entry to the head of the queue"
        elif ctx.get("cwd") and os.path.isdir(ctx["cwd"]):
            path = _call(deps, "ci_resume_path", ci_resume_path, cid, r)
            resume_path = path
            label = "🔁 " + re.sub(r"^🔁\s*", "", ctx.get("label") or cid)
            is_boat = bool(ctx.get("boat_env") or ctx.get("boat_worker"))
            boat_base = ctx.get("boat_base")
            if is_boat and boat_base and not boat_base.startswith("origin/"):
                boat_base = f"origin/{boat_base}"
            head = {"id": f"r{deps._now_ms()}-{os.getpid()}", "tsMs": deps._now_ms(), "stack": st, "label": label,
                    "cwd": ctx["cwd"], "task": path, "card": cid, "slug": None, "base": boat_base if is_boat else None,
                    "workspace": ctx.get("workspace"), "no_worktree": not is_boat, "attempts": 0, "resume": "ci"}
            if is_boat:
                head["boat"] = ctx.get("boat_env") or "auto"
                if ctx.get("boat_model"):
                    head["model"] = ctx["boat_model"]
            elif ctx.get("mac_branch"):  # no rig folder to go back to: mc-spawn starts from its branch
                head.update(no_worktree=False, base=deps.saved_base(ctx["cwd"], ctx.get("mac_base")))
            if ctx.get("isolate") and ctx.get("isolate") not in ("boat", "mac"):
                head["isolate"] = ctx["isolate"]
            how = f"queued its resume at the head of the {st} queue ({path})"
        else:
            L["resumed"] = "no folder known for a resume"
            print(f"{'DRY ' if dry_run else ''}CI wait {cid}: PR #{pr} {state} ({detail}); no folder known, cannot queue a resume")
            if not dry_run:
                deps.log(f"ci: {cid} PR #{pr} {state}: no folder known for a resume")
            return sim
        new = [head] + others
    if dry_run:
        L.update(resumed="queued", qid=head["id"])
        print(f"DRY would have CI wait {cid}: PR #{pr} {state} ({detail}); {how}")
        return new
    r_set = deps.run([deps.MC, "set", cid, "planned", f"🔁 CI wait ended: PR #{pr} {state} ({detail}). mc-spawn {how}; "
                 "mc-tick starts it as soon as its stack has a free slot (the ended wait holds none).",
                 "--from", deps.OPEN_STATES], check=False)
    if r_set.returncode == deps.EXIT_MOVED:
        deps._drop_queued(card=cid)
        L.pop("qid", None)
        L["resumed"] = "card moved (skipped)"
        deps.log(f"ci: {cid}: card moved (exit {deps.EXIT_MOVED}); skipped resume")
        return sim
    if resume_path:
        os.makedirs(deps.RESUME_DIR, exist_ok=True)
        with open(resume_path, "w", encoding="utf-8") as f:
            f.write(_call(deps, "resume_task", resume_task, cid, r, state, detail, pr, L.get("repo"), ctx))
    with _call(deps, "slots_lock", slots_lock):
        cur_others = [x for x in deps.read_jsonl(deps.QUEUE) if x.get("card") != cid]
        deps.write_jsonl(deps.QUEUE, [head] + cur_others)
    L.update(resumed="queued", qid=head["id"])
    print(f"CI wait {cid}: PR #{pr} {state} ({detail}); {how}")
    deps.log(f"ci: {cid}: {how}")
    return sim

def autogrind_mod(*, deps):
    if not deps._AUTOGRIND:
        path = os.environ.get("MC_SPAWN_AUTOGRIND") or os.path.join(deps.HERE, "mc-autogrind")
        loader = importlib.machinery.SourceFileLoader("mc_autogrind_gate", path)
        spec = importlib.util.spec_from_loader("mc_autogrind_gate", loader)
        mod = importlib.util.module_from_spec(spec)
        loader.exec_module(mod)
        deps._AUTOGRIND.append(mod)
    return deps._AUTOGRIND[0]

def queued_risk_gate(r, cards, *, deps):
    """Card fm-spawnq-risk-gate: the autogrind owner/risk rule that holds a queued entry's card, else None;
    "gate check failed (...)" when the rules cannot be read (the caller keeps the entry: fail closed)."""
    try:
        by_id = {c["id"]: c for c in cards}
        c = by_id.get(r.get("card"))
        if c is None:
            return "gate check failed (card not in items.json)"  # fail closed: an unreadable items.json lists no card
        text = open(r.get("task") or "", encoding="utf-8", errors="replace").read(200_000) if r.get("task") else ""
        ag = _call(deps, "autogrind_mod", autogrind_mod)
        row_need = r.get("rigNeed") if ag.mc_gates.card_needs_desktop({"rigNeed": r.get("rigNeed")}) else None
        seen = {**c, "rigNeed": "; ".join(str(x) for x in (row_need, c.get("rigNeed")) if x and x != ag.mc_boat.DESKTOP_GUESS)} if row_need else c  # the risk rules read it
        gate = ag.queue_gate(seen, text, deps.card_stack(c), by_id)  # the card's own stack, like autogrind
        # Card autogrind-desktop-job-sandbox: a hand-off starts in the job sandbox, unless it was queued with --isolate off.
        if not gate and str(r.get("isolate") or "").lower() != "off" and ag.mc_gates.card_needs_beyond_relay(seen, text):
            return f"{ag.mc_gates.BEYOND_RELAY_HOLD} (no job sandbox reaches it; Chief: mc-spawn --isolate off)"
        return gate
    except Exception as e:
        return f"gate check failed ({type(e).__name__}: {str(e)[:80]})"

def row_desktop_need(r, card, *, deps):
    """The card field rigNeed that keeps a need for the signed-in Chrome or the desktop which only queue row r or its task
    file names, else None. The card and its own task file are all that the owner menu and the next start read."""
    import mc_boat

    def text(path):
        try:
            with open(path or "", encoding="utf-8", errors="replace") as f:
                return f.read(200_000)
        except OSError:
            return ""
    gates, card = _call(deps, "autogrind_mod", autogrind_mod).mc_gates, card or {}
    own = text(gates.task_file(card, os.path.dirname(deps.ITEMS)))
    needs = mc_boat.declared_rig_needs({"rigNeed": r.get("rigNeed")}, text(r.get("task")))
    # First what no sandbox reaches: a card that names only the signed-in Chrome does not hold for a desktop need of the row.
    for wants in (gates.card_needs_beyond_relay, gates.card_needs_desktop):
        if wants(card, own):
            return None
        if named := next((t for t in needs if wants({"rigNeed": t})), None):
            return "; ".join(x for x in (named, str(card.get("rigNeed") or "")) if x and x != mc_boat.DESKTOP_GUESS)
    return None

def queued_boat_only_wait(r, by_id, start_model=None, *, deps):
    """Card boat-only-guard-and-watchdog: why a boat-only queue entry (row boatOnly, or card boatOnly 1) must wait
    now, else None. It waits while the route has no Boat env, or while it is a Claude-only card and its start model
    is no Boat Claude model (spawn() would then refuse it: never Boat Neon, never the rig)."""
    import mc_boat
    if r.get("card") and r["card"] not in by_id and os.path.exists(deps.ITEMS) and deps._json(deps.ITEMS, None) is None:
        # The card is the only carrier of the rule; while items.json cannot be read, a carded entry waits instead of
        # starting on the stand-in card (which routes to the rig) (round-3 review).
        return "items.json unreadable: boatOnly cannot be checked; it waits"
    card = _call(deps, "_card_for_boat", _card_for_boat, r.get("card"), by_id) if r.get("card") else None
    if not (mc_boat.card_boat_only(card) if r.get("card") else r.get("boatOnly")):
        return None  # with a card, the card field is the one source of truth (lifted = no wait)
    text = _call(deps, "_read_task_with_orig", _read_task_with_orig, r.get("task")) or ""
    try:
        env, why = mc_boat.explain_boat_route(
            r.get("boat") or "auto", r.get("cwd"), rig_need=r.get("rigNeed"), card=card, card_id=r.get("card"),
            risk=(card or {}).get("risk"), stack=r.get("stack"), task_text=text, label=r.get("label") or "",
            receipt=_call(deps, "_receipt", _receipt, r["card"]) if r.get("card") else None)
    except ValueError as e:
        env, why = None, str(e)
    if not env:
        return f"boat-only: no Boat route now ({str(why or '')[:160]})"
    return None

def queued_claims_held(r, cards, all_panes, *, deps):
    """Holder text when a queued entry's task Claims: resources are held by another live job, else None."""
    try:
        text = open(r.get("task") or "", encoding="utf-8", errors="replace").read(200_000)
        fc = deps.coord_mod()
        want, _ = fc.task_claims(text)
        if not want:
            return None
        now, by_id = fc.now_ms(), {x["id"]: x for x in cards}
        receipts = os.environ.get("MC_SPAWN_RECEIPTS") or os.path.join(os.path.dirname(deps.ITEMS), "receipts")
        live_p = {str(v).lower() for p in all_panes for v in (p.get("pane_id"), p.get("tab_id")) if v} or None
        active = fc.job_activity(os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.ITEMS), "running.json"), now)
        live, _ = fc.split_live(fc.read(fc.path_for(deps.ITEMS)), by_id, lambda x: fc.receipt_ms(receipts, x), live_p, now, active)
        hits = fc.conflicts(live, r.get("card"), want)
        return "; ".join(f"{w} held by card {h['card']}" for w, h in hits) or None
    except Exception:
        return None  # the start itself checks again (coord_guard)

def drain_queue(dry_run=False, *, deps):
    """mc-tick step spawnq: start queued spawns whose stack has a free slot, oldest first per stack.
    Paused agent work (exit 5 rule) and a workspace over the tab cap (exit 4 rule) keep the queue as it is.
    Entries whose card is done, parked (backlog) or already running elsewhere leave the queue (logged).
    First ci_watch ends finished CI waits (frees their slots) and puts their resumes at the head of the queue.
    A card whose only slot is its own idle CI wait takes that slot over (own_ci_slot) and does not wait for a free one."""
    if deps.HERE not in sys.path:
        sys.path.insert(0, deps.HERE)
    import mc_mac
    try:
        sim = _call(deps, "ci_watch", ci_watch, dry_run)
    except Exception as e:  # the CI watch must never stop the queue
        sim = None
        print(f"mc-spawn --drain-queue: CI watch failed: {e}")
        if not dry_run:
            deps.log(f"ci: watch failed: {e!r}")
    if not (sim if sim is not None else deps.read_jsonl(deps.QUEUE)):
        return 0
    pause = deps.maint_pause()
    if pause is not None:
        print(f"mc-spawn --drain-queue: agent work is paused ({pause}); queue kept")
        return 0
    caps, nconf = _call(deps, "stack_caps", stack_caps), deps.neon_conf()
    disk_st = deps.disk_mod().check_disk_headroom()
    tabs_ok, start, drop, alert, holds, gated, walls = {}, [], [], [], {}, [], []
    hfree, hstarts, hhold = {}, 0, False  # sweep hand-offs (card sweep-cap-handoff); hhold: False = not read yet
    lanes = {}
    def lane_count(lane):
        # Live jobs of a lane over all stacks, counted once per run: under the lock the panes, cards and reservations it
        # reads do not change, and one count reads the slots of every stack (card fm-spawn-drain-ps-lock).
        if not lanes:
            lanes.update(deps.live_lane_counts(all_panes, cards, res=res_all, conf=nconf))
        return lanes.get(lane, 0)
    with _call(deps, "slots_lock", slots_lock), deps.slot_snapshot():
        # Under the lock, like the queue (card mc-drain-reads-cards-in-lock): a card set to planned and queued while the
        # drain waited for the lock was still `running` in an earlier read, and its new entry was dropped.
        cards = deps.card_list()
        state = {c["id"]: c.get("s") for c in cards}
        by_id = {c["id"]: c for c in cards}
        # stop-sync (card dev-freeze-gate): a card stopped while its start was in flight must not come back from the queue
        stopped = {c["id"] for c in cards if deps.STOPNOTE.search(str(c.get("n") or ""))}
        all_panes = deps.panes()  # under the lock: a start from the last tick that just made its tab counts
        btabs = deps.boat_tabs()  # same rows as the slot counts: a Boat job recorded meanwhile is no rig job
        rows, keep, free = (sim if sim is not None else deps.read_jsonl(deps.QUEUE)), [], {}
        res_all = deps.reservations()
        guarded = {x.get("card") for x in res_all if x.get("guard")}  # cards whose mc-spawn process still runs
        fz = deps.dev_freeze()
        for r in rows:
            st = deps.job_stack(r.get("stack"))
            if fz is not None and st not in deps.FREEZE_ALLOWED:
                keep.append(r)  # card dev-freeze-gate: held while regular work is frozen
                continue
            s = state.get(r.get("card")) if r.get("card") else None
            if r.get("card") in guarded and s != "done":
                # mc-spawn adds the entry first and sets the card to planned after it (report_queued). A start now would
                # also meet that process's own guard, be refused as a duplicate and use up one attempt.
                print(f"mc-spawn --drain-queue: {r.get('label')} stays queued: its mc-spawn still sets the card")
                keep.append(r)
                continue
            if r.get("card") in stopped:
                drop.append((r, "card stopped"))
                continue
            if s in ("done", "backlog", "running") or not (r.get("label") and r.get("cwd") and r.get("task") and r.get("id")):
                drop.append((r, s or "incomplete entry"))
                continue
            if r.get("handoff") and r.get("card"):
                # Card fm-spawnq-risk-gate: a sweep hand-off is an automatic start, so autogrind's owner and risk gates
                # apply (09:45 11-20: credential cards were handed off). Direct spawns are not gated here.
                gate = _call(deps, "queued_risk_gate", queued_risk_gate, r, cards)
                if gate and (gate.startswith("gate check failed") or "fail closed" in gate or "unreadable" in gate):
                    print(f"mc-spawn --drain-queue: {r.get('label')} waits: {gate}")
                    # fail closed: an unreadable rule set never starts a hand-off; the 2 h alert still sees it
                    if deps._now_ms() - int(r.get("tsMs") or 0) > deps.QUEUE_ALERT_S * 1000 and not r.get("alerted"):
                        alert.append(r)
                    keep.append(r)
                    continue
                if gate:
                    drop.append((r, f"risk gate: {gate}"))
                    gated.append((r, gate))
                    continue
            run = deps.bot_run(r.get("card"), cards, own=r.get("byRun") or "")
            if run:
                # Card autogrind-dup-of-bot-run: the start would be refused (exit 7) and use up an attempt.
                print(f"mc-spawn --drain-queue: {r.get('label')} waits: Discord bot run {run['id'] or '?'} works on its card")
                keep.append(r)
                continue
            held = _call(deps, "queued_claims_held", queued_claims_held, r, cards, all_panes)
            if held:  # card agent-coordination-protocol: waits in place; it takes no slot and blocks no other entry
                print(f"mc-spawn --drain-queue: {r.get('label')} waits: {held}")
                keep.append(r)
                continue
            def lane_free(model):
                k = (st, deps.lane_of(model, nconf))  # one count per lane (Claude, Neon, Boat Claude)
                if k not in free:
                    cap = deps.neon_cap(st, nconf) if k[1] == "neon" else deps.boat_claude_cap(st, nconf) \
                        if k[1] == "boatclaude" else caps.get(st)
                    lh = {}
                    held_l = deps.lane_split(deps.live_slots(st, all_panes, cards, lh), cards, model, nconf, btabs)
                    holds.setdefault(st, lh)  # once per stack: an own-slot pop is never undone by the other lane
                    free[k] = cap - len(set(held_l.values())) - len(deps.lane_rows(deps.reservations(st), model, nconf, by_id=by_id)) \
                        if cap else (0 if k[1] != "claude" else len(rows))
                    if deps.lane_paused(k[1]):
                        free[k] = 0
                return k
            lmodel, smodel = deps.lane_model(
                r.get("model"), r.get("boat"), r.get("cwd"), nconf,
                card=_call(deps, "_card_for_boat", _card_for_boat, r.get("card"), by_id), card_id=r.get("card"),
                task_text=_call(deps, "_read_task_with_orig", _read_task_with_orig, r.get("task")), label=r.get("label") or "",
                receipt=_call(deps, "_receipt", _receipt, r["card"]) if r.get("card") else None,
                stack=st, boat_only=bool(r.get("boatOnly")),
            )
            rs = r if smodel == r.get("model") else (
                {**r, "model": smodel, "spilledFrom": r.get("model") or ""} if smodel else
                {**{k: v for k, v in r.items() if k != "model"}, "spilledFrom": r.get("model") or ""}
            )
            # Card boat-only-guard-and-watchdog: a boat-only entry with no Boat route now, or one whose lane is the
            # rig Claude lane (Claude-only card, Boat Claude lane closed), waits in place; it takes no slot and is not
            # started just to be refused (mc-spawn's own gate stays the last word).
            bo_why = _call(deps, "queued_boat_only_wait", queued_boat_only_wait, r, by_id, smodel)
            cl_wait = None if bo_why else deps.boat_claude_wait(lmodel)
            if bo_why:
                print(f"mc-spawn --drain-queue: {r.get('label')} waits: {bo_why}")
                if deps._now_ms() - int(r.get("tsMs") or 0) > deps.QUEUE_ALERT_S * 1000 and not r.get("alerted"):
                    alert.append({**r, "_waitWhy": bo_why})  # the alert names this cause, not a full stack
                keep.append(r)
                continue
            lk = lane_free(lmodel)
            _row_card = _call(deps, "_card_for_boat", _card_for_boat, r.get("card"), by_id)
            _row_task = _call(deps, "_read_task_with_orig", _read_task_with_orig, r.get("task"))
            _row_bypass = bool(r.get("allowLowDisk"))
            # Enforce hard_floor upfront (blocks Boat, Mac, and rig except cleanup jobs).
            d_floor_blocked, d_floor_why, _ = deps.disk_mod().spawn_gate(
                _row_card, _row_task, is_remote=True, explicit_bypass=_row_bypass, status=disk_st,
            )
            if d_floor_blocked:
                print(f"mc-spawn --drain-queue: {r.get('label')} waits: rig disk low ({d_floor_why})")
                if deps._now_ms() - int(r.get("tsMs") or 0) > deps.QUEUE_ALERT_S * 1000 and not r.get("alerted"):
                    alert.append({**r, "_waitWhy": f"rig disk low ({d_floor_why})"})
                keep.append(r)
                continue
            # Under critical disk (above hard_floor), block local rig starts while still letting Boat and Mac-overflow run.
            local_disk_blocked, local_disk_why, _ = deps.disk_mod().spawn_gate(
                _row_card, _row_task, is_remote=(lk[1] != "claude"), explicit_bypass=_row_bypass, status=disk_st,
            )
            ws = r.get("workspace") or deps.pick_workspace(all_panes, None)
            if ws not in tabs_ok:
                cap_why = deps.tab_cap(ws, all_panes)  # None also when an overflow workspace has room or can be made
                tabs_ok[ws] = cap_why is None
                if not tabs_ok[ws]:
                    print(f"mc-spawn --drain-queue: workspace {ws} is over {deps.MAX_TABS} tabs and no overflow workspace "
                          f"has room; its queued jobs wait")
                    walls.append((ws, cap_why))
            own = caps.get(st) and deps.own_ci_slot(r.get("card"), holds[st], cards, res_all)
            # Card sweep-cap-handoff (review finding 1): a sweep hand-off on a stack without a cap starts only while
            # that stack has fewer than HANDOFF_CAP live jobs (autogrind's default cap) and at most HANDOFF_PER_RUN
            # hand-offs start per tick, so a capped sweep never floods an uncapped stack with sessions.
            h_ok = True
            if r.get("handoff"):
                if hhold is False:
                    hhold = _call(deps, "handoff_hold", handoff_hold)
                    if hhold:
                        print(f"mc-spawn --drain-queue: sweep hand-offs wait: {hhold}")
                h_ok = not hhold
            if h_ok and r.get("handoff") and not caps.get(st):
                if st not in hfree:
                    hfree[st] = HANDOFF_CAP - len(set(deps.live_slots(st, all_panes, cards).values())) - len(deps.reservations(st))
                h_ok = hfree[st] > 0 and hstarts < deps.HANDOFF_PER_RUN
            # Unified model priority (74a38ee/b3bc8e6, card fix-main-ci-boat-unified-model-priority):
            # lane_model() already assigns Boat-routable rows to ("neon", boat_stack_cap) and rig-only rows to
            # ("claude", stack_caps). Never cross-lane spill a rig-only queued row into the Boat lane past stack_caps().
            rig_thresh = 0
            rig_at_thresh = False
            if deps.lane_of(lmodel, nconf) == "claude":
                rig_thresh = mc_mac.rig_overflow_threshold(nconf)
                if rig_thresh > 0:
                    rig_now = lane_count("claude") + sum(
                        1 for s_row in start if deps.lane_of(s_row.get("laneModel"), nconf) == "claude"
                    )
                    rig_at_thresh = rig_now >= rig_thresh
            # Card mac-takes-queued-jobs: a token wait closes Boat, not the Mac (its model comes from the rig's broker).
            if not cl_wait and (own or (free[lk] > 0 and not rig_at_thresh)) and tabs_ok[ws] and h_ok and not local_disk_blocked:
                if r.get("handoff") and not caps.get(st):
                    hfree[st] -= 1
                    hstarts += 1
                if own:  # its own CI-wait slot; it never takes another job's slot
                    holds[st].pop(r["card"], None)
                else:
                    free[lk] -= 1
                start.append({**{k: v for k, v in rs.items() if k != "own"}, "stack": st, "workspace": ws, "laneModel": lmodel,
                              **({"own": True} if own else {})})
                continue
            # Card mac-lane-first: a Boat job whose lane has no free slot also takes a free Mac slot. (With a free Boat
            # slot the started mc-spawn tries the Mac first by itself, see cap_check.)
            if tabs_ok[ws] and h_ok and (_row_wants_mac(r, nconf) or not cl_wait and deps.lane_of(lmodel, nconf) == "claude"):
                mac_active = lane_count("mac") + sum(
                    1 for s_row in start if s_row.get("laneModel") == mc_mac.MAC_LANE_SENTINEL
                )
                # git reads only while a Mac slot is free: the slots lock is held
                use_mac = mac_active < mc_mac.mac_overflow_cap(nconf) and mc_mac.decide_mac_overflow(
                    trigger=(f"rig local jobs >= {rig_thresh}" if rig_at_thresh else str(cl_wait) if cl_wait
                             else f"queued, no free {lk[1]} slot for stack {st}"),
                    active_mac=mac_active,
                    mode=r.get("macOverflow"),
                    conf=nconf,
                    dry_run=dry_run,
                    **_row_mac_kw(r, st, by_id, deps=deps),
                )[0]
                if use_mac:
                    if r.get("handoff") and not caps.get(st):
                        hfree[st] -= 1
                        hstarts += 1
                    start.append({**{k: v for k, v in rs.items() if k != "own"}, "stack": st, "workspace": ws,
                                  "laneModel": mc_mac.MAC_LANE_SENTINEL, "macOverflow": "on", "macSpilled": True})
                    continue
                if not cl_wait and rig_at_thresh and free[lk] > 0 and not local_disk_blocked:
                    # Global rig threshold hit but Mac overflow unavailable/ineligible: fall back to available rig slot.
                    if r.get("handoff") and not caps.get(st):
                        hfree[st] -= 1
                        hstarts += 1
                    free[lk] -= 1
                    start.append({**{k: v for k, v in rs.items() if k != "own"}, "stack": st, "workspace": ws, "laneModel": lmodel})
                    continue
            if local_disk_blocked:
                print(f"mc-spawn --drain-queue: {r.get('label')} waits: rig disk low ({local_disk_why})")
                if deps._now_ms() - int(r.get("tsMs") or 0) > deps.QUEUE_ALERT_S * 1000 and not r.get("alerted"):
                    alert.append({**r, "_waitWhy": f"rig disk low ({local_disk_why})"})
                keep.append(r)
                continue
            # card fm-spawn-queue-wait-reason: a closed lane is no full stack; the alert names the cause
            paused = deps.lane_paused(lk[1])
            hold = deps.lane_hold(st, lk[1], cl_wait, paused) if cl_wait or paused or (lk[1] == "neon" and not deps.neon_cap(st, nconf)) else None
            if hold:
                print(f"mc-spawn --drain-queue: {r.get('label')} waits: {hold['why']}")
            if deps._now_ms() - int(r.get("tsMs") or 0) > deps.QUEUE_ALERT_S * 1000 and not r.get("alerted"):
                alert.append({**r, "_hold": hold} if hold else r)
            keep.append(r)
        if not dry_run and (start or drop):
            deps.write_jsonl(deps.QUEUE, keep)
            if start:  # hold the slots until each started spawn reserves its own
                deps._write_reserved(deps.reservations() + [{"stack": r["stack"], "qid": r["id"], "tsMs": deps._now_ms(), "label": r["label"],
                                                   "card": r.get("card"), **({"own": True} if r.get("own") else {}),
                                                   **({"model": r["model"]} if r.get("model") else {}),
                                                   "laneModel": r.get("laneModel")}
                                                  for r in start])
    for r, why in drop:
        print(f"{'DRY would drop' if dry_run else 'dropped'} queued {r.get('label')} (card {r.get('card') or '-'}: {why})")
        if not dry_run:
            deps.log(f"queue: dropped {r.get('label')} ({r.get('id')}) card {r.get('card') or '-'}: {why}")
    for r, gate in ([] if dry_run else gated):
        if gate.startswith("owner hold"):
            continue  # hold.json cards are never edited (owner rule); the entry only leaves the queue
        card = by_id.get(r["card"]) or {}
        need, lost = _call(deps, "row_desktop_need", row_desktop_need, r, card), ""
        # Before the state: the owner menu and the next start read the need from the card. `host rig` keeps that start off Boat.
        for key, val in [("rigNeed", need)] + [("host", "rig")] * (not card.get("host") and not card.get("boat")) if need else []:
            if all(deps.run([deps.MC, "field", r["card"], key, val], check=False).returncode for _ in range(2)):
                lost += f" The card field {key} could not be set to: {val}."
                deps.log(f"queue: {r['card']}: could not write {key} (needs the signed-in Chrome or the desktop)")
        deps.run([deps.MC, "set", r["card"], "partial",
             f"🛡️ mc-spawn queue did not start this sweep hand-off ({r.get('handoff')}): autogrind's owner/risk rule "
             f"holds it: {gate}. Start it by hand (mc-spawn) only when that hold is wrong, or record the gate "
             f"(mc field {r['card']} risk <value>);{lost} needs check", "--from", "planned,partial"], check=False)
    for r in start:
        if dry_run:
            print(f"DRY would start queued {r['label']} (stack {r['stack']}, card {r.get('card') or '-'})"
                  + (f" on {mc_mac.mac_host()}" if r.get("macSpilled") else ""))
            continue
        ok, detail = _call(deps, "launch_queued", launch_queued, r)
        if not ok:  # back to the head; the next tick tries again
            with _call(deps, "slots_lock", slots_lock):
                # a spilled entry goes back with its own model (review: it must not stay on the spill lane)
                r = {k: v for k, v in r.items() if k not in ("own", "model", "spilledFrom", "laneModel", "macSpilled") and not (k == "macOverflow" and r.get("macSpilled"))} | \
                    ({"model": r["model"]} if r.get("model") and "spilledFrom" not in r else {}) | \
                    ({"model": r["spilledFrom"]} if r.get("spilledFrom") else {})
                deps.write_jsonl(deps.QUEUE, [r] + [x for x in deps.read_jsonl(deps.QUEUE) if x.get("id") != r["id"]])
                deps._write_reserved(deps.reservations(skip_qid=r["id"]))
        print(f"{'started' if ok else 'FAILED to start'} queued {r['label']} (stack {r['stack']}, card {r.get('card') or '-'})"
              + (f": {detail}" if detail and not ok else ""))
        deps.log(f"queue: {'started' if ok else 'launch failed for'} {r['label']} ({r['id']}) stack {r['stack']}"
            + (f": {detail}" if not ok else ""))
    for r in alert:
        h = round((deps._now_ms() - int(r.get("tsMs") or 0)) / 3.6e6, 1)
        text = (f"📥 mc-spawn queue: `{r.get('card') or r.get('label')}` has waited {h} h for a {r.get('stack')} slot "
                f"(cap {caps.get(r.get('stack'))}). Close finished {r.get('stack')} job tabs or raise the cap in "
                f"{deps.CAPS_FILE}. ⚓ item:{r.get('card') or '-'}")
        if r.get("_waitWhy"):  # card boat-only-guard-and-watchdog: a boat-only wait names its own cause and fix
            text = (f"📥 mc-spawn queue: `{r.get('card') or r.get('label')}` has waited {h} h: {r['_waitWhy']}. "
                    "Fix the Boat route (kill switch, repo env map, Boat Claude lane); only the owner lifts boatOnly. "
                    f"⚓ item:{r.get('card') or '-'}")
        if r.get("_hold"):
            text = (f"📥 mc-spawn queue: `{r.get('card') or r.get('label')}` has waited {h} h: {r['_hold']['why']}. "
                    f"mc-tick starts it when {r['_hold']['ends']}. ⚓ item:{r.get('card') or '-'}")
        print(("DRY " if dry_run else "") + text)
        if not dry_run:
            ok, detail = deps.post("omp-alerts", text, timeout=5)
            deps.log(f"queue: stuck alert for {r.get('id')}: {'posted ' + detail if ok else 'FAILED ' + detail}")
            if ok:  # once per entry; a failed post is tried again next tick
                with _call(deps, "slots_lock", slots_lock):
                    deps.write_jsonl(deps.QUEUE, [{**x, "alerted": deps._now_ms()} if x.get("id") == r.get("id") else x
                                        for x in deps.read_jsonl(deps.QUEUE)])
    for ws, why in walls:  # owner 2026-11-20: a wall never stops the queue silently (alert + each waiting card's note)
        waiting = [r for r in keep if (r.get("workspace") or deps.pick_workspace(all_panes, None)) == ws]
        deps.wall_alert(f"mc-spawn queue: {len(waiting)} queued job(s) wait: "
                   f"{why.splitlines()[0].removeprefix('mc-spawn: refused: ')}",
                   f"cap:{deps.fam_key(ws)}", cards=[r.get("card") for r in waiting], dry=dry_run)
    return 0

_PURE_EXPORTS = ('EXIT_QUEUED', 'DEFAULT_CAPS', 'RESERVE_MAX_S', 'CI_WAIT', 'HANDOFF_CAP', 'QUEUE_MAX_ATTEMPTS', 'LAUNCH_HOLD_S', 'GH_TIMEOUT_S', 'REPO_RE', 'GITLAB_KEY', 'PR_OR_MR_RE', 'GITHUB_PR_RE', 'GITLAB_REPO_RE', 'GITLAB_CI_BAD', 'ORIG_TASK_RE', 'CI_RUNNING', 'CI_BAD', 'RUN_ID_RE', 'NEWEST_RUN_WINS', 'PRI_RANK')
_STATEFUL_EXPORTS = ('slots_lock', 'stack_caps', '_autogrind_conf', '_usage_max', '_handoff_per_run', 'handoff_hold', '_receipt', 'slot_freed_ms', 'ci_wait_ms', 'ci_ledger', '_save_ci_ledger', 'ci_key', 'ci_wait_done', 'ci_target', 'ci_folder_repo', 'gitlab_get', 'gitlab_ci_state', 'pipelines_state', 'ci_state', 'current_checks', 'rollup_state', '_orig_task', '_read_task_with_orig', '_card_for_boat', 'resume_task', 'queue_entry', 'cap_check', 'card_rank', 'enqueue', 'report_queued', 'requeue_front', 'run_queued', 'queued_cmd', 'launch_queued', 'ci_watch', 'ci_open_blockers', 'ci_watch_one', 'ci_late_blocker', 'ci_alert', 'ci_resume_path', 'ci_requeue', 'autogrind_mod', 'queued_risk_gate', 'row_desktop_need', 'queued_boat_only_wait', 'queued_claims_held', 'drain_queue')
