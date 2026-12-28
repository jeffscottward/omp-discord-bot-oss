"""Git repo, worktree, merge-steps, base resolution, and safe cleanup helpers for mc-spawn (P0-3)."""
import contextlib
import fcntl
import glob
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.parse


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


def repo_info(cwd, *, deps):
    """(main working tree, top of cwd's working tree) or None when cwd is not in a git repo."""
    r = deps.git(cwd, "rev-parse", "--show-toplevel", check=False)
    if r.returncode != 0:
        return None
    top = deps.real(r.stdout.strip())
    wl = deps.git(cwd, "worktree", "list", "--porcelain").stdout
    main = next((l[9:] for l in wl.splitlines() if l.startswith("worktree ")), top)
    return deps.real(main), top

def worktrees(repo, *, deps):
    """[{path, branch}] for every working tree of repo (the first one is the main tree)."""
    out, cur = [], None
    for l in deps.git(repo, "worktree", "list", "--porcelain").stdout.splitlines():
        if l.startswith("worktree "):
            cur = {"path": deps.real(l[9:]), "branch": None}
            out.append(cur)
        elif l.startswith("branch ") and cur:
            cur["branch"] = l[7:].removeprefix("refs/heads/")
    return out

def slugify(s, *, deps):
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    return (s[:40].strip("-")) or "session"

def free_slug(repo, slug, *, deps):
    """slug, slug-2, slug-3, ...: the first one with no existing path and no existing branch."""
    for n in range(1, 100):
        s = slug if n == 1 else f"{slug}-{n}"
        path = f"{repo}-wt-{s}"
        if not os.path.exists(path) and deps.git(repo, "rev-parse", "--verify", "--quiet", f"refs/heads/ws/{s}", check=False).returncode != 0:
            return s
    raise RuntimeError(f"no free worktree name for {slug}")

