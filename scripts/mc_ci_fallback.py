#!/usr/bin/env python3
"""mc_ci_fallback: Example Org CI leaves Boat by itself while the Boat wallet is empty (card gr-ci-boat-wallet-fallback).

The workflows of ExampleOrgAltAI/example-org-os read their runner labels from the repository variable CI_RUNS_ON and use Boat
when it does not exist. When Boat has no paid time left it refuses each job, so every PR check and the deploy of main
stop. Each run compares the billing state with the variable, so a failed step is repeated on the next run:
- No paid time: create CI_RUNS_ON with the rig labels (a value that someone else set is never changed). From the next
  run on, cancel the CI runs that wait for a Boat runner and start them again: a PR is closed and reopened (GitHub makes
  new runs, which read the variable), a run of a branch head is re-run. Each PR head and run is started again only once.
- Paid again: delete the variable, but only when this script created it and it still has our value. Boat refuses a job
  only once, so the runs that still wait from before are started again too.
The state file names a PR before the close, so the next run reopens it after a kill or an error, also when the switch is
off. mc_pr_owners.ci_restarting reads the same file: the other PR tools do not take the short close as a result.

mc-autogrind starts `run` as the user unit mc-ci-fallback (kick), only when there is work. Log: journalctl --user -u
mc-ci-fallback. Off switch: ~/.local/state/mc-spawn/ci-fallback.off.
Usage: mc_ci_fallback.py run | status (status only reads)
"""
from __future__ import annotations

import fcntl
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
from typing import Any, Callable
from urllib.parse import quote

