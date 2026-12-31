#!/usr/bin/env python3
"""Tests for scripts/mc_review.py and the `mc receipt` review freshness gate (card safo-review-sha-gate).
Run: python3 scripts/test_mc_review.py"""
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mc_review as R

n = 0


def ok(cond, msg=""):
    global n
    n += 1
    if not cond:
        sys.exit(f"FAIL {n}: {msg}")


ENV = {**os.environ, "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@x", "GIT_COMMITTER_NAME": "t",
       "GIT_COMMITTER_EMAIL": "t@x", "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}


def git(repo, *a):
    r = subprocess.run(["git", "-C", repo, *a], capture_output=True, text=True, env=ENV)
    if r.returncode:
        sys.exit(f"git {a} failed: {r.stderr}")
    return r.stdout.strip()


def commit(repo, name, text, msg=None):
    with open(os.path.join(repo, name), "a") as fh:
        fh.write(text)
    git(repo, "add", name)
    git(repo, "commit", "-q", "-m", msg or f"edit {name}")
    return git(repo, "rev-parse", "HEAD")


# ---------- parser ----------
H40 = "a" * 40
ok(R.reviews("Agent review: " + H40) == [("sha", H40)], "plain line")
ok(R.reviews("- **Agent review:** `ABCDEF1`") == [("sha", "abcdef1")], "markdown bullet, code span, upper case")
ok(R.reviews("agent review: none (docs-only report job)") == [("none", "docs-only report job")], "none with reason")
ok(R.reviews("Agent review: not needed (no code diff here)")[0][0] == "none", "not needed form")
ok(R.reviews("Agent review: none (short)")[0][0] == "bad", "reason under 8 characters")
ok(R.reviews("Agent review: done")[0][0] == "bad", "word instead of SHA")
ok(R.reviews("Agent review: abc12")[0][0] == "bad", "SHA under 7 characters")
ok(R.reviews("Agent review: abcdef1g")[0][0] == "bad", "hex run glued to a letter")
ok(R.reviews("no line here") == [], "no line")
ok(R.latest(["Agent review: 1111111", "x", "Agent review: 2222222"]) == ("sha", "2222222"), "last line wins")
ok(R.latest("Agent review: 1111111\nlater\nAgent review: none (re-reviewed elsewhere)")[0] == "none", "multi-line body")
# review findings (round 1): prose does not override, linear regex, SHA-256 ids, padded reasons
ok(R.latest(["Agent review: 1111111", "fresh-context agent review: clean"]) == ("sha", "1111111"), "prose mid-line")
ok(R.latest(["Agent review: 1111111", "Agent review: looks fine"]) == ("sha", "1111111"), "later bad line ignored")
ok(R.latest(["Agent review: looks fine"])[0] == "bad", "only a bad line")
import time
_t0 = time.process_time()
R.reviews("Agent review: none (" + " " * 20000 + "x")
R.check_body("Agent review: none (" + " " * 20000 + "x\n" + "agent review " * 5000, H40)
ok(time.process_time() - _t0 < 1.0, "no polynomial backtracking on long lines")
ok(R.reviews("Agent review: none (     x      )")[0][0] == "bad", "padded short reason")
ok(R.reviews("Agent review: " + "e" * 64) == [("sha", "e" * 64)], "SHA-256 object id")
ok(R.check_body("Agent review: " + "e" * 64, "e" * 64)[0] == 0, "SHA-256 head")

# ---------- check_body (CI) ----------
ok(R.check_body("Agent review: " + H40, H40)[0] == 0, "fresh body")
ok(R.check_body("Agent review: " + "b" * 40, H40)[0] == 1, "stale body")
ok("stale" in R.check_body("Agent review: " + "b" * 40, H40)[1], "stale message")
ok(R.check_body("Agent review: aaaaaaa", H40)[0] == 1, "short SHA refused in a body")
ok(R.check_body("nothing", H40)[0] == 1, "missing line")
ok(R.check_body("Agent review: none (docs only change)", H40)[0] == 1, "none is no review in a body")
ok(R.check_body("nothing", H40, draft=True)[0] == 0, "draft not enforced")
ok(R.check_body("Agent review: " + H40, "abc")[0] == 2, "bad head SHA is a usage error")
ok(R.check_body("Agent review: " + "b" * 40 + "\nAgent review: " + H40, H40.upper())[0] == 0, "latest of two, upper head")

# ---------- CLI ----------
SCRIPT = os.path.join(HERE, "mc_review.py")


def cli(*a, env=None):
    return subprocess.run([sys.executable, SCRIPT, *a], capture_output=True, text=True, env=env or os.environ)


with tempfile.TemporaryDirectory() as d:
    body = os.path.join(d, "body.md")
    open(body, "w").write("![before/after](x.png)\n\nAgent review: " + H40 + "\n")
    ok(cli("check-body", "--head", H40, "--body-file", body).returncode == 0, "CLI fresh")
    ok(cli("check-body", "--head", "c" * 40, "--body-file", body).returncode == 1, "CLI stale")
    ok(cli("check-body", "--head", "c" * 40, "--body-file", body, "--draft").returncode == 0, "CLI draft")
    ok(cli("check-body", "--head", H40).returncode == 2, "CLI without body file")
    ok(cli("check-body", "--head", H40, "--body-file", os.path.join(d, "missing")).returncode == 2, "CLI unreadable")
    ok(cli("bogus").returncode == 2, "CLI unknown command")
    ev = os.path.join(d, "event.json")
    open(ev, "w").write(json.dumps({"pull_request": {"body": "Agent review: " + H40, "head": {"sha": H40},
                                                     "draft": False}}))
    ok(cli("check-body", "--github-event", env={**os.environ, "GITHUB_EVENT_PATH": ev}).returncode == 0, "GH fresh")
    open(ev, "w").write(json.dumps({"pull_request": {"body": None, "head": {"sha": H40}, "draft": False}}))
    ok(cli("check-body", "--github-event", env={**os.environ, "GITHUB_EVENT_PATH": ev}).returncode == 1, "GH null body")
    open(ev, "w").write(json.dumps({"pull_request": {"body": "", "head": {"sha": H40}, "draft": True}}))
    ok(cli("check-body", "--github-event", env={**os.environ, "GITHUB_EVENT_PATH": ev}).returncode == 0, "GH draft")
    open(ev, "w").write(json.dumps({"ref": "refs/heads/main"}))
    ok(cli("check-body", "--github-event", env={**os.environ, "GITHUB_EVENT_PATH": ev}).returncode == 0, "GH push event")
    for bad_ev in ("[1, 2]", "not json", '{"pull_request": "x"}'):
        open(ev, "w").write(bad_ev)
        ok(cli("check-body", "--github-event", env={**os.environ, "GITHUB_EVENT_PATH": ev}).returncode == 2, bad_ev)
    env_no = {k: v for k, v in os.environ.items() if k != "GITHUB_EVENT_PATH"}
    ok(cli("check-body", "--github-event", env=env_no).returncode == 2, "GH mode outside Actions")

# ---------- freshness with real git history ----------
with tempfile.TemporaryDirectory() as d:
    repo = os.path.join(d, "repo")
    os.makedirs(repo)
    git(repo, "init", "-q", "-b", "main")
    commit(repo, "base.txt", "base\n")
    git(repo, "checkout", "-q", "-b", "ws/job")
    commit(repo, "job.txt", "one\n", "job 1")
    reviewed = commit(repo, "job.txt", "two\n", "job 2")
    ok(R.freshness(repo, reviewed, reviewed)[0], "same SHA")
    line = cli("line", repo)
    ok(line.returncode == 0 and line.stdout.strip() == f"Agent review: {reviewed}", line.stdout)

    # other work lands on main; the job rebases cleanly: fresh
    git(repo, "checkout", "-q", "main")
    commit(repo, "other.txt", "other job\n", "other job")
    git(repo, "checkout", "-q", "ws/job")
    git(repo, "rebase", "-q", "main")
    head = git(repo, "rev-parse", "HEAD")
    f, why = R.freshness(repo, reviewed, head)
    ok(f and "clean rebase of 2" in why, (f, why))

    # a merge of main on top (step 4 retry path): still fresh
    git(repo, "checkout", "-q", "main")
    commit(repo, "other2.txt", "more\n", "other job 2")
    git(repo, "checkout", "-q", "ws/job")
    git(repo, "merge", "-q", "--no-edit", "main")
    merged = git(repo, "rev-parse", "HEAD")
    f, why = R.freshness(repo, reviewed, merged)
    ok(f, ("merge on top of a clean rebase", why))
    f, why = R.freshness(repo, head, merged)
    ok(f and "merge" in why, ("only a merge after the reviewed head", why))

    # a new job commit after the review: stale (descendant case and rebased case)
    after = commit(repo, "job.txt", "three\n", "job 3 after review")
    f, why = R.freshness(repo, reviewed, after)
    ok(not f, ("new commit after a rebased review", why))
    f, why = R.freshness(repo, head, after)
    ok(not f and "1 commit(s) after" in why, ("new commit after the reviewed head", why))

    # a rebase that changed code (conflict fix): stale
    git(repo, "checkout", "-q", "-b", "ws/changed", reviewed)
    git(repo, "reset", "-q", "--hard", "main")
    commit(repo, "job.txt", "one\n", "job 1")
    changed = commit(repo, "job.txt", "two, edited during rebase\n", "job 2")
    ok(not R.freshness(repo, reviewed, changed)[0], "rebase that changed code")

    # squash of the reviewed commits into one: fresh
    git(repo, "checkout", "-q", "-b", "ws/squash", "main")
    git(repo, "merge", "-q", "--squash", reviewed)
    git(repo, "commit", "-q", "-m", "squashed")
    squashed = git(repo, "rev-parse", "HEAD")
    f, why = R.freshness(repo, reviewed, squashed)
    ok(f and "squash" in why, ("squash", why))

    # review finding: a conflict-free rebase over a nearby edit of main keeps the review (zero-context patch-ids)
    git(repo, "checkout", "-q", "main")
    open(os.path.join(repo, "near.txt"), "w").write("".join(f"line {i}\n" for i in range(1, 21)))
    git(repo, "add", "near.txt"); git(repo, "commit", "-q", "-m", "near base")
    git(repo, "checkout", "-q", "-b", "ws/near")
    open(os.path.join(repo, "near.txt"), "w").write("".join(f"line {i}{' job' if i == 10 else ''}\n" for i in range(1, 21)))
    git(repo, "commit", "-qam", "job edits line 10")
    near_rev = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "main")
    open(os.path.join(repo, "near.txt"), "w").write("".join(f"line {i}{' main' if i == 8 else ''}\n" for i in range(1, 21)))
    git(repo, "commit", "-qam", "main edits line 8")
    git(repo, "checkout", "-q", "ws/near")
    git(repo, "rebase", "-q", "main")
    f, why = R.freshness(repo, near_rev, git(repo, "rev-parse", "HEAD"))
    ok(not f, ("rebase over a nearby edit: documented false refusal (fails closed; review HEAD again)", why))

    # review finding: an empty commit after the review keeps it
    near_head = git(repo, "rev-parse", "HEAD")
    git(repo, "commit", "-q", "--allow-empty", "-m", "retrigger CI")
    f, why = R.freshness(repo, near_head, git(repo, "rev-parse", "HEAD"))
    ok(f, ("empty commit after the review", why))

    # review finding: a hand-edited merge of main is stale; an automatic one is fresh
    git(repo, "checkout", "-q", "main"); commit(repo, "m1.txt", "main work\n", "main work")
    git(repo, "checkout", "-q", "ws/near")
    rv = git(repo, "rev-parse", "HEAD")
    git(repo, "merge", "-q", "--no-commit", "main")
    open(os.path.join(repo, "near.txt"), "a").write("unreviewed line\n")
    git(repo, "add", "near.txt"); git(repo, "commit", "-q", "-m", "merge main (hand edit)")
    f, why = R.freshness(repo, rv, git(repo, "rev-parse", "HEAD"))
    ok(not f and "merge" in why, ("hand-edited merge", why))
    git(repo, "reset", "-q", "--hard", rv)
    git(repo, "merge", "-q", "--no-edit", "main")
    ok(R.freshness(repo, rv, git(repo, "rev-parse", "HEAD"))[0], "automatic merge of main")

    # review finding: a side branch built on the reviewed work, merged back, is stale
    git(repo, "reset", "-q", "--hard", rv)
    git(repo, "checkout", "-q", "-b", "ws/side")
    commit(repo, "side.txt", "unreviewed side work\n", "side work")
    git(repo, "checkout", "-q", "ws/near")
    git(repo, "merge", "-q", "--no-ff", "--no-edit", "ws/side")
    f, why = R.freshness(repo, rv, git(repo, "rev-parse", "HEAD"))
    ok(not f and "merge" in why, ("side branch on the reviewed work", why))

    # card review-gate-same-tree-merge: HEAD is the MR merge of the reviewed SHA with the same tree: fresh
    git(repo, "checkout", "-q", "-b", "mr/target", "main")
    git(repo, "checkout", "-q", "-b", "mr/job")
    mr_one = commit(repo, "mr.txt", "one\n", "mr job 1")
    mr_rev = commit(repo, "mr.txt", "two\n", "mr job 2")
    mr_target = git(repo, "rev-parse", "mr/target")

    def mr_merge(ref, *opts):  # what GitLab does: HEAD is the target branch, the MR head is the second parent
        git(repo, "merge", "-q", "--no-ff", "--no-edit", *opts, ref)
        return git(repo, "rev-parse", "HEAD")

    def mr_branch(name, start):
        git(repo, "checkout", "-q", "-b", name, start)

    git(repo, "checkout", "-q", "mr/target")
    mr_head = mr_merge("mr/job")
    ok(git(repo, "rev-parse", mr_head + "^2") == mr_rev and R._tree(repo, mr_head) == R._tree(repo, mr_rev), "MR shape")
    f, why = R.freshness(repo, mr_rev, mr_head)
    ok(f and "changes no file" in why, ("MR merge with the reviewed tree", why))
    ok(R.receipt_gate(["Agent review: " + mr_rev[:9]], repo) == (None, []), "receipt from the merged target branch")
    ok(not R.freshness(repo, mr_one, mr_head)[0], "MR merge: only an older commit was reviewed")

    # work on top of the MR merge is stale: a commit, or another MR that was cut before the merge
    after_mr = commit(repo, "mr.txt", "three\n", "after the MR merge")
    ok(not R.freshness(repo, mr_rev, after_mr)[0], "new commit on top of the MR merge")
    mr_branch("mr/other", mr_target)
    commit(repo, "mr-other.txt", "other\n", "other MR")
    mr_branch("mr/then-other", mr_head)
    ok(not R.freshness(repo, mr_rev, mr_merge("mr/other"))[0], "another MR on top of the MR merge")

    # the target has newer work: stale, also when that work cancels itself out and the trees are equal
    mr_branch("mr/moved", mr_target)
    mr_merge("mr/other")
    ok(not R.freshness(repo, mr_rev, mr_merge(mr_rev))[0], "MR merge into a target that took another MR")
    mr_branch("mr/cancel", mr_target)
    mr_merge("mr/other")
    mr_branch("mr/other-undo", "mr/cancel")
    git(repo, "rm", "-q", "mr-other.txt"); git(repo, "commit", "-q", "-m", "undo the other MR")
    git(repo, "checkout", "-q", "mr/cancel")
    mr_merge("mr/other-undo")
    cancel = mr_merge(mr_rev)
    ok(R._tree(repo, cancel) == R._tree(repo, mr_rev), "equal trees after the target work cancels out")
    ok(not R.freshness(repo, mr_rev, cancel)[0], "MR merge into a target with work that cancels out")

    # a hand edit in the MR merge is stale
    mr_branch("mr/edit", mr_target)
    git(repo, "merge", "-q", "--no-ff", "--no-commit", mr_rev)
    edited = commit(repo, "mr.txt", "unreviewed\n", "MR merge (hand edit)")
    ok(git(repo, "rev-parse", edited + "^2") == mr_rev and not R.freshness(repo, mr_rev, edited)[0], "hand-edited MR merge")

    # a side branch on the reviewed work that adds and reverts a commit: equal trees, unreviewed commits: stale
    mr_branch("mr/back", mr_rev)
    commit(repo, "back.txt", "unreviewed\n", "side add")
    git(repo, "revert", "--no-edit", "HEAD")
    mr_branch("mr/back-into", mr_rev)
    back = mr_merge("mr/back")
    ok(R._tree(repo, back) == R._tree(repo, mr_rev) and not R.freshness(repo, mr_rev, back)[0], "add and revert branch")
    octopus = git(repo, "commit-tree", back + "^{tree}", "-p", mr_target, "-p", mr_rev, "-p", "mr/back", "-m", "octopus")
    ok(not R.freshness(repo, mr_rev, octopus)[0], "a third parent with unreviewed commits")

    # review finding: non-UTF-8 file content does not crash the patch-id path
    git(repo, "checkout", "-q", "-b", "ws/latin", "main")
    with open(os.path.join(repo, "latin.txt"), "wb") as fh:
        fh.write("caf\u00e9 \u00fc\n".encode("latin-1"))
    git(repo, "add", "latin.txt"); git(repo, "commit", "-q", "-m", "latin-1 file")
    lat = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "main"); commit(repo, "m2.txt", "more main\n", "main work 2")
    git(repo, "checkout", "-q", "ws/latin"); git(repo, "rebase", "-q", "main")
    f, why = R.freshness(repo, lat, git(repo, "rev-parse", "HEAD"))
    ok(f, ("latin-1 rebase", why))

    # review round 2: a user diff.external setting must not make changes look empty (false pass)
    git(repo, "checkout", "-q", "-b", "ws/ext", "main")
    ext_rev = commit(repo, "ext.txt", "reviewed\n", "reviewed")
    ext_head = commit(repo, "ext.txt", "unreviewed\n", "unreviewed")
    _env = dict(os.environ)
    os.environ.update({"GIT_CONFIG_COUNT": "2", "GIT_CONFIG_KEY_0": "diff.external", "GIT_CONFIG_VALUE_0": "true",
                       "GIT_CONFIG_KEY_1": "diff.noprefix", "GIT_CONFIG_VALUE_1": "true", "GIT_EXTERNAL_DIFF": "true"})
    try:
        f, why = R.freshness(repo, ext_rev, ext_head)
        ok(not f, ("external diff tool: still stale", why))
        git(repo, "checkout", "-q", "main")
        commit(repo, "m4.txt", "main 4\n", "main work 4")
        git(repo, "checkout", "-q", "-b", "ws/ext2", "main")
        git(repo, "cherry-pick", ext_rev)
        f, why = R.freshness(repo, ext_rev, git(repo, "rev-parse", "HEAD"))
        ok(f, ("external diff tool: clean rebase still fresh", why))
    finally:
        os.environ.clear(); os.environ.update(_env)

    # review round 2: code moved after the review (same added line elsewhere) is stale
    git(repo, "checkout", "-q", "-b", "ws/move", "main")
    open(os.path.join(repo, "mv.py"), "w").write("".join(f"def f{i}():\n    pass\n\n" for i in range(1, 9)))
    git(repo, "add", "mv.py"); git(repo, "commit", "-q", "-m", "mv base")
    mv_base = git(repo, "rev-parse", "HEAD")
    src = open(os.path.join(repo, "mv.py")).read()
    open(os.path.join(repo, "mv.py"), "w").write(src.replace("def f1():\n    pass\n", "def f1():\n    os.remove(path)\n"))
    git(repo, "commit", "-qam", "remove in f1")
    mv_rev = git(repo, "rev-parse", "HEAD")
    git(repo, "reset", "-q", "--hard", mv_base)
    open(os.path.join(repo, "mv.py"), "w").write(src.replace("def f7():\n    pass\n", "def f7():\n    os.remove(path)\n"))
    git(repo, "commit", "-qam", "remove in f1")
    f, why = R.freshness(repo, mv_rev, git(repo, "rev-parse", "HEAD"))
    ok(not f, ("moved line after the review", why))

    # review round 2: squash, then an automatic merge of main on top, is fresh
    git(repo, "checkout", "-q", "ws/squash")
    git(repo, "checkout", "-q", "main"); commit(repo, "m3.txt", "main 3\n", "main work 3")
    git(repo, "checkout", "-q", "ws/squash"); git(repo, "merge", "-q", "--no-edit", "main")
    f, why = R.freshness(repo, reviewed, git(repo, "rev-parse", "HEAD"))
    ok(f and "squash" in why, ("squash then merge of main", why))

    # review round 2: scan limits fail closed
    _cap = R.CAP
    R.CAP = 2
    try:
        git(repo, "checkout", "-q", "-b", "ws/cap", ext_rev)
        for i in range(3):
            git(repo, "commit", "-q", "--allow-empty", "-m", f"empty {i}")
        f, why = R.freshness(repo, ext_rev, git(repo, "rev-parse", "HEAD"))
        ok(not f and "more than 2" in why, ("cap reached is stale", why))
    finally:
        R.CAP = _cap

    # review round 3: an indentation-only change after the review is stale (patch-id --verbatim)
    git(repo, "checkout", "-q", "-b", "ws/indent", "main")
    open(os.path.join(repo, "ind.py"), "w").write("def f(path, ok):\n    pass\n")
    git(repo, "add", "ind.py"); git(repo, "commit", "-q", "-m", "ind base")
    ind_base = git(repo, "rev-parse", "HEAD")
    open(os.path.join(repo, "ind.py"), "w").write(
        "def f(path, ok):\n    if not ok:\n        return\n    os.remove(path)\n")
    git(repo, "commit", "-qam", "guarded remove")
    ind_rev = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "main"); commit(repo, "m5.txt", "main 5\n", "main work 5")
    git(repo, "checkout", "-q", "-b", "ws/indent2", "main")
    git(repo, "cherry-pick", ind_base)
    open(os.path.join(repo, "ind.py"), "w").write(
        "def f(path, ok):\n    if not ok:\n        return\n        os.remove(path)\n")
    git(repo, "commit", "-qam", "guarded remove")
    f, why = R.freshness(repo, ind_rev, git(repo, "rev-parse", "HEAD"))
    ok(not f, ("indentation-only change after a rebase", why))

    # review round 3: after a rebase or squash, a merged side branch built on the rewritten work is stale
    for name, how in (("ws/rb-side", "rebase"), ("ws/sq-side", "squash")):
        git(repo, "checkout", "-q", "-b", name, "main")
        rv_side = ext_rev if how == "rebase" else reviewed  # squash a 2-commit reviewed stack (squash path)
        if how == "rebase":
            git(repo, "cherry-pick", ext_rev)
        else:
            git(repo, "merge", "-q", "--squash", reviewed); git(repo, "commit", "-q", "-m", "squashed job")
            ok("squash" in R.freshness(repo, reviewed, git(repo, "rev-parse", "HEAD"))[1], "squash path before side")
        git(repo, "checkout", "-q", "-b", name + "-b")
        commit(repo, "side2.txt", "unreviewed\n", "side work on the rewritten stack")
        git(repo, "checkout", "-q", name)
        git(repo, "merge", "-q", "--no-ff", "--no-edit", name + "-b")
        f, why = R.freshness(repo, rv_side, git(repo, "rev-parse", "HEAD"))
        ok(not f and "merge" in why, (how + " then a side branch on it", why))

    # review round 3: the reviewed-commit cap counts empty commits too (fails closed)
    _cap = R.CAP
    R.CAP = 2
    try:
        git(repo, "checkout", "-q", "-b", "ws/cap2", "main~1")
        commit(repo, "c2.txt", "a\n", "c a"); git(repo, "commit", "-q", "--allow-empty", "-m", "retrigger")
        cap_rev = commit(repo, "c2.txt", "b\n", "c b")
        git(repo, "checkout", "-q", "-b", "ws/cap3", "main")
        git(repo, "cherry-pick", "--allow-empty", "main~1.." + cap_rev)
        f, why = R.freshness(repo, cap_rev, git(repo, "rev-parse", "HEAD"))
        ok(not f and "more than 2" in why, ("rebased-path cap", why))
    finally:
        R.CAP = _cap

    # card review-gate-git-failure-fails-closed: whichever git call fails, there is no fresh answer
    git(repo, "checkout", "-q", "-b", "gf/rebased", "main")
    git(repo, "cherry-pick", ext_rev)
    gf_rebased = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "-b", "gf/squashed", "main")
    git(repo, "merge", "-q", "--squash", reviewed); git(repo, "commit", "-q", "-m", "squashed job")
    gf_squashed = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "main"); commit(repo, "m6.txt", "main 6\n", "main work 6")
    git(repo, "checkout", "-q", "gf/squashed"); git(repo, "merge", "-q", "--no-edit", "main")
    gf_squashed_merged = git(repo, "rev-parse", "HEAD")
    git(repo, "checkout", "-q", "ws/side"); git(repo, "checkout", "-q", "-b", "gf/side", rv)
    git(repo, "merge", "-q", "--no-ff", "--no-edit", "ws/side")
    gf_side = git(repo, "rev-parse", "HEAD")

    _run, _cap, seen = subprocess.run, R.CAP, set()

    def fail_call(at, rev, head, code=128):
        """freshness() with git call number `at` ending with `code` (0 = none): (answer or GitError, the subcommands it ran)."""
        ran = []

        def run(cmd, **kw):
            ran.append(" ".join(cmd[3:5]))
            if len(ran) == at:
                return subprocess.CompletedProcess(cmd, code, "", "fatal: simulated")
            return _run(cmd, **kw)
        subprocess.run = run
        try:
            return R.freshness(repo, rev, head), ran
        except R.GitError as e:
            return e, ran
        finally:
            subprocess.run = _run

    R.CAP = 3  # keeps the number of calls small
    try:
        for label, rev, head, want in (("unreviewed commit", ext_rev, ext_head, False),
                                       ("side branch merge", rv, gf_side, False),
                                       ("MR merge", mr_rev, mr_head, True), ("rebase", ext_rev, gf_rebased, True),
                                       ("squash and merge of main", reviewed, gf_squashed_merged, True)):
            res, ran = fail_call(0, rev, head)
            ok(isinstance(res, tuple) and res[0] == want, (label, "git works", res))
            seen.update(c.split()[0] for c in ran)
            for at, sub in enumerate(ran, 1):
                has_no = sub.split()[0] in ("merge-base", "merge-tree")  # exit 1 is their "no"
                for code in (128, -11 if has_no else 1):  # -11: git crashed
                    res, _ = fail_call(at, rev, head, code)
                    ok(isinstance(res, R.GitError) and f"git {sub}" in str(res)
                       and f"exit {code}: fatal: simulated" in str(res), (label, at, sub, code, res))
    finally:
        R.CAP = _cap
    ok(seen == {"rev-parse", "rev-list", "merge-base", "merge-tree", "diff-tree", "patch-id"}, ("all kinds", seen))

    # the same with real damage: a checkout that lost the tree objects of both commits
    hurt = os.path.join(d, "hurt")
    subprocess.run(["git", "init", "-q", "-b", "main", hurt], check=True, env=ENV)
    hurt_rev = commit(hurt, "a.txt", "reviewed\n")
    hurt_head = commit(hurt, "a.txt", "unreviewed\n")
    for t in (git(hurt, "rev-parse", c + "^{tree}") for c in (hurt_rev, hurt_head)):
        os.unlink(os.path.join(hurt, ".git", "objects", t[:2], t[2:]))
    try:
        ok(False, ("lost tree objects", R.freshness(hurt, hurt_rev, hurt_head)))
    except R.GitError as e:
        ok(hurt_head in str(e), ("the text names the unread commit", str(e)))

    # exit code 1 is git's normal "no", not a failure: unrelated histories, and a merge with a conflict fix
    git(repo, "checkout", "-q", "--orphan", "gf/orphan"); git(repo, "commit", "-q", "-m", "unrelated")
    f, why = R.freshness(repo, ext_rev, git(repo, "rev-parse", "HEAD"))
    ok(not f and "share no history" in why, ("unrelated histories", why))
    git(repo, "checkout", "-q", "-b", "gf/theirs", "main"); commit(repo, "clash.txt", "theirs\n")
    git(repo, "checkout", "-q", "-b", "gf/ours", "main"); clash_rev = commit(repo, "clash.txt", "ours\n")
    subprocess.run(["git", "-C", repo, "merge", "-q", "gf/theirs"], capture_output=True, env=ENV)  # conflict
    open(os.path.join(repo, "clash.txt"), "w").write("both\n")
    git(repo, "commit", "-qam", "merge with a conflict fix")
    f, why = R.freshness(repo, clash_rev, git(repo, "rev-parse", "HEAD"))
    ok(not f and "changes of its own" in why, ("conflict fix", why))

    # ---------- receipt_gate ----------
    git(repo, "checkout", "-q", "ws/job")  # HEAD = `after` (one unreviewed commit)
    ref, w = R.receipt_gate(["commit x", "CI green"], repo)
    ok(ref and "Agent review" in ref, ("missing line refused", ref))
    ref, w = R.receipt_gate(["Agent review: looks fine"], repo)
    ok(ref and "names no commit" in ref, ("bad line refused", ref))
    ref, w = R.receipt_gate(["Agent review: none (report-only job, no code)"], repo)
    ok(ref is None and w, ("none passes with a warning", ref, w))
    ref, w = R.receipt_gate([f"Agent review: {reviewed[:12]}"], repo)
    ok(ref and "stale" in ref and after in ref, ("stale review refused, names HEAD", ref))
    ref, w = R.receipt_gate([f"Agent review: {after}"], os.path.join(repo))
    ok(ref is None and not w, ("fresh review", ref, w))
    ref, w = R.receipt_gate([f"Agent review: {'d' * 40}"], repo)
    ok(ref and "not a commit" in ref, ("unknown SHA in a readable repo is refused", ref, w))
    ref, w = R.receipt_gate([f"Agent review: {after}"], d)
    ok(ref is None and w and "not a git checkout" in w[0], ("no repo warns", ref, w))

    # ---------- mc receipt end to end (repo copy of mc) ----------
    mc = os.path.abspath(os.path.join(HERE, "..", "kit", "bin", "mc"))
    mcdir = os.path.join(d, "mc")
    os.makedirs(os.path.join(mcdir, "tasks"))
    open(os.path.join(mcdir, "tasks", "full-card-task.md"), "w").write("# T\nFlow: full\n## Acceptance check\n- x\n")
    open(os.path.join(mcdir, "tasks", "short-card-task.md"), "w").write("# T\nFlow: short\n## Acceptance check\n- x\n")
    open(os.path.join(mcdir, "items.json"), "w").write(json.dumps({"items": [
        {"id": "full-card", "t": "Full", "s": "running", "area": "infra", "stack": "infra"},
        {"id": "short-card", "t": "Short", "s": "running", "area": "infra", "stack": "infra"}]}))
    fenv = {**os.environ, "MC_ITEMS": os.path.join(mcdir, "items.json"), "OMP_KIT_ENV": os.path.join(d, "none.env"),
            "OMP_BOT_HEALTH_URL": "http://127.0.0.1:1/health"}
    fenv.pop("MC_REVIEW_GATE", None)

    def receipt(card, *ev, env=None, cwd=repo):
        args = [sys.executable, mc, "receipt", card, "done", "work done", "--verified", "tests", "--decisions-none"]
        for e in ev:
            args += ["--evidence", e]
        return subprocess.run(args, capture_output=True, text=True, cwd=cwd, env=env or fenv, timeout=60)

    def written(card):
        return os.path.exists(os.path.join(mcdir, "receipts", f"{card}.json"))

    r = receipt("full-card", "CI green")
    ok(r.returncode != 0 and "Agent review" in r.stderr and not written("full-card"), ("full needs the line", r.stderr))
    r = receipt("full-card", "CI green", f"Agent review: {reviewed}")
    ok(r.returncode != 0 and "stale" in r.stderr and not written("full-card"), ("stale refused", r.stderr))
    r = receipt("full-card", "CI green", f"Agent review: {reviewed}", env={**fenv, "MC_REVIEW_GATE": "0"})
    ok(r.returncode == 0 and written("full-card"), ("kill switch", r.stderr))
    os.unlink(os.path.join(mcdir, "receipts", "full-card.json"))
    r = receipt("full-card", "CI green", f"Agent review: {after}")
    ok(r.returncode == 0 and written("full-card"), ("fresh accepted", r.stderr))
    # a checker error refuses (fails closed): no git on PATH
    nogit = os.path.join(d, "nogit")
    os.makedirs(nogit)
    os.symlink(sys.executable, os.path.join(nogit, "python3"))
    r = receipt("full-card", "CI green", f"Agent review: {after}", env={**fenv, "PATH": nogit})
    ok(r.returncode != 0 and "MC_REVIEW_GATE=0" in r.stderr, ("checker error refuses", r.stderr[-300:]))
    os.unlink(os.path.join(mcdir, "receipts", "full-card.json"))
    # card review-gate-git-failure-fails-closed: a damaged checkout refuses, and the text names the git command
    r = receipt("full-card", "CI green", f"Agent review: {hurt_rev}", cwd=hurt)
    ok(r.returncode != 0 and "git rev-parse" in r.stderr and "differs" not in r.stderr, ("lost trees", r.stderr))
    os.unlink(os.path.join(hurt, ".git", "objects", hurt_head[:2], hurt_head[2:]))
    r = receipt("full-card", "CI green", f"Agent review: {hurt_rev}", cwd=hurt)
    ok(r.returncode != 0 and "HEAD^{commit}` exit 128" in r.stderr, ("lost HEAD commit", r.stderr))
    open(os.path.join(hurt, ".git", "HEAD"), "w").close()  # git now says "not a git repository"
    os.makedirs(os.path.join(hurt, "sub"))
    r = receipt("full-card", "CI green", f"Agent review: {hurt_rev}", cwd=os.path.join(hurt, "sub"))
    ok(r.returncode != 0 and "--show-toplevel" in r.stderr, ("damaged .git", r.stderr))
    crash = os.path.join(d, "crash")
    os.makedirs(crash)
    open(os.path.join(crash, "git"), "w").write("#!/bin/sh\nkill -KILL $$\n")  # no core file
    os.chmod(os.path.join(crash, "git"), 0o755)
    r = receipt("full-card", "CI green", f"Agent review: {reviewed}",
                env={**fenv, "PATH": crash + os.pathsep + os.environ["PATH"]})
    ok(r.returncode != 0 and "--show-toplevel" in r.stderr, ("git crashes", r.stderr))
    ok(not written("full-card"), "no receipt from a damaged checkout")
    r = receipt("full-card", "CI green", f"Agent review: {hurt_rev}", cwd=mcdir,
                env={**fenv, "GIT_DIR": os.path.join(hurt, ".git")})
    ok(r.returncode != 0 and "--show-toplevel" in r.stderr, ("damaged GIT_DIR", r.stderr))
    _lstat = os.lstat

    def no_access(path, *a, **kw):
        if str(path).endswith(".git"):
            raise PermissionError(13, "Permission denied", path)
        return _lstat(path, *a, **kw)
    os.lstat = no_access
    try:
        ok(False, ("a folder that cannot be searched", R._has_git_entry(mcdir)))
    except PermissionError:
        ok(True)
    finally:
        os.lstat = _lstat
    r = receipt("short-card", "grep ok")
    ok(r.returncode == 0 and written("short-card"), ("short flow untouched", r.stderr))

print(f"ok {n}")