def reg_update(fn, *, deps):
    os.makedirs(deps.STATE, exist_ok=True)
    with open(deps.REG + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        try:
            data = json.load(open(deps.REG))
        except Exception:
            data = {"worktrees": []}
        fn(data)
        tmp = deps.REG + ".tmp"
        with open(tmp, "w") as f:
            json.dump(data, f, indent=1)
        os.replace(tmp, deps.REG)
        return data

def reg_read(*, deps):
    try:
        return json.load(open(deps.REG)).get("worktrees", [])
    except Exception:
        return []

def merge_target(base, *, deps):
    """Local branch the worker merges into: origin/main -> main; a local --base stays as is."""
    return base.split("/", 1)[1] if base.startswith("origin/") else base

# https://github.com/o/r(.git), git@github.com:o/r(.git), ssh://git@github.com(:22)/o/r; not lookalike hosts. ssh host
# aliases and GitHub Enterprise hosts are not recognized: set `git config mc.mergeBack pr` in those repos.
GITHUB_URL = re.compile(r"^(?:[a-z][a-z0-9+.-]*://)?(?:[^@/\s]+@)?github\.com(?::\d+)?[:/]+([^/\s]+)/([^/\s]+?)(?:\.git)?/?$",
                        re.I)

def _gh_answer(path, jq, *, deps):
    """Stripped stdout of `gh api <path> --jq <jq>`; "" when gh fails or times out."""
    try:
        p = subprocess.run([deps.GH, "api", path, "--jq", jq], capture_output=True, text=True, timeout=deps.GH_TIMEOUT_S)
        return p.stdout.strip() if p.returncode == 0 else ""
    except Exception:
        return ""

def github_slug(url, *, deps):
    """owner/repo for a GitHub remote URL (GITHUB_URL forms), else None."""
    m = GITHUB_URL.search(url or "")
    return f"{m.group(1)}/{m.group(2)}" if m else None

def _cache_put(path, key, val, *, deps):
    """Set one key of a small JSON cache file under STATE: lock, temp file, os.replace; concurrent spawns keep each
    other's keys. Never writes in a --dry-run (DRY) and never raises."""
    if deps.DRY:
        return
    try:
        os.makedirs(deps.STATE, exist_ok=True)
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            old = deps._json(path, {})
            tmp = path + f".{os.getpid()}.tmp"
            with open(tmp, "w") as f:
                json.dump({**(old if isinstance(old, dict) else {}), key: val}, f, indent=1)
            os.replace(tmp, path)
    except OSError:
        pass

def merge_mode(repo, base, *, deps):
    """("pr"|"local", why): how a worktree job of this repo merges back.

    1. `git config mc.mergeBack pr|local` in the repo wins (for repos the protection check gets wrong).
    2. A base on origin of a GitHub repo whose branch is protected (GitHub API `branches/<b>.protected`, true for
       any classic branch protection) or whose rulesets require a PR (`rules/branches/<b>` has a pull_request
       rule) -> "pr": the work must land through a PR, a local merge strands it.
    3. Anything else (no GitHub origin, unprotected branch, a local --base) -> "local", the old flow.
    When gh fails, the last good answer for that repo + branch (MERGE_MODE_CACHE) is used, else "local" with a
    warning on stderr and in the log."""
    key = (repo, base)
    if key in deps._merge_modes:
        return deps._merge_modes[key]
    cfg = deps.git(repo, "config", "--get", "mc.mergeBack", check=False).stdout.strip().lower()
    if cfg in ("pr", "local"):
        res = (cfg, f"git config mc.mergeBack={cfg}")
    elif not base.startswith("origin/"):
        res = ("local", f"base {base} is a local branch")
    else:
        url = deps.git(repo, "remote", "get-url", "origin", check=False).stdout.strip()
        slug = _call(deps, "github_slug", github_slug, url)
        if not slug:
            res = ("local", "origin is not on GitHub")
        else:
            target = _call(deps, "merge_target", merge_target, base)
            ck = f"{slug}#{target}"
            qt = urllib.parse.quote(target, safe="")
            ans = _call(deps, "_gh_answer", _gh_answer, f"repos/{slug}/branches/{qt}", ".protected")
            why = f"{slug} protects {target} on GitHub"
            if ans == "false":  # a repository ruleset can require PRs without classic protection
                if _call(deps, "_gh_answer", _gh_answer, f"repos/{slug}/rules/branches/{qt}", '[.[].type] | index("pull_request") != null') == "true":
                    ans, why = "true", f"a {slug} ruleset requires PRs for {target}"
            cache = deps._json(deps.MERGE_MODE_CACHE, {})
            cache = cache if isinstance(cache, dict) else {}
            if ans in ("true", "false"):
                res = ("pr", why) if ans == "true" else ("local", f"{slug} does not protect {target}")
                if cache.get(ck) != res[0]:
                    _call(deps, "_cache_put", _cache_put, deps.MERGE_MODE_CACHE, ck, res[0])
            elif cache.get(ck) in ("pr", "local"):
                res = (cache[ck], f"cached answer for {slug} {target} (gh api failed)")
            else:
                res = ("local", f"protection of {slug} {target} unknown (gh api failed)")
                # A PR-only repo gets the local text here (the bug of card fm-spawn-pr-repo-merge-back): say so.
                warn = (f"merge-back: {res[1]}; {repo} gets the local-merge steps. If it takes changes only through "
                        f"PRs, run `git -C {repo} config mc.mergeBack pr`")
                print("mc-spawn: warning: " + warn, file=sys.stderr)
                if not deps.DRY:
                    deps.log(warn)
    deps._merge_modes[key] = res
    return res

PR_CI_TEXT = ("wait for CI at most 1 h (`timeout 3600 gh pr checks <PR> --watch`; on timeout write "
              "`mc receipt <card> blocked \"waiting on CI: PR #N, run <url>, <X> jobs queued ahead since HH:MMZ\" "
              "--evidence <PR URL>`, so mc-spawn and the PR guard resume this card when CI ends; if another card "
              "finishes the PR, add `--followup <card>`). A PR is watched until it merges or closes (owner hard rule "
              "2026-11-25, card pr-lifecycle-guard): never end a card done while its PR is open. "
              "Re-run CI at most once per commit. "
              "PR graphic (owner 2026-11-14, card pr-visuals): right after you open the PR/MR run "
              "`pr-visual <PR URL> --before \"<what was true>\" --after \"<what is true now>\"` (UI change: "
              "`--before-url <base page> --after-url <head page>`; mock data: add `--mock`) so a dark before-vs-after "
              "image sits at the top of the description; re-run it when the change moves. Never point it at pages "
              "with secrets, account, position or NLV data.")

MERGE_SCRIPT = "scripts/merge-pr"

def has_merge_script(repo, wt, base, *, deps):
    """True when the repo ships its own PR merge command (MERGE_SCRIPT) in the base tree or the worktree.

    vertex-research-public allows merges only through `scripts/merge-pr <pr> --card <card> --head <sha>` (AGENTS.md,
    owner 2026-11-12, card vertex-base-merge-serialization): the script serializes merges through the mc claim on the
    base branch. A job that follows a plain `gh pr merge` text races the other merges (card
    fm-spawn-merge-text-merge-pr)."""
    if deps.git(repo, "cat-file", "-e", f"{base}:{MERGE_SCRIPT}", check=False).returncode == 0:
        return True
    return bool(wt) and os.path.isfile(os.path.join(wt, MERGE_SCRIPT))

def deploy_rule(lock, card=None, *, deps):
    """Deploy/restart rule of the merge-back text (card fm-spawn-deploy-not-integrate-lock, 2026-11-21): a deploy
    takes the repo's deploy claim and only the locks its deploy README names, never the integrate lock. On 2026-11-19
    a vertex-web restart queued behind 27+ min of pre-push gates on that lock while the live site served 500s.
    EGM review (2026-11-22): <target> is defined for repos without a README, the rule wins over task text that says
    otherwise, and the deploy pins the exact merged SHA because no lock keeps a merge from landing meanwhile."""
    return (f"a deploy or service restart follows the repo's deploy README (or the task's deploy steps when the repo "
            f"has none): take its deploy claim (`mc claim {card or '<card>'} deploy:<target>`; <target> is the name "
            f"the README gives, else the service unit or site the deploy changes) and only the locks that README "
            f"(or those steps) name, deploy the exact merged commit SHA (not whatever HEAD is at deploy time; build it in "
            f"your worktree with `git -C <worktree> fetch origin && git -C <worktree> checkout --detach <merged sha>`, never "
            f"check out a SHA in the main checkout), and never run a deploy "
            f"or restart step inside flock {lock}, even when older task text says so (that lock serializes merges "
            f"and can be held for 30 min)")

def pr_merge_step(wt, target, lock, card=None, script=False, *, deps):
    """Step 5 of the PR merge-back text: the repo's own merge script when it has one, else `gh pr merge --merge`."""
    tail = "unless the task says the owner merges; " + _call(deps, "deploy_rule", deploy_rule, lock, card) + "; "
    if script:
        return (f"5) merge ONLY with the repo's own merge script, never a plain `gh pr merge` (the repo's AGENTS.md "
                f"rule): once the PR's required checks passed on the reviewed head and the flow's review passed, run "
                f"`cd {wt} && {MERGE_SCRIPT} <PR> --card {card or '<card>'} --head <reviewed-sha> [--wait <minutes>]` "
                f"with the full 40-character reviewed SHA (`git rev-parse HEAD`; a short SHA exits 2) "
                f"(it claims the base {target} so parallel merges do not race, updates the PR when it is behind, waits "
                f"for the required checks and merges with a merge commit; exit 4 means another card holds the base: "
                f"rerun with --wait or talk to that card; exit 5 means the PR may already be merged: check it by hand "
                f"and do not rerun; other nonzero exits: read its message; never fall back to `gh pr merge`), " + tail)
    return ("5) merge the PR with a merge commit (`gh pr merge <PR> --merge`; squash or rebase merges hide the "
            "branch from --cleanup, so use them only when the repo allows nothing else and then remove the "
            "worktree by hand once merged) only after its checks and the flow's review passed, " + tail)

def merge_steps(repo, wt, branch, base, mode=None, card=None, push=None, *, deps):
    push = push or branch  # the branch on origin (and of the PR) when the local one has another name
    spec, fill = (branch, "--fill") if push == branch else (f"{branch}:{push}", '--title "<title>" --body-file <file>')  # --fill reads the local {push}
    lock = f"/tmp/{os.path.basename(repo)}-integrate.lock"
    # Card integrate-lock-serializes-prepush (2026-11-20): a PR push runs the repo's pre-push gate
    # (15+ minutes at rig load 40), so it takes its own lock; merges no longer wait behind it. Deploys never take the
    # integrate lock (card fm-spawn-deploy-not-integrate-lock).
    gate = f"/tmp/{os.path.basename(repo)}-prepush.lock"
    target = _call(deps, "merge_target", merge_target, base)
    mode, why = mode or _call(deps, "merge_mode", merge_mode, repo, base)
    head = (f"WORKTREE: the main checkout {repo} may belong to another session, so you work in the git worktree {wt} "
            f"on branch {branch} (made from {base}). Edit files only in {wt}. ")
    if mode == "pr":
        return (head + f"PR-ONLY REPO ({why}): changes reach {target} only through a GitHub PR. Never merge into, "
                f"fast-forward or `fetch .` into the main checkout's local branch {target}, and never run git commands "
                f"that change {repo}'s checked-out branch. Merge back when the work is done and tested: "
                f"1) commit everything on {branch}; "
                f"2) git -C {wt} fetch origin, then bring {branch} up to date with origin/{target} (NOT the local "
                f"{target}): before the first push run git -C {wt} rebase origin/{target}; once {push} is on origin, "
                f"run git -C {wt} merge origin/{target} instead (no rebase of pushed commits); fix conflicts and run "
                f"the tests again; "
                f"3) push: flock {gate} git -C {wt} push -u origin {spec} (the pre-push gate runs inside this "
                f"lock, one gate of this repo at a time; {lock} is for merges and is not held here; "
                f"if the push is rejected, fetch, merge origin/{push} and retry with the same lock; never "
                f"force-push, never rewrite other commits); "
                f"4) PR against {target}: if `gh pr view {push}` shows no open PR, open one as a draft "
                f"(`gh pr create --draft {fill} --base {target} --head {push}`), otherwise keep using that PR; "
                + _call(deps, "card_line_text", card_line_text, card) + "run "
                f"`gh pr ready <PR>` only when the work is finished (the full CI lane runs then; PRs: owner "
                f"2026-11-01, card fm-job-cap-ci-wait); " + PR_CI_TEXT + " "
                + _call(deps, "pr_merge_step", pr_merge_step, wt, target, lock, card, _call(deps, "has_merge_script", has_merge_script, repo, wt, base)) +
                f"6) leave the worktree in place: `mc-spawn --cleanup` removes it after the PR is merged and the "
                f"worktree is clean and idle.")
    return (head + "Merge back when the work is done and tested: "
            f"1) commit everything on {branch}; "
            f"2) git -C {wt} rebase {target} (fix conflicts, run the tests again); "
            f"3) merge into the local branch {target} (NOT whatever branch {repo} has checked out): "
            f"if `git -C {repo} branch --show-current` prints {target}, run flock {lock} git -C {repo} merge --ff-only {branch}; "
            f"otherwise run flock {lock} git -C {repo} fetch . {branch}:{target} (fast-forward-only ref update; "
            f"if either fails, rebase again and retry); "
            f"4) if the repo must deploy or its service must restart: omp-discord-bot: first push the merged "
            f"{target} with flock {lock} git -C {repo} push origin {target} (if it is rejected, origin moved: "
            f"run git -C {wt} fetch origin, git -C {wt} reset --hard {target}, git -C {wt} merge origin/{target}, run the "
            f"tests again, repeat step 3 and push again; never rebase {target}, never force-push), because the restart runs only on a "
            f"commit with a green GitLab pipeline and an unpushed commit has none (cards restart-fix-8081e5b, "
            f"restart-fix-0db5f51); then, only after a push of {target} succeeded and the flock returned, queue "
            f"~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh with the pushed commit SHA: "
            f"systemd-run --user --collect -E OMP_RESTART_CARD={card or '<card>'} -E HERDR_PANE_ID=$HERDR_PANE_ID "
            f"~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh $(git -C {wt} rev-parse HEAD), "
            f"so its notices reach your channel (the restart takes the locks it needs itself); other repos: "
            + _call(deps, "deploy_rule", deploy_rule, lock, card) + ". "
            f"In every step and every repo: never force-push, never rewrite other commits, and do not push to a remote "
            f"unless the task says so or step 4 needs it. "
            f"5) leave the worktree in place: `mc-spawn --cleanup` removes it after it is merged, clean and idle. "
            f"PRs (owner 2026-11-01, card fm-job-cap-ci-wait): open a PR as a draft (`gh pr create --draft`); " + _call(deps, "card_line_text", card_line_text, card) + "run "
            f"`gh pr ready <PR>` only when the work is finished (the full CI lane runs then); " + PR_CI_TEXT)

def card_line_text(card, *, deps):
    """PR body line that ties the PR to its card (card safo-pr-card-sweep): mc-orphanheal counts a PR whose body
    has 'Card: <id>' for a non-done card as owned, and sets that card's PR link so mc-prwatch watches it."""
    if not card:
        return ""
    return (f"the PR/MR body must have its own line `Card: {card}` (mc-orphanheal reads it, card safo-pr-card-sweep); "
            f"if the PR lacks it, append it and keep the rest of the body (the pr-visual image too): "
            f"`gh pr view <PR> --json body -q .body > /tmp/body-{card}.md; printf '\\nCard: {card}\\n' >> /tmp/body-{card}.md; "
            f"gh pr edit <PR> --body-file /tmp/body-{card}.md`; ")

def default_base(repo, *, deps):
    """origin/<default branch> after a fetch; never the main checkout's current HEAD (bug 2026-10-19).

    The cached refs/remotes/origin/HEAD is refreshed from the remote first: a clone keeps the default
    branch it saw at clone time, and a stale origin/main put 5 vertex-research worktrees on unrelated
    history (card vertex-ws-branches-unrelated-history, 2026-10-31). Offline, the cached ref is used.
    A hand-set origin/HEAD is overwritten; pass --base <ref> to choose another base."""
    if deps.git(repo, "remote", "get-url", "origin", check=False).returncode == 0:
        # Only after a good fetch: offline, one slow failure is enough (review 2026-10-31).
        if deps.git(repo, "fetch", "--quiet", "origin", check=False).returncode == 0:
            deps.git(repo, "remote", "set-head", "origin", "--auto", check=False)
        r = deps.git(repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD", check=False)
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
        for b in ("main", "master"):
            if deps.git(repo, "rev-parse", "--verify", "--quiet", f"refs/remotes/origin/{b}", check=False).returncode == 0:
                return f"origin/{b}"
    for b in ("main", "master"):
        if deps.git(repo, "rev-parse", "--verify", "--quiet", f"refs/heads/{b}", check=False).returncode == 0:
            return b
    raise RuntimeError(f"cannot find the default branch of {repo}; pass --base <ref>")

def earlier_mac_branch(repo, args, *, deps):
    """(branch, on origin?) of the card's unfinished last run on omarchy-mac (card mac-lane-first), else (None, False).
    Its folder on the Mac is gone, so every lane goes on from this branch. A merged branch has no unfinished work."""
    import mc_mac
    if not args.card or getattr(args, "no_worktree", False) or getattr(args, "fresh_attempt", None) \
            or (deps._receipt(args.card) or {}).get("result") == "done":
        return None, False
    import mc_boat
    rows = deps.spawned_rows()
    b = mc_mac.earlier_branch(rows, args.card, os.path.join(deps.STATE, "mac-jobs.jsonl"))
    last = next((r for r in reversed(rows) if r.get("card") == args.card), {})
    was, now = mc_boat.worker_arg(last.get("mac_worker"), "--base"), (getattr(args, "base", None) or "").removeprefix("origin/")
    if was and now and was != now:  # another base was asked for: that is other work
        return None, False
    if not b or not _call(deps, "_ref_ok", _ref_ok, repo, f"refs/heads/{b}"):
        return None, False
    inside = lambda ref: deps.git(repo, "merge-base", "--is-ancestor", f"refs/heads/{b}", ref, check=False).returncode == 0  # noqa: E731
    if inside("refs/remotes/origin/HEAD"):
        return None, False
    # Boat finds the branch by the name in spawned.jsonl, so a backup branch (after a rejected push) stays on the rig.
    return b, b == mc_mac.earlier_branch(rows, args.card, os.devnull) and inside(f"refs/remotes/origin/{b}")

def earlier_rig_branches(repo, card, *, deps):
    """Unmerged branches of the card in the rig's repo or on origin: its registered worktrees and ws/<card>."""
    names = [w.get("branch") for w in deps.reg_read() if w.get("card") == card] + \
        [f"ws/{card}", f"ws/{_call(deps, 'slugify', slugify, card)}"]
    out = []
    for b in dict.fromkeys(n for n in names if n):
        ref = next((r for r in (f"refs/heads/{b}", f"refs/remotes/origin/{b}") if _call(deps, "_ref_ok", _ref_ok, repo, r)), None)
        if ref and deps.git(repo, "merge-base", "--is-ancestor", ref, "refs/remotes/origin/HEAD", check=False).returncode != 0:
            out.append(b)
    return out

def unmerged_branches(repo, names, *, deps):
    """The branches of `names` that exist here or on origin and are not in the default branch (on origin or here), the
    newest first."""
    merged = lambda r: any(deps.git(repo, "merge-base", "--is-ancestor", r, d, check=False).returncode == 0  # noqa: E731
                           for d in ("refs/remotes/origin/HEAD", "refs/heads/main", "refs/heads/master"))
    found = {}
    for b in dict.fromkeys(names):
        if not _call(deps, "_ref_ok", _ref_ok, repo, f"refs/heads/{b}"):  # a Boat branch: only on origin
            deps.git(repo, "fetch", "--quiet", "--no-tags", "origin", f"+refs/heads/{b}:refs/remotes/origin/{b}", check=False)
        refs = [r for r in (f"refs/heads/{b}", f"refs/remotes/origin/{b}") if _call(deps, "_ref_ok", _ref_ok, repo, r)]
        if refs and not all(map(merged, refs)):
            found[b] = max(int(deps.git(repo, "log", "-1", "--format=%ct", r, check=False).stdout.strip() or 0) for r in refs)
    return sorted(found, key=found.get, reverse=True)

def saved_base(repo, base, *, deps):
    """origin/<base>, the local <base> when origin does not have it, or None."""
    return next((r for r in (f"origin/{base}", base) if base and _call(deps, "_ref_ok", _ref_ok, repo, r)), None)

def add_worktree(p, *, deps):
    """The job's worktree: a new branch from the base, or the branch of the card's last Mac run (newest copy)."""
    b = p.get("start")
    if not b:
        return deps.git(p["from"], "worktree", "add", "-b", p["branch"], p["worktree"], p["base"])
    there = f"refs/remotes/origin/{b}"
    deps.git(p["from"], "fetch", "--quiet", "origin", f"+refs/heads/{b}:{there}", check=False)
    if deps.git(p["from"], "merge-base", "--is-ancestor", f"refs/heads/{b}", there, check=False).returncode == 0:
        deps.git(p["from"], "branch", "-f", b, there, check=False)
    trees = deps.git(p["from"], "worktree", "list", "--porcelain", check=False).stdout.splitlines()
    if f"branch refs/heads/{b}" in trees:  # an older folder has it checked out: a new branch from its newest copy
        newest = there if deps.git(p["from"], "merge-base", "--is-ancestor", f"refs/heads/{b}", there, check=False).returncode == 0 else b
        p["branch"] = f"ws/{_call(deps, 'free_slug', free_slug, p['from'], mc_branch_name(b).removeprefix('ws/'))}"
        return deps.git(p["from"], "worktree", "add", "--no-track", "-b", p["branch"], p["worktree"], newest)
    return deps.git(p["from"], "worktree", "add", p["worktree"], b)

def mc_branch_name(branch):
    """The name on origin of a branch: the rig keeps Mac work as mac/<branch> when a worktree has <branch> checked out."""
    return re.sub(r"^mac(?:-\d+)?/", "", branch or "")

def origin_branch(branch, *, deps):
    """The branch on origin (and of an open PR) that gets the commits of this local branch, or None without a branch."""
    if not branch:
        return None
    return next((w["push"] for w in deps.reg_read() if w.get("branch") == branch and w.get("push")), mc_branch_name(branch))

def mac_work_note(cwd, *, deps):
    """For a rig job in an existing folder: the commits that a Mac run of this folder's branch left on mac/<branch>, or ""."""
    b = deps.git(cwd, "symbolic-ref", "--short", "-q", "HEAD", check=False).stdout.strip()
    names = dict.fromkeys(f"mac/{n}" for n in (b, _call(deps, "origin_branch", origin_branch, b)) if n)
    m = next((n for n in names if _call(deps, "_ref_ok", _ref_ok, cwd, f"refs/heads/{n}")
              and deps.git(cwd, "merge-base", "--is-ancestor", f"refs/heads/{n}", "HEAD", check=False).returncode), None)
    if not m:
        return ""
    return (f" A run of this job on omarchy-mac left commits on the local branch {m}: read them and take them in first"
            f" (`git merge {m}`; commit or stash the unfinished files here before that, some of them are in these commits).")

def mac_branch_plan(repo, args, p, *, deps):
    """(work branch, base branch, branch to go on from or None) of a job on omarchy-mac. The rig keeps the work of a
    branch that a worktree has checked out as mac/<branch> (mc-mac-worker); on origin it is always <branch>."""
    import mc_mac
    if deps.git(repo, "rev-parse", "--git-dir", check=False).returncode:  # a folder without a repo: an empty start
        return f"ws/{_call(deps, 'slugify', slugify, args.slug or args.card or args.label)}", "main", None
    try:
        base = p.get("base") or getattr(args, "base", None) or _call(deps, "default_base", default_base, repo)
    except RuntimeError:  # a repo with neither main nor master
        base = mc_mac.folder_branch(repo) or "main"
    base = base.removeprefix("origin/")
    prev = getattr(args, "mac_prev", None)
    if not prev and not p.get("worktree") and mc_mac._is_linked_worktree(repo):  # else: a new job, not this folder's
        prev = mc_mac.folder_branch(repo)
        newer = f"mac/{prev}"  # an earlier Mac run from this folder: it holds the folder's files too
        if _call(deps, "_ref_ok", _ref_ok, repo, f"refs/heads/{newer}") and deps.git(
                repo, "merge-base", "--is-ancestor", f"refs/heads/{newer}", f"refs/heads/{prev}", check=False).returncode:
            prev = newer
    prev = prev or next(iter(getattr(args, "mac_others", None) or []), None)
    if prev:
        return _call(deps, "origin_branch", origin_branch, prev), base, prev
    slug = _call(deps, "slugify", slugify, args.slug or args.card or args.label)
    return f"ws/{_call(deps, 'free_slug', free_slug, repo, slug)}", base, None

DEFAULT_ALIASES = ("origin/main", "origin/master", "origin/HEAD", "main", "master", "HEAD")

def _ref_ok(repo, ref, *, deps):
    return deps.git(repo, "rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}", check=False).returncode == 0

def checked_base(repo, base, *, deps):
    """(base, note) for an existing base ref (card fm-stuck-states-forensic (e)). A missing ref is fetched once; a
    missing default-branch alias (origin/main, main, ...) becomes default_base(); any other missing ref raises with a
    hint that names the default branch."""
    if _call(deps, "_ref_ok", _ref_ok, repo, base):
        return base, ""
    if base.startswith("origin/"):
        deps.git(repo, "fetch", "--quiet", "origin", check=False)
        if _call(deps, "_ref_ok", _ref_ok, repo, base):
            return base, ""
    try:
        default = _call(deps, "default_base", default_base, repo)
    except RuntimeError:
        default = None
    if base in DEFAULT_ALIASES and default and _call(deps, "_ref_ok", _ref_ok, repo, default):
        return default, f"; --base {base} does not exist here, so the default branch {default} is used"
    raise RuntimeError(f"--base {base} does not exist in {repo}" + (f"; its default branch is {default}" if default else ""))

class ArchivedOrigin(Exception):
    """The repo's origin is archived on GitHub, or only a GitLab copy of a GitHub repo (mc_boat.GITLAB_COPIES), and no
    mc.liveCheckout names the live checkout (or it is bad)."""

def remote_slug(repo, remote="origin", *, deps):
    return _call(deps, "github_slug", github_slug, deps.git(repo, "remote", "get-url", remote, check=False).stdout.strip())

def gh_archived(slug, *, deps):
    """True/False from the GitHub API (`repos/<slug>` .archived); when gh fails, the last good answer in
    ARCHIVED_CACHE; else None (unknown)."""
    ans = _call(deps, "_gh_answer", _gh_answer, f"repos/{slug}", ".archived")
    cache = deps._json(deps.ARCHIVED_CACHE, {})
    cache = cache if isinstance(cache, dict) else {}
    if ans in ("true", "false"):
        if cache.get(slug) is not (ans == "true"):
            _call(deps, "_cache_put", _cache_put, deps.ARCHIVED_CACHE, slug, ans == "true")
        return ans == "true"
    return cache.get(slug) if isinstance(cache.get(slug), bool) else None

def _gitlab_copy_source(repo, *, deps):
    """The GitHub owner/repo when origin of `repo` is only a GitLab copy of it (mc_boat.GITLAB_COPIES), else None."""
    import mc_boat
    return mc_boat.gitlab_copy_source(deps.git(repo, "remote", "get-url", "origin", check=False).stdout)

def live_checkout(repo, *, deps):
    """None, or (live main checkout, why) for a main checkout `repo`. Raises ArchivedOrigin.

    1. `git config mc.liveCheckout <path>` in repo: that path, when it is the main checkout of a git repo (else refuse).
    2. Else, origin archived on GitHub: refuse. The text names repo's other GitHub remotes and the fix command.
       Origin only a GitLab copy of a GitHub repo: refuse too (card boat-exampleorg-stale-gitlab).
    3. Else (live, not on GitHub, or GitHub state unknown: warning only): None, the old behavior."""
    if repo in deps._live_checkouts:
        return deps._live_checkouts[repo]
    cfg = deps.git(repo, "config", "--get", "mc.liveCheckout", check=False).stdout.strip()
    res = None
    if cfg:
        path = deps.real(os.path.join(repo, os.path.expanduser(cfg)))  # a relative value is relative to repo
        info = _call(deps, "repo_info", repo_info, path) if os.path.isdir(path) else None
        bad = "is not the main checkout of a git repo" if not info or info[0] != path or info[1] != path else None
        tslug = None if bad else _call(deps, "remote_slug", remote_slug, path)
        if tslug and _call(deps, "gh_archived", gh_archived, tslug):  # a stale or chained setting must not send jobs to another dead repo
            bad = f"has an archived GitHub origin too ({tslug})"
        if not bad and (source := _gitlab_copy_source(path, deps=deps)):
            bad = f"is only a GitLab copy of GitHub {source}"
        if bad:
            raise ArchivedOrigin(f"mc-spawn: refused: git config mc.liveCheckout of {repo} is {cfg}, which {bad}. "
                                 f"Nothing was created. Fix or unset it (git -C {repo} config --unset mc.liveCheckout).")
        res = (path, f"{repo} has git config mc.liveCheckout={path}; the job uses that checkout")
    else:
        source = _gitlab_copy_source(repo, deps=deps)
        if source:
            raise ArchivedOrigin(
                f"mc-spawn: refused: origin of {repo} is only a GitLab copy of GitHub {source}, where the work merges. "
                f"Nothing was created. Start the job with --cwd <a checkout whose origin is GitHub {source}>, or once: "
                f"git -C {repo} config mc.liveCheckout <that checkout>.")
        slug = _call(deps, "remote_slug", remote_slug, repo)
        archived = _call(deps, "gh_archived", gh_archived, slug) if slug else False
        if archived is None:
            warn = f"archived check: GitHub state of {slug} unknown (gh api failed, no cached answer); using {repo}"
            print("mc-spawn: warning: " + warn, file=sys.stderr)
            if not deps.DRY:
                deps.log(warn)
        elif archived:
            others = [f"{n} ({s})" for n in deps.git(repo, "remote", check=False).stdout.split()
                      if n != "origin" and (s := _call(deps, "remote_slug", remote_slug, repo, n)) and s.lower() != slug.lower()]
            raise ArchivedOrigin(
                f"mc-spawn: refused: origin of {repo} is the archived GitHub repo {slug}, so a job there starts on dead "
                f"history and its merge-back never reaches the live repo. Other GitHub remotes: "
                f"{', '.join(others) or 'none'}. Nothing was created. Start the job with --cwd <main checkout of the "
                f"live repo>, or once: git -C {repo} config mc.liveCheckout <main checkout of the live repo>.")
    deps._live_checkouts[repo] = res
    return res

def resolve_cwd(args, *, deps):
    """(cwd, main checkout, top of cwd's tree, why or None) after the mc.liveCheckout / archived-origin check, or None
    when --cwd is not in a git repo. Raises ArchivedOrigin. A new job from a main checkout moves to its live checkout
    (same subfolder when it exists there). With --no-worktree or a --cwd inside an existing worktree the folder is
    the job's own (a CI-wait resume, a hand-picked worktree): it stays, with a warning when the origin is archived."""
    cwd = deps.real(args.cwd)
    info = _call(deps, "repo_info", repo_info, cwd)
    if not info:
        return None
    repo, top = info
    if args.no_worktree or top != repo:
        try:
            moved = _call(deps, "live_checkout", live_checkout, repo)
            warn = moved and f"{moved[1]}, but the job stays in {cwd}"
        except ArchivedOrigin as e:
            warn = str(e).split(". Nothing was created")[0].removeprefix("mc-spawn: refused: ") + f"; the job stays in {cwd}"
        if warn:
            print("mc-spawn: warning: " + warn, file=sys.stderr)
        return cwd, repo, top, None
    moved = _call(deps, "live_checkout", live_checkout, repo)
    if not moved:
        return cwd, repo, top, None
    sub = os.path.normpath(os.path.join(moved[0], os.path.relpath(cwd, top)))
    return (sub if os.path.isdir(sub) else moved[0]), moved[0], moved[0], moved[1]

def plan(args, all_panes, resolved=..., *, deps):
    """Pure decision (testable): where the tab starts and whether a worktree is needed.

    `resolved` = a resolve_cwd(args) answer the caller already has; else plan() asks it (may raise ArchivedOrigin).
    After a move to the live checkout, a --base origin/<b> keeps <b> when the live origin has it, else it becomes the
    live checkout's default_base (an origin/... base named the archived repo's branch); any other --base stays."""
    rc = _call(deps, "resolve_cwd", resolve_cwd, args) if resolved is ... else resolved
    if not rc:
        return {"cwd": deps.real(args.cwd), "worktree": None, "reason": "not a git repo"}
    cwd, repo, top, moved = rc
    note = f"; {moved}" if moved else ""
    if moved and not deps.DRY:
        deps.log(moved)
    if args.no_worktree:
        return {"cwd": cwd, "repo": repo, "worktree": None, "reason": "--no-worktree"}
    trees = [w["path"] for w in _call(deps, "worktrees", worktrees, repo)]
    busy = deps.panes_in(top, all_panes, trees)
    # --base REF asks for a fresh branch from REF, which only a worktree gives. So --base always makes a worktree, even
    # when no live pane works in the repo now (card fm-spawn-main-checkout-fallback, 2026-11-04: the tab guard closed the
    # only finished pane in the repo, and the job then started in a main checkout that another session owned).
    prev = getattr(args, "mac_prev", None)  # card mac-lane-first: a new worktree that starts from the job's Mac branch
    if not busy and not args.base and not prev and not getattr(args, "fresh_attempt", None):
        return {"cwd": cwd, "repo": repo, "worktree": None, "reason": f"no live pane works in {top}{note}", "moved": moved}
    raw_slug = args.slug or (f"{args.label}-fresh" if getattr(args, "fresh_attempt", None) else args.label)
    slug = _call(deps, "free_slug", free_slug, repo, _call(deps, "slugify", slugify, raw_slug))
    wt = f"{repo}-wt-{slug}"
    rel = os.path.relpath(cwd, top)
    base = args.base
    if moved and (not base or base.startswith("origin/")):
        live_default = _call(deps, "default_base", default_base, repo)  # fetches the live origin first
        if not (base and deps.git(repo, "rev-parse", "--verify", "--quiet", f"refs/remotes/{base}", check=False).returncode == 0):
            base = live_default
    base = base or _call(deps, "default_base", default_base, repo)
    # Card fm-stuck-states-forensic (e), 2026-11-19: an explicit `--base origin/main` on a repo whose default branch is
    # another name (vertex-research-public: origin/vertex/rebuild-darkfactory-20260921) failed later in `git worktree
    # add` with "fatal: invalid reference". A missing default-branch alias now resolves to origin/HEAD; any other
    # missing ref stops here with a hint that names the default branch.
    base, base_note = _call(deps, "checked_base", checked_base, repo, base)
    note = note + base_note
    ids = ", ".join(p.get("pane_id", "?") for p in busy[:6])
    why = (f"--fresh-attempt {args.fresh_attempt} (clean branch from {base})"
           if getattr(args, "fresh_attempt", None)
           else (f"{len(busy)} live pane(s) in {top}: {ids}" if busy else f"goes on from {prev}" if prev else f"--base {args.base} given (no live pane works in {top})"))
    push = _call(deps, "origin_branch", origin_branch, prev)
    return {"cwd": os.path.normpath(os.path.join(wt, rel)), "repo": repo, "from": top, "worktree": wt,
            "branch": prev or f"ws/{slug}", "base": base, "start": prev, "push": push,
            "note": f" This job goes on from {prev}, the branch of its last run on omarchy-mac: read `git log` first and push with "
                    f"`git push origin HEAD:{push}`, so an open PR gets the commits. A `wip:` commit holds unfinished files: finish or undo them."
            if prev else "", "reason": why + note, "moved": moved}

def _read_link_file(p, *, deps):
    try:
        if os.path.islink(p) or not os.path.isfile(p):
            return None
        with open(p, encoding="utf-8", errors="replace") as f:
            text = f.read(4096).strip()
    except OSError:
        return None
    return None if not text or "\n" in text else text

def trusted_worktree_git(repo, path, *, deps):
    """(git_dir, common_dir) of the linked worktree `path`, or None when its git links point anywhere else.

    A sandboxed job can rewrite its worktree's `.git` file and everything in `<common>/worktrees/<id>/` (card
    bwrap-harden-review-4): plain `git -C <worktree> status` on the host would then read a job-written config
    (core.fsmonitor, filter drivers) and run its commands outside the sandbox. Trusted only: the repo's own common
    dir (its config is read-only in the sandbox), a gitdir directly under its `worktrees/` whose `gitdir` back-pointer
    and `commondir` match, and no non-empty `config.worktree` there (a job can make one with worktreeConfig on)."""
    r = deps.git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir", check=False)
    common = os.path.realpath(r.stdout.strip()) if r.returncode == 0 and r.stdout.strip() else ""
    gitfile = os.path.join(path, ".git")
    line = _call(deps, "_read_link_file", _read_link_file, gitfile)
    if not common or not line or not line.startswith("gitdir:"):
        return None
    gd = line[len("gitdir:"):].strip()
    gd = os.path.normpath(gd if os.path.isabs(gd) else os.path.join(path, gd))
    worktrees = os.path.join(common, "worktrees")
    if (os.path.islink(worktrees) or os.path.realpath(os.path.dirname(gd)) != worktrees or os.path.islink(gd)
            or not os.path.isdir(gd)):
        return None
    gd = os.path.join(worktrees, os.path.basename(gd))
    back = _call(deps, "_read_link_file", _read_link_file, os.path.join(gd, "gitdir"))
    cdir = _call(deps, "_read_link_file", _read_link_file, os.path.join(gd, "commondir"))
    if not back or os.path.realpath(back if os.path.isabs(back) else os.path.join(gd, back)) != os.path.realpath(gitfile):
        return None
    if not cdir or os.path.realpath(cdir if os.path.isabs(cdir) else os.path.join(gd, cdir)) != common:
        return None
    wcfg = os.path.join(gd, "config.worktree")
    if os.path.lexists(wcfg) and (os.path.islink(wcfg) or not os.path.isfile(wcfg) or os.path.getsize(wcfg) > 0):
        return None
    return gd, common

class UntrustedWorktree(Exception):
    """The host must not run git in this worktree (its links are not trusted, or it holds submodules)."""

PRIVATE_GITDIR_MAX = {"HEAD": 4096, "index": 512 << 20}  # size caps for the copied per-worktree files

def _copy_private(src, dst, cap, *, deps):
    """Copy one job-writable file into the host-private dir: no symlinks (O_NOFOLLOW), regular file, at most `cap`."""
    import stat as _stat
    fd = os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_CLOEXEC", 0))  # FIFO: no hang
    try:
        st = os.fstat(fd)
        if not _stat.S_ISREG(st.st_mode) or st.st_size > cap:
            raise UntrustedWorktree(f"{os.path.basename(src)} is not a regular file under {cap} bytes")
        with os.fdopen(os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), "wb") as out:
            left = cap + 1
            while left > 0:
                chunk = os.read(fd, min(1 << 20, left))
                if not chunk:
                    break
                out.write(chunk)
                left -= len(chunk)
            if left <= 0:
                raise UntrustedWorktree(f"{os.path.basename(src)} grew over {cap} bytes while copied")
        os.utime(dst, ns=(st.st_atime_ns, st.st_mtime_ns))  # keep git's racy-clean check (index mtime) intact
    finally:
        os.close(fd)

@contextlib.contextmanager
def private_gitdir(repo, path, *, deps):
    """The environment for host git commands in a job worktree, with a host-private GIT_DIR: a fresh 0700 temp dir holding
    copies of the worktree's HEAD and index (O_NOFOLLOW, size cap) and a `commondir` file naming the trusted common
    dir. Git then reads no job-writable per-worktree file during the check: not the `.git` file, not `commondir`, and
    not `worktrees/<id>/config.worktree` (with extensions.worktreeConfig git reads `<GIT_DIR>/config.worktree`, which
    does not exist in the private dir), so a job that rewrites them between any check and git's read changes nothing
    (card fm-spawn-cleanup-worktreeconfig-private-gitdir). core.fsmonitor is off and submodules are not recursed. A
    split index fails closed (its shared index is not copied). Raises UntrustedWorktree when the links are not trusted
    or the tree has submodules (a submodule's own `.git` and config are job-writable and would run its filter drivers
    on the host; `worktree remove --force` would delete its commits)."""
    dirs = _call(deps, "trusted_worktree_git", trusted_worktree_git, repo, path)
    if not dirs:
        raise UntrustedWorktree("worktree git links not trusted (.git file, gitdir, commondir or config.worktree)")
    if os.path.lexists(os.path.join(dirs[0], "modules")):
        raise UntrustedWorktree("worktree has submodules (modules dir); remove it by hand")
    fmt = deps.git(repo, "rev-parse", "--show-ref-format", check=False)
    if fmt.returncode != 0 or fmt.stdout.strip() != "files":  # reftable keeps HEAD outside the copied files
        raise UntrustedWorktree(f"ref format {fmt.stdout.strip() or 'unknown'} (not files); remove it by hand")
    with tempfile.TemporaryDirectory(prefix="mc-spawn-gitdir-") as priv:
        os.chmod(priv, 0o700)
        for name, cap in PRIVATE_GITDIR_MAX.items():
            try:
                _call(deps, "_copy_private", _copy_private, os.path.join(dirs[0], name), os.path.join(priv, name), cap)
            except FileNotFoundError:
                if name == "HEAD":
                    raise UntrustedWorktree("worktree HEAD missing")
            except OSError as e:
                raise UntrustedWorktree(f"cannot copy worktree {name}: {e}")
        with open(os.path.join(priv, "commondir"), "w") as f:
            f.write(dirs[1] + "\n")
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_DIR=priv, GIT_WORK_TREE=path)
        ls = subprocess.run(["git", "-c", "core.fsmonitor=false", "-C", path, "ls-files", "-s"],
                            capture_output=True, text=True, timeout=60, env=env)
        if ls.returncode != 0:
            raise RuntimeError(f"git ls-files failed: {(ls.stderr or ls.stdout).strip()[:300]}")
        if any(l.startswith("160000 ") for l in ls.stdout.splitlines()):
            raise UntrustedWorktree("worktree has submodules (gitlink in the index); remove it by hand")
        yield env