HERE = os.path.dirname(os.path.realpath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import mc_env  # noqa: E402,F401  (first: it moves the old variable names)
import mc_boat  # noqa: E402

REPO = "ExampleOrgAltAI/example-org-os"
VARIABLE = "CI_RUNS_ON"
RIG_LABELS = ["self-hosted", "linux", "x64", "rig"]
BOAT_LABEL = re.compile(r"boat(?:[-/]|$)", re.I)  # boat, boat-large, boat/from=x (https://docs.boat.dev/ci)
UNIT = "mc-ci-fallback"
SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"
POST_URL = os.environ.get("MC_SPAWN_POST_URL") or "http://127.0.0.1:47821/post"
MIN_WAIT_MS = 2 * 60_000  # a younger job can still get a Boat runner in the grace period
MAX_TRIES = 24  # about two hours of runs
RESTORE_MS = 3600_000  # after a payment, runs from before are started again for this long
BUDGET_S = 240
PR_EVENTS = ("pull_request", "pull_request_target")


class GhError(RuntimeError):
    """A GitHub call failed. The next run tries again."""


class GitHub:
    """The GitHub calls, all through `gh api`. Tests replace `call`."""

    def __init__(self, repo: str = REPO):
        self.repo = repo

    def call(self, args: list[str], stdin: str | None = None) -> tuple[int, str, str]:
        try:
            p = subprocess.run(["gh", "api", *args], input=stdin, capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.SubprocessError) as e:
            return 1, "", type(e).__name__
        return p.returncode, p.stdout, p.stderr

    def _json(self, args: list[str], body: dict[str, Any] | None = None) -> Any:
        rc, out, err = self.call([*args, *(["--input", "-"] if body is not None else [])],
                                 json.dumps(body) if body is not None else None)
        if rc != 0:
            raise GhError(f"gh api {args[-1]}: {mc_boat.redact(err or out).strip()[:200]}")
        try:
            return json.loads(out) if out.strip() else {}
        except ValueError as e:
            raise GhError(f"gh api {args[-1]}: no JSON") from e

    def get(self, path: str) -> Any:
        return self._json([f"repos/{self.repo}/{path}"])

    def pages(self, path: str, key: str) -> list[dict[str, Any]]:
        docs = self._json(["--paginate", "--slurp", f"repos/{self.repo}/{path}"])
        return [x for d in docs if isinstance(d, dict) for x in d.get(key) or []]

    def send(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        return self._json(["-X", method, f"repos/{self.repo}/{path}"], body)

    def variable(self) -> str | None:
        """The value, or None when it does not exist. The list tells a missing variable from missing access (an error)."""
        for v in self.pages("actions/variables?per_page=30", "variables"):
            if v.get("name") == VARIABLE:
                return str(v.get("value") or "")
        return None

    def auto_merge(self, pr: dict[str, Any], auto: dict[str, Any]) -> None:
        """Turn auto-merge on again. This mutation never merges at once (`gh pr merge --auto` can)."""
        given = {"pullRequestId": pr["node_id"], "mergeMethod": str(auto.get("merge_method") or "merge").upper(),
                 "commitHeadline": auto.get("commit_title"), "commitBody": auto.get("commit_message")}
        doc = self._json(["graphql"], {
            "query": "mutation($i: EnablePullRequestAutoMergeInput!) "
                     "{ enablePullRequestAutoMerge(input: $i) { clientMutationId } }",
            "variables": {"i": {k: v for k, v in given.items() if v}}})
        if doc.get("errors"):
            raise GhError(f"auto-merge: {str(doc['errors'])[:200]}")


def ours(value: str | None) -> bool:
    try:
        return value is not None and json.loads(value) == RIG_LABELS
    except ValueError:
        return False


# ------------------------------------------------------------------ billing

def no_paid_time(info: dict[str, Any] | None, now: int) -> bool | None:
    """True = Boat refuses jobs (or its grace period ends soon), False = Boat runs jobs, None = not known (no change)."""
    if not info:
        return None
    if info.get("depleted") or mc_boat.grace_ending(info, now):
        return True
    return False if info.get("canStart") is True else None


def billing_flag_ms(state_dir: str) -> int:
    """When mc-autogrind or mc-boat-worker closed Boat because it has no paid time left; 0 = not closed for that."""
    path = os.path.join(state_dir, "boat.off")
    try:
        flag = mc_boat._auto_flag(mc_boat._read_flag(path))
        return int(os.stat(path).st_mtime * 1000) if flag and flag[0] == mc_boat.AUTO_BILLING_TOKEN else 0
    except OSError:
        return 0


def check_due(st: dict[str, Any], state_dir: str, now: int) -> bool:
    """True when nobody got a billing answer for a while: mc-autogrind does not ask while it is off or while Chief's own
    boat.off exists."""
    seen = [int(d.get("checkedMs") or 0) for d in (st, mc_boat._read_billing_cache(os.path.join(state_dir, "boat-billing.json")))
            if d.get("billing")]
    return not any(0 <= now - at <= (mc_boat.BILLING_CHECK_MIN + 10) * 60_000 for at in seen)


# ------------------------------------------------------------------ the work

class Run:
    def __init__(self, gh: GitHub, st: dict[str, Any], *, now: int, save: Callable[[], None]):
        self.gh, self.st, self.now, self.save = gh, st, now, save
        self.end = time.monotonic() + BUDGET_S
        for k in ("prs", "runs", "alerts", "sent"):
            st.setdefault(k, {})

    def alert(self, key: str, text: str) -> None:
        """One #omp-alerts line per key and switch. It waits in the state file until the post worked."""
        if key not in self.st["sent"]:
            print(f"alert: {text}", flush=True)
            self.st["sent"][key] = self.now
            self.st["alerts"][key] = text

    def attempt(self, what: str, fn: Callable[[], Any]) -> None:
        """One failed item does not stop the others; the next run tries again."""
        try:
            fn()
        except OSError:  # the state file cannot be written: stop, because no PR may be closed without it
            raise
        except Exception as e:  # noqa: BLE001 - also an answer without an expected field
            self.failed(what, e)
        self.save()

    def failed(self, what: str, e: Exception) -> None:
        print(f"{what}: {type(e).__name__}: {e}", file=sys.stderr, flush=True)
        self.st["errors"] = int(self.st.get("errors") or 0) + 1

    def reconcile(self, empty: bool | None, on: bool = True) -> None:
        self.finish()
        if not on:
            return
        before = int(self.st.get("errors") or 0)
        if empty:
            self.attempt("switch to the rig", self.to_rig)
        elif empty is False and self.st.get("active"):
            self.attempt("switch to Boat", self.to_boat)
        errors = int(self.st.get("errors") or 0)
        if errors == before:
            self.st["errors"] = 0
            self.st["sent"].pop("errors", None)
        elif errors >= 3:
            self.alert("errors", f"The CI switch of {REPO} between Boat and the rig fails again and again. "
                                 f"Log: journalctl --user -u {UNIT}. By hand: docs/context/how/ci-deploy-gate.md, Runners.")

    def to_rig(self) -> None:
        value = self.gh.variable()
        if self.st.pop("paidMs", None):
            self.forget()
        if value is None:
            # Before the call: a kill after it must not make our value look like someone else's.
            self.st.update(active=True, mine=True)
            self.save()
            try:
                self.gh.send("POST", "actions/variables", {"name": VARIABLE, "value": json.dumps(RIG_LABELS)})
            except GhError:
                self.st["mine"] = self.gh.variable() is not None  # an error answer can come after the change
                raise
            self.alert("rig", f"Boat has no paid time left, so the CI of {REPO} runs on the rig now ({VARIABLE}). The "
                              "waiting runs start again there. CI goes back to Boat by itself after a payment.")
            return  # the waiting runs start again on the next run, when the variable is surely visible to new runs
        self.st["active"] = True
        if not ours(value):
            self.st["mine"] = False
            self.alert("other", f"Boat has no paid time left, but {VARIABLE} of {REPO} already has another value. It is "
                                "not changed, and waiting CI runs are not started again.")
            return
        if not self.st.get("mine"):
            self.alert("by-hand", f"Boat has no paid time left. The CI of {REPO} was already moved to the rig by hand, so "
                                  f"{VARIABLE} is not deleted automatically after a payment.")
        self.restart_waiting()

    def to_boat(self) -> None:
        paid = self.st.get("paidMs")
        if paid:  # the variable is gone since an earlier run: the runs that Boat refused before start again
            errors = self.st.get("errors")
            waiting = self.restart_waiting(before=paid)
            if self.now - paid < RESTORE_MS and (waiting or self.st.get("errors") != errors):
                return
            if waiting:
                self.alert("left", f"Boat has paid time again, but {len(waiting)} CI runs of {REPO} still wait from before: "
                                   + " ".join(str(r.get("html_url")) for r in waiting[:5]))
            self.st["active"] = False
            self.st.pop("paidMs")
            self.forget()
            return
        value = self.gh.variable()
        if self.st.get("mine") and ours(value):
            self.gh.send("DELETE", f"actions/variables/{VARIABLE}")
            value = None
        self.st["mine"] = False
        self.forget()
        if value is None:
            self.st["paidMs"] = self.now
            self.alert("boat", f"Boat has paid time again, so new CI runs of {REPO} use Boat ({VARIABLE} is deleted).")
        else:
            self.alert("stays", f"Boat has paid time again, but someone else set {VARIABLE} of {REPO}, so it stays. "
                                "Delete it by hand to use Boat again. CI runs that Boat refused start again only by hand.")
            self.st["active"] = False

    def forget(self) -> None:
        """The next switch reports again and can start the same PR head again. Unfinished restarts go on; the others are
        kept without the commit, only as long as ci_restarting needs them."""
        self.st["sent"] = {}
        self.st["prs"] = {k: {**e, "sha": ""} for k, e in self.st["prs"].items()
                          if e["step"] != "done" or self.now - e["atMs"] < 600_000}
        self.st["runs"] = {k: e for k, e in self.st["runs"].items() if e["step"] != "done"}

    # -------------------------------------------------------------- waiting runs

    def restart_waiting(self, before: int | None = None) -> list[dict[str, Any]]:
        """Start the runs that wait for Boat again (only the runs made `before` a time). Returns the runs that waited."""
        prs: dict[int, dict[str, Any]] = {}
        waiting = [(r, jobs) for r, jobs in self.boat_runs() if before is None or made_ms(r) < before]
        for run, jobs in waiting:
            ready = (not any(j.get("status") == "in_progress" for j in jobs)
                     and all(self.now - made_ms(j) >= MIN_WAIT_MS for j in jobs if waits_for_boat(j)))
            if run.get("event") not in PR_EVENTS:
                if ready:
                    self.attempt(f"run {run['id']}", lambda run=run: self.restart_run(run))
                continue
            try:
                pulls = self.pulls_of(run)
            except GhError as e:  # this run waits; the others go on
                self.failed(f"PR of run {run['id']}", e)
                continue
            found = [p for p in pulls if p["head"]["sha"] == run["head_sha"]]
            if pulls and not found and ready:  # an old commit: the new one has its own runs, which this one can block
                self.attempt(f"run {run['id']}", lambda run=run: self.cancel(run))
            for pr in found:
                g = prs.setdefault(pr["number"], {"pr": pr, "runs": [], "ready": run["head_sha"] not in self.working})
                g["runs"].append(run)
                g["ready"] = g["ready"] and ready
        for num, g in prs.items():
            if time.monotonic() >= self.end:
                print("time is up; the next run goes on")
                break
            if g["ready"]:  # a PR waits until none of its runs has a job that still works
                self.attempt(f"PR #{num}", lambda g=g: self.restart_pr(g["pr"], g["runs"]))
        return [r for r, _ in waiting]

    def boat_runs(self) -> list[tuple[dict[str, Any], list[dict[str, Any]]]]:
        """The runs with a job that waits for Boat. `working` gets the commits of all PR runs with a job that works (or that
        cannot be read), also of runs that do not wait for Boat: the new runs after a reopen cancel them."""
        self.working: set[str] = set()
        runs = {}
        for status in ("queued", "in_progress"):
            for r in self.gh.pages(f"actions/runs?status={status}&per_page=100", "workflow_runs"):
                runs[r["id"]] = r
        out = []
        for r in runs.values():
            try:
                jobs = self.gh.pages(f"actions/runs/{r['id']}/jobs?filter=latest&per_page=100", "jobs")
            except GhError as e:
                self.failed(f"jobs of run {r['id']}", e)
                self.working.add(r["head_sha"])
                continue
            if r.get("event") in PR_EVENTS and any(j.get("status") == "in_progress" for j in jobs):
                self.working.add(r["head_sha"])
            if any(waits_for_boat(j) for j in jobs):
                out.append((r, jobs))
        return out

    def pulls_of(self, run: dict[str, Any]) -> list[dict[str, Any]]:
        """The open PRs of this repo with the commit of the run (`pull_requests` is empty for a fork)."""
        nums = {p["number"] for p in run.get("pull_requests") or []
                if str((p.get("base") or {}).get("repo", {}).get("url") or "").lower().endswith(f"/repos/{REPO}".lower())}
        nums = nums or {p["number"] for p in self.gh.get(f"commits/{run['head_sha']}/pulls?per_page=100")}
        pulls = [self.gh.get(f"pulls/{n}") for n in sorted(nums)]
        return [p for p in pulls if p.get("state") == "open"]

    def cancel(self, run: dict[str, Any]) -> bool:
        """False when the run is not cancelled (409: it ended in the meantime, which is no error)."""
        try:
            self.gh.send("POST", f"actions/runs/{run['id']}/cancel")
        except GhError as e:
            if "HTTP 409" not in str(e):
                self.failed(f"cancel run {run['id']}", e)
            return False
        print(f"run {run['id']} cancelled")
        return True

    def cancelled(self, rid: int) -> bool | None:
        """Cancel the run; True also when an earlier try did it, False when the run ended by itself, None when not known
        yet (GitHub can take the cancel although its answer is an error)."""
        if self.cancel({"id": rid}):
            return True
        run = self.gh.get(f"actions/runs/{rid}")
        return run.get("conclusion") == "cancelled" if run.get("status") == "completed" else None

    def restart_pr(self, pr: dict[str, Any], runs: list[dict[str, Any]]) -> None:
        num, sha = str(pr["number"]), pr["head"]["sha"]
        old = self.st["prs"].get(num)
        if old and old["step"] != "done":
            return  # finish() works on it
        if old and old["sha"] == sha:
            fresh = [r for r in runs if made_ms(r) > old["atMs"]]
            for r in runs:
                if r not in fresh:
                    self.cancel(r)
            if fresh:
                self.alert(f"stuck-pr-{num}", f"PR #{num} of {REPO} started its CI again, but {fresh[0].get('name')} still "
                                              f"asks for a Boat runner. Its workflow does not use {VARIABLE}.")
            return
        entry = {"sha": sha, "step": "cancel", "atMs": self.now, "auto": pr.get("auto_merge"), "runs": [r["id"] for r in runs]}
        self.st["prs"][num] = entry
        self.save()
        self.finish_pr(num, entry)

    def finish_pr(self, num: str, e: dict[str, Any]) -> None:
        """cancel -> close -> reopen -> auto-merge on again -> done. Every step can be repeated after a kill."""
        path = f"pulls/{num}"
        if e["step"] == "cancel":
            ended = [self.cancelled(rid) for rid in e["runs"]]
            if not any(ended):
                if None in ended:
                    return  # the next run asks again
                e["step"] = "done"  # all ended by themselves; a later run of this commit can start again
                del self.st["prs"][num]
                return
            pr = self.gh.get(path)
            if pr["state"] == "closed":  # by a person: this script did not close it yet
                e["step"] = "done"
                return
            e["auto"] = pr.get("auto_merge")  # a person can change it while the cancel is repeated
            e.update(step="close", atMs=self.now, tries=0)  # ci_restarting and the reopen get their full time from here
            self.save()
        pr = self.gh.get(path)
        if pr.get("merged_at") or (e["step"] == "auto" and pr["state"] == "closed"):  # closed by someone after our reopen
            e["step"] = "done"
            return
        if e["step"] == "close" and pr["state"] == "open" and e["sha"] and pr["head"]["sha"] != e["sha"]:
            e["step"] = "done"  # pushed since the cancel: the new commit has its own runs, which a reopen would cancel
            return
        # A PR that is closed here was closed by a killed try. (A person who closes it in these minutes must do it again.)
        if e["step"] == "close" and pr["state"] == "open":
            self.save()  # raises when the state cannot be written (for example a full disk): then the PR stays open
            self.gh.send("PATCH", path, {"state": "closed"})
        unsaved = None
        if e["step"] == "close":
            e["step"] = "reopen"
            try:
                self.save()
            except OSError as err:  # the PR is closed now: reopen it first
                unsaved = err
            pr = {**pr, "state": "closed"}
        if pr["state"] == "closed":
            pr = self.gh.send("PATCH", path, {"state": "open"})
            print(f"PR #{num} closed and reopened: new CI runs")
        if unsaved:
            raise unsaved
        if e.get("auto") and not pr.get("auto_merge"):
            e["step"] = "auto"
            self.save()
            self.gh.auto_merge(pr, e["auto"])
        e["step"] = "done"

    def restart_run(self, run: dict[str, Any]) -> None:
        rid = str(run["id"])
        old = self.st["runs"].get(rid)
        if old and old["step"] != "done":
            return
        if old and self.st.get("paidMs"):
            return  # it waits for a free Boat runner now
        if old:
            self.alert(f"stuck-run-{rid}", f"CI run {rid} ({run.get('name')}, {run.get('head_branch')}) of {REPO} started "
                                           f"again but still asks for a Boat runner. {run.get('html_url') or ''}".strip())
            return
        if not self.at_head(run):
            if self.replaced(run):
                self.cancel(run)
            return
        self.st["runs"][rid] = {"step": "rerun", "atMs": self.now, "attempt": run.get("run_attempt") or 1}
        self.save()
        self.cancel(run)

    def at_head(self, run: dict[str, Any]) -> bool:
        """False when the branch has a newer commit: a re-run of this run could deploy old code."""
        return self.head_of(run) == run["head_sha"]

    def head_of(self, run: dict[str, Any]) -> str:
        """The newest commit of the branch, "" when the branch is deleted."""
        try:
            return self.gh.get(f"commits/{quote(run['head_branch'])}")["sha"]
        except GhError as e:
            if re.search(r"HTTP 4(?:04|22)", str(e)):
                return ""
            raise

    def replaced(self, run: dict[str, Any]) -> bool:
        """True when the newest commit of the branch has a run of the same workflow (a path filter can prevent one)."""
        head = self.head_of(run)
        if not head:
            return False
        if any(r.get("workflow_id") == run.get("workflow_id")
               for r in self.gh.pages(f"actions/runs?head_sha={head}&per_page=100", "workflow_runs")):
            return True
        self.alert(f"old-run-{run['id']}", f"CI run {run['id']} ({run.get('name')}, {run.get('head_branch')}) of {REPO} is of "
                                           "an older commit and does not run, and the newest commit has no run of this "
                                           f"workflow. Start it by hand when it is needed. {run.get('html_url') or ''}".strip())
        return False

    def finish_run(self, rid: str, e: dict[str, Any]) -> None:
        run = self.gh.get(f"actions/runs/{rid}")
        if (run.get("run_attempt") or 1) > e["attempt"]:  # started again; only the answer was lost
            e["step"] = "done"
            return
        if run.get("status") != "completed":
            self.cancel(run)
            return
        if run.get("conclusion") == "cancelled":
            if self.at_head(run):  # a push can come between the cancel and this run
                self.gh.send("POST", f"actions/runs/{rid}/rerun")
                print(f"run {rid} started again")
            else:
                self.replaced(run)
        e["step"] = "done"

    def finish(self) -> None:
        """The rest of an earlier run: closed PRs and cancelled runs that did not start again yet."""
        for kind, step in (("prs", self.finish_pr), ("runs", self.finish_run)):
            for key, e in list(self.st[kind].items()):
                if e["step"] == "done":
                    continue
                e["tries"] = int(e.get("tries") or 0) + 1
                self.attempt(f"{kind} {key}", lambda: step(key, e))
                closed = kind == "prs" and e["step"] != "cancel"
                if e["step"] != "done" and (closed or e["tries"] >= 3):
                    what = (f"The CI of PR #{key} of {REPO} could not be cancelled, so it does not start again yet. "
                            f"https://github.com/{REPO}/pull/{key}" if kind == "prs" and not closed else
                            f"PR #{key} of {REPO} could not be reopened (or its auto-merge is off) after its CI moved to the "
                            f"rig. https://github.com/{REPO}/pull/{key}" if kind == "prs" else
                            f"CI run {key} of {REPO} was cancelled but does not start again yet. "
                            f"https://github.com/{REPO}/actions/runs/{key}")
                    self.alert(f"{'open' if closed else 'cancel'}-{key}", what)
                if e["tries"] >= MAX_TRIES:
                    if kind == "prs" and e["step"] == "cancel":
                        del self.st["prs"][key]  # nothing changed on the PR yet: a run that still waits starts a new try
                    e["step"] = "done"
                self.save()


def made_ms(x: dict[str, Any]) -> int:
    return mc_boat.parse_iso_ms(x.get("created_at")) or 0


def waits_for_boat(job: dict[str, Any]) -> bool:
    return job.get("status") == "queued" and any(BOAT_LABEL.match(str(x)) for x in job.get("labels") or [])


# ------------------------------------------------------------------ state and start

def state_path(state_dir: str) -> str:
    return os.path.join(state_dir, "ci-fallback.json")


def load_state(state_dir: str) -> dict[str, Any]:
    try:
        with open(state_path(state_dir), encoding="utf-8") as f:
            st = json.load(f)
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state_dir: str, st: dict[str, Any]) -> None:
    """Raises on a write error: without a saved state no PR may be closed."""
    tmp = f"{state_path(state_dir)}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(st, f, indent=1, sort_keys=True)
    os.replace(tmp, state_path(state_dir))


def is_off(state_dir: str) -> bool:
    return os.path.exists(os.path.join(state_dir, "ci-fallback.off"))


def has_work(state_dir: str, now: int) -> bool:
    """Cheap check without network, for each mc-autogrind run."""
    st = load_state(state_dir)
    if st.get("alerts") or any(e.get("step") != "done" for k in ("prs", "runs") for e in (st.get(k) or {}).values()):
        return True
    if is_off(state_dir):
        return False
    return bool(st.get("active") or billing_flag_ms(state_dir)) or check_due(st, state_dir, now)


def kick(state_dir: str, *, dry_run: bool = False, now: int | None = None, runner: Any = None) -> bool:
    """Called by mc-autogrind each tick: start `run` as its own user unit (GitHub can be slower than the tick allows).
    The fixed unit name keeps it to one run."""
    if not has_work(state_dir, int(time.time() * 1000) if now is None else now):
        return False
    if not dry_run:
        (runner or subprocess.run)(
            ["systemd-run", "--user", "--collect", "--quiet", f"--unit={UNIT}", "--property=RuntimeMaxSec=600",
             f"--setenv=PATH={SYSTEM_PATH}", "/usr/bin/python3", os.path.join(HERE, "mc_ci_fallback.py"), "run"],
            capture_output=True, text=True, timeout=30)
    return True


def post_alert(text: str) -> bool:
    try:
        req = urllib.request.Request(POST_URL, data=json.dumps({"channel": "omp-alerts", "text": f"🚦 {text}"}).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=10):
            return True
    except (OSError, ValueError):
        return False


def run(state_dir: str, *, gh: GitHub | None = None, now: int | None = None, fetch: Any = None, post: Any = None) -> int:
    os.makedirs(state_dir, exist_ok=True)
    with open(state_path(state_dir) + ".lock", "w") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            print("another run is active")
            return 0
        now = int(time.time() * 1000) if now is None else now
        st = load_state(state_dir)
        st["repo"] = REPO

        def save() -> None:
            save_state(state_dir, st)

        info = (fetch or mc_boat.fetch_boat_billing)()  # always a new answer: a flag or a cache can be old
        empty = no_paid_time(info, now)
        job = Run(gh or GitHub(), st, now=now, save=save)
        if info:
            st.update(billing=info, checkedMs=now, noAnswer=0)
            st["sent"].pop("billing", None)
        else:
            st["noAnswer"] = int(st.get("noAnswer") or 0) + 1
            if billing_flag_ms(state_dir) > int(st.get("checkedMs") or 0):
                empty = True  # Boat was closed for billing after the last answer
            print(f"Boat gave no billing answer; no paid time: {empty}", file=sys.stderr)
            if st["noAnswer"] >= 12:  # about an hour
                job.alert("billing", f"`boat billing --json` gives no answer, so the CI of {REPO} cannot move between Boat "
                                     f"and the rig by itself. Log: journalctl --user -u {UNIT}.")
        job.reconcile(empty, on=not is_off(state_dir))
        for key, text in list(st["alerts"].items()):
            if (post or post_alert)(text):
                del st["alerts"][key]
        save()
    return 0


def status(state_dir: str) -> int:
    gh, now, st = GitHub(), int(time.time() * 1000), load_state(state_dir)
    waiting = Run(gh, dict(st), now=now, save=lambda: None).boat_runs()
    print(json.dumps({"off": is_off(state_dir), "noPaidTime": no_paid_time(mc_boat.fetch_boat_billing(), now),
                      VARIABLE: gh.variable(), "createdByThisScript": bool(st.get("mine")),
                      "runsWaitingForBoat": [r.get("html_url") for r, _ in waiting],
                      "unfinished": {k: [i for i, e in (st.get(k) or {}).items() if e.get("step") != "done"]
                                     for k in ("prs", "runs")}}, indent=1))
    return 0


if __name__ == "__main__":
    if sys.argv[1:] == ["run"]:
        sys.exit(run(mc_boat.STATE))
    if sys.argv[1:] == ["status"]:
        sys.exit(status(mc_boat.STATE))
    print(__doc__, file=sys.stderr)
    sys.exit(2)