def worktree_status(repo, path, *extra, deps):
    """`git status --porcelain` of a job worktree, run with a private_gitdir."""
    with private_gitdir(repo, path, deps=deps) as env:
        r = subprocess.run(["git", "-c", "core.fsmonitor=false", "-C", path, "status", "--porcelain",
                            "--ignore-submodules=all", *extra], capture_output=True, text=True, timeout=60, env=env)
        if r.returncode != 0:
            raise RuntimeError(f"git status failed: {(r.stderr or r.stdout).strip()[:300]}")
        return r.stdout

def check_tree(w, all_panes, *, deps):
    """Return (removable, reason). Pure apart from git/pane reads."""
    path, branch, repo = w["path"], w.get("branch"), w["repo"]
    if not os.path.isdir(path):
        return False, "gone (path missing; run git worktree prune)"
    try:
        status = _call(deps, "worktree_status", worktree_status, repo, path)
    except UntrustedWorktree as e:
        return False, f"KEEP: {e}"
    dirty = "\n".join(l for l in status.splitlines()
                      if not (l.startswith("?? ") and os.path.basename(l[3:].rstrip("/")) in deps.DEP_NAMES
                              and os.path.islink(os.path.join(path, l[3:].rstrip("/")))))
    if dirty:
        return False, f"KEEP: {len(dirty.splitlines())} uncommitted/untracked file(s)"
    base = _call(deps, "merge_target", merge_target, w.get("base") or _call(deps, "default_base", default_base, repo))
    if not branch:
        return False, "KEEP: detached HEAD (no branch to check)"
    merged_into = next((ref for ref in dict.fromkeys([base, w.get("base") or ""])  # PR repos merge on origin
                        if ref and deps.git(repo, "merge-base", "--is-ancestor", f"refs/heads/{branch}", ref,
                                       check=False).returncode == 0), None)
    if not merged_into:
        ahead = deps.git(repo, "rev-list", "--count", f"{base}..refs/heads/{branch}", check=False).stdout.strip() or "?"
        return False, f"KEEP: not merged into {base} ({ahead} commit(s) ahead)"
    base = merged_into
    busy = deps.panes_in(path, all_panes)
    if busy:
        return False, f"KEEP: live pane(s) {', '.join(x.get('pane_id', '?') for x in busy[:4])} work in it"
    return True, f"merged into {base}, clean, idle"

# Git-ignored names an unattended cleanup may delete: rebuildable output and job notes. Any other ignored file (models,
# media, .env, databases such as .wrangler D1 state) keeps the tree: `git status` alone calls such a tree clean.
REBUILDABLE = frozenset((
    "node_modules", ".venv", "__pycache__", ".next", ".turbo", ".vite", ".vinext", ".vitest-cache", ".husky", ".ruff_cache", ".pytest_cache", ".mypy_cache", ".test-tmp",
    ".omp-status.md", "next-env.d.ts", "uniwind-types.d.ts"))
REBUILDABLE_SUFFIX = (".tsbuildinfo", ".pyc", ".egg-info")

REBUILDABLE_WHOLE = frozenset(("dist", "build", "coverage"))  # only when all of the folder is ignored, not build/prod.env

# Parts of a .wrangler folder that Cloudflare's local tools make again: the Cache API store, build files, deploy pointer.
# Local databases (state/v3/d1, kv, r2, do) are not in the list. An empty cache store alone kept 11 merged trees on
# 2026-12-28 (card rig-disk-headroom-1228b).
WRANGLER_CACHE = ("state/v3/cache/", "tmp/", "deploy/")

def _fail(e):
    raise e

def _wrangler_cache_only(folder):
    """True when every file of a .wrangler folder is in WRANGLER_CACHE. An unreadable folder raises, which keeps the tree."""
    if os.path.islink(folder):
        return False
    for cur, dirs, files in os.walk(folder, onerror=_fail):
        links = [d for d in dirs if os.path.islink(os.path.join(cur, d))]
        for name in files + links:
            if not os.path.relpath(os.path.join(cur, name), folder).startswith(WRANGLER_CACHE):
                return False
    return True

def _rebuildable(rel, tree):
    rel = rel.strip('"')
    parts = rel.rstrip("/").split("/")
    if rel.endswith("/") and parts[-1] == ".wrangler":
        return _wrangler_cache_only(os.path.join(tree, rel))
    if rel.endswith("/") and parts[-1] == ".open-next":  # build output, unless wrangler ran in it
        return all(_wrangler_cache_only(os.path.join(cur, ".wrangler"))
                   for cur, dirs, _ in os.walk(os.path.join(tree, rel), onerror=_fail) if ".wrangler" in dirs)
    return (any(p in REBUILDABLE or p.endswith(REBUILDABLE_SUFFIX) for p in parts)
            or (rel.endswith("/") and parts[-1] in REBUILDABLE_WHOLE))

def _process_in(path):
    """PID of a process whose working folder is inside path, else None. A process whose folder this user may not read
    (some system daemons) is not seen; the pane check and the minimum age still apply."""
    root = os.path.realpath(path)
    for pid in filter(str.isdigit, os.listdir("/proc")):
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
        except OSError:  # gone or not readable
            continue
        if cwd == root or cwd.startswith(root + "/"):
            return pid
    return None

def _card_states(*, deps):
    """Card id -> state from items.json and its monthly archives; items.json wins. Empty when items.json has no cards."""
    live = {c["id"]: c.get("s") for c in deps.card_list()}
    old = {}
    for p in sorted(glob.glob(os.path.join(os.path.dirname(deps.ITEMS), "items-archive-*.json"))) if live else ():
        d = deps._json(p, {})
        items = d.get("items") if isinstance(d, dict) else None
        old.update((c["id"], c.get("s")) for c in items or [] if isinstance(c, dict) and c.get("id"))
    return {**old, **live}

def unattended_keep(w, min_age, cards, *, deps):
    """Why the scheduled cleanup keeps a tree that check_tree would remove, or None. Any error keeps it (caller)."""
    path, repo = w["path"], w["repo"]
    # The `.git` file is written once, at creation. A new job's tree is merged and clean, and has no pane until its
    # installs are done.
    if (time.time() - os.lstat(os.path.join(path, ".git")).st_mtime) / 3600 < min_age:
        return f"newer than {min_age:g} h (its job may still be starting)"
    card = w.get("card")  # a queued resume or CI wait has an unfinished card
    if not card:
        return "no card says its job is done"
    if cards.get(card) != "done":
        return f"card {card} is {cards.get(card) or 'not in the tracker'}"
    cur = next((t for t in _call(deps, "worktrees", worktrees, repo) if t["path"] == deps.real(path)), None)
    if not cur or cur["branch"] != w.get("branch"):
        return "its checked-out commit is not on the job branch"
    status = _call(deps, "worktree_status", worktree_status, repo, path, "--ignored=matching")  # not `build/` for build/prod.env
    extra = [l[3:] for l in status.splitlines() if l.startswith("!! ") and not _rebuildable(l[3:], path)]
    if extra:
        return f"git-ignored files that may not be rebuildable: {', '.join(extra[:3])}"
    pid = _process_in(path)
    if pid:
        return f"process {pid} works in it"
    panes = deps.panes()  # again: earlier removals take minutes
    if not panes or deps.panes_in(path, panes):
        return "a live pane started in it, or the pane list is unreadable"
    return None

def _limit(text):
    n = float(text)
    if not 0 <= n < float("inf"):  # nan would switch the age rule off
        raise ValueError(text)
    return n

def add_cleanup_args(ap):
    ap.add_argument("--cleanup", action="store_true")
    ap.add_argument("--min-age-h", type=_limit, default=0, help="--cleanup: keep worktrees newer than this many hours")
    ap.add_argument("--budget-s", type=_limit, default=0, help="--cleanup: start no new check or removal after this many seconds")

def cleanup(args, *, deps):
    min_age = getattr(args, "min_age_h", 0) or 0
    deadline = time.monotonic() + args.budget_s if getattr(args, "budget_s", 0) else None
    reg = _call(deps, "reg_read", reg_read)
    repos = sorted({w["repo"] for w in reg if os.path.isdir(w["repo"])})
    trees = {w["path"]: w for w in reg}
    for repo in repos:  # also ws/* worktrees made by hand with the same convention
        for t in _call(deps, "worktrees", worktrees, repo)[1:]:
            if t["path"] not in trees and (t["branch"] or "").startswith("ws/"):
                trees[t["path"]] = {"repo": repo, "path": t["path"], "branch": t["branch"], "base": None}
    if not trees:
        print("mc-spawn --cleanup: no mc-spawn worktrees")
        return 0
    if not args.dry_run:  # PR repos merge on origin: check_tree needs a fresh origin/<target> (review of b36098d)
        for repo in sorted({w["repo"] for w in trees.values() if (w.get("base") or "").startswith("origin/")}):
            try:
                r = deps.git(repo, "fetch", "--quiet", "origin", check=False)
                if r.returncode != 0:
                    deps.log(f"cleanup: fetch in {repo} failed: {(r.stderr or r.stdout).strip()[:200]}")
            except Exception as e:  # offline or slow: the stale ref only delays a removal
                deps.log(f"cleanup: fetch in {repo} failed: {e}")
    all_panes = deps.panes()
    cards = _card_states(deps=deps) if min_age else {}
    if min_age and not (all_panes and cards):  # unattended: an unreadable list looks the same as "no live job"
        print("mc-spawn --cleanup: Herdr lists no panes or the tracker no cards; nothing removed", file=sys.stderr)
        return 1
    removed = []
    def forget(path):  # at once: the step may be stopped later, and a new job may reuse the path
        _call(deps, "reg_update", reg_update, lambda d: d.update(worktrees=[x for x in d["worktrees"] if x["path"] != path]))
        removed.append(path)
    def late():
        return deadline is not None and time.monotonic() > deadline
    for path, w in sorted(trees.items()):
        if late():
            print("mc-spawn --cleanup: time budget used; the next run does the rest")
            break
        try:
            ok, why = _call(deps, "check_tree", check_tree, w, all_panes)
            keep = _call(deps, "unattended_keep", unattended_keep, w, min_age, cards) if ok and min_age else None
            if keep:
                ok, why = False, f"KEEP: {keep}"
            elif ok and late():  # slow checks used the budget: a removal started now could outlive the step timeout
                ok, why = False, "KEEP: time budget used by its checks"
        except Exception as e:
            ok, why = False, f"KEEP: check failed ({e})"
        if ok and not args.dry_run:
            deps.unlink_shared(path)  # only for trees that will be removed; kept trees keep their deps
            # Git's own clean check (no --force) runs `git status` with the job-writable `.git` file and `commondir`,
            # so a job-written filter driver would run on the host (card bwrap-harden-review-4). Re-check clean with
            # the trusted git dirs right before the removal instead, then skip git's check with one --force (it still
            # refuses a locked worktree and a `.git` file that does not point back).
            try:
                again = _call(deps, "worktree_status", worktree_status, w["repo"], path)
            except Exception:
                again = None
            dirty_now = [l for l in (again or "").splitlines()
                         if not (l.startswith("?? ") and os.path.basename(l[3:].rstrip("/")) in deps.DEP_NAMES
                                 and os.path.islink(os.path.join(path, l[3:].rstrip("/"))))]
            if again is None or dirty_now:
                r = subprocess.CompletedProcess([], 1, "", "not clean or not trusted at removal time")
            else:
                # Own limit (deps.git stops at 60 s): a stopped removal leaves a half-deleted tree that is kept as dirty.
                try:
                    r = subprocess.run(["git", "-C", w["repo"], "-c", "core.fsmonitor=false", "worktree", "remove",
                                        "--force", path], capture_output=True, text=True, timeout=240)
                except subprocess.TimeoutExpired:
                    r = subprocess.CompletedProcess([], 1, "", "removal took more than 240 s; check this tree by hand")
            if r.returncode != 0:
                ok, why = False, f"KEEP: git worktree remove refused: {r.stderr.strip()[:200]}"
            else:
                b = deps.git(w["repo"], "branch", "-d", w["branch"], check=False)  # -d refuses unmerged branches
                why += "; removed" + ("" if b.returncode == 0 else f" (branch kept: {b.stderr.strip()[:120]})")
                forget(path)
                deps.log(f"cleanup removed {path} ({w['branch']})")
        elif why.startswith("gone") and not args.dry_run:
            deps.git(w["repo"], "worktree", "prune", check=False)
            forget(path)
        tag = "DRY would remove" if ok and args.dry_run else ("removed" if path in removed else "keep")
        print(f"{tag}: {path} [{w.get('branch')}] {why}")
    return 0

_PURE_EXPORTS = ('GITHUB_URL', 'PR_CI_TEXT', 'MERGE_SCRIPT', 'DEFAULT_ALIASES', 'ArchivedOrigin', 'UntrustedWorktree', 'PRIVATE_GITDIR_MAX')
_STATEFUL_EXPORTS = ('repo_info', 'worktrees', 'slugify', 'free_slug', 'reg_update', 'reg_read', 'merge_target', '_gh_answer', 'github_slug', '_cache_put', 'merge_mode', 'has_merge_script', 'deploy_rule', 'pr_merge_step', 'merge_steps', 'card_line_text', 'default_base', 'earlier_mac_branch', 'earlier_rig_branches', 'unmerged_branches', 'saved_base', 'add_worktree', 'mac_branch_plan', 'mac_work_note', 'origin_branch', '_ref_ok', 'checked_base', 'remote_slug', 'gh_archived', 'live_checkout', 'resolve_cwd', 'plan', '_read_link_file', 'trusted_worktree_git', '_copy_private', 'worktree_status', 'check_tree', 'unattended_keep', 'cleanup')
