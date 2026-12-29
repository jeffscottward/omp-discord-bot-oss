"""PR lifecycle guard (card pr-lifecycle-guard, owner hard rule 2026-11-25).

Owner: "This should never happen again where it gets stuck in a bad state. Make that a hard rule that you should always
be watching pull requests through their entire life cycle and verify that that change has been made successfully."
Source: https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001115684864

Incidents: vertex-research-public PR #411 stayed open and CONFLICTING for 2+ days (its card was blocked, the blocker
went done, nothing resumed it); orphan-pr-...-411 and -407 were set done while their PRs stayed open; PRs #410/#420/...
got many "Finish PR" runs and no merge.

mc-prwatch calls tick() (every MC_PRGUARD_EVERY_S, default 10 min; `mc-prwatch --guard` forces one). Deterministic,
no LLM. One tick:
  1. inventory(): every PR/MR of an owner repo linked from any card: field `l` (any state), `src`/`q`/`n`/`t` of cards
     that are not done, and the card's receipt (summary + evidence, last MC_PRGUARD_DAYS days, any result).
  2. open_prs(): one `gh pr list --state open` per GitHub repo, one API call per rig GitLab project. A linked PR that is
     not in its repo's open list is merged or closed. A repo whose lookup fails is unknown this tick (no action).
  3. classify(): the first owner class that fits: held (hold.json), live (live job), question (owner question or owner
     card), stopped (⏹️ Stopped/Paused), live again (a card that is not planned/backlog with a claim, beat or status of
     the last 30 min: card_active), ci-wait (mc-spawn ci_watch still owns the CI wait), blocker (a blockedBy card
     that is itself worked on or waits on a person, or an outside wait), time-gate (`until` in the future), queued
     (planned/backlog), else none; tick() shows an episode in its run-cap hold as escalated.
  4. plan_action() for class none (and queued, for the run cap only): run cap (MC_PRGUARD_MAX_RUNS heal runs without a
     merge -> escalate: linked cards get `until` = now + MC_PRGUARD_HOLD_S (24 h; mc-autogrind's time gate), one alert;
     after the hold one more run, then the next hold), else resume the newest linked card that is not done and not
     queued (planned + priority p0), else reopen or create the
     canonical follow-up card orphan-pr-<repo>-<n> (planned + priority p0). At most MC_PRGUARD_MAX_ACTS per tick;
     one action per PR per MC_PRGUARD_COOLDOWN_S. The guard never starts a job: mc-autogrind starts planned cards and
     applies its own skip rules (trading orders, arming, risk gates).
  5. Outputs: prguard-tick.log (overwritten: one line per open card-linked PR), prguard.log (append: actions, alerts,
     recoveries), prguard.json (snapshot, read by mc-autoclear R17), state file (episodes: heal time, alert, escalation).
     One #omp-alerts line when an episode first needs an action, one at escalation, one recovery line at merge/close.
close_refusal() is the close guard that `mc set <id> done` and `mc receipt <id> done` use.
Env (tests): MC_PRGUARD_GH (fixture JSON {"owner/repo" or "gitlab:owner/repo": [pr, ...] | "error"}), MC_PRGUARD_STATE,
MC_PRGUARD_SPAWNLOG, MC_PRGUARD_CI_LEDGER, MC_PRGUARD_POST_URL (off = no post), MC_PRWATCH_RUNNING, MC_ITEMS, MC_BIN.
"""
import hashlib
import html
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import textwrap
import time
import zlib

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_gates  # noqa: E402
import mc_orphans as O  # noqa: E402
import mc_pr_harness  # noqa: E402
import mc_pr_owners  # noqa: E402
import mc_retarget  # noqa: E402
import mc_status_msg  # noqa: E402
import mc_steps  # noqa: E402
EVERY_S = float(os.environ.get("MC_PRGUARD_EVERY_S") or 600)
DAYS = float(os.environ.get("MC_PRGUARD_DAYS") or os.environ.get("MC_ORPHAN_DAYS") or 21)  # receipt window (= mc-orphanheal)
MAX_ACTS = int(os.environ.get("MC_PRGUARD_MAX_ACTS") or 5)
MAX_RUNS = int(os.environ.get("MC_PRGUARD_MAX_RUNS") or 3)
MAX_INFRA_RUNS = int(os.environ.get("MC_PRGUARD_MAX_INFRA_RUNS") or 5)
INFRA_WINDOW_MS = int(os.environ.get("MC_PRGUARD_INFRA_WINDOW_MS") or 600_000)
HOLD_S = float(os.environ.get("MC_PRGUARD_HOLD_S") or 86400)  # run cap: linked cards are held this long (field until)
# Authors whose PRs a job may finish: the accounts in MC_PR_OWNERS plus MC_PRGUARD_AUTHORS. Others need the owner.
AUTHORS = {a.strip().lower() for a in [*mc_pr_owners.authors(), *(os.environ.get("MC_PRGUARD_AUTHORS") or "").split(",")] if a.strip()}
COOLDOWN_S = float(os.environ.get("MC_PRGUARD_COOLDOWN_S") or 1800)
CI_MAX_AGE_S = 7 * 86400  # mc-spawn ci_watch ignores older CI-wait receipts (MC_SPAWN_CI_MAX_AGE_S)
CI_GRACE_S = 1800  # a CI wait that ci_watch ended this recently still owns the PR (its resume is queued)
BUDGET_S = float(os.environ.get("MC_PRGUARD_BUDGET_S") or 50)
GH_TIMEOUT = float(os.environ.get("MC_PRGUARD_GH_TIMEOUT") or 30)
HOME = os.path.expanduser("~")
STATE = os.environ.get("MC_PRGUARD_STATE") or os.path.join(HOME, ".cache/mc-prguard/state.json")
SPAWNLOG = os.environ.get("MC_PRGUARD_SPAWNLOG") or os.path.join(HOME, ".local/state/mc-spawn/mc-spawn.log")
CI_LEDGER = os.environ.get("MC_PRGUARD_CI_LEDGER") or os.path.join(HOME, ".local/state/mc-spawn/ci-wait.json")
OUTCOMES = (os.environ.get("MC_PRGUARD_OUTCOMES") or os.environ.get("MC_OUTCOMES")
            or os.path.join(HOME, ".local/state/mc/outcomes.jsonl"))
ASK_CHANNEL = os.environ.get("MC_PRGUARD_ASK_CHANNEL") or "1450000000054525952"
PANE_RE = re.compile(r"^w[A-Za-z0-9]+:p[A-Za-z0-9]+$")
MSG_URL_RE = re.compile(r"^https://discord\.com/channels/\d+/\d+/\d+$")
ANSWERED_RE = re.compile(r"📨\s*answered(?:\s+\d{1,2}:\d{2})?\s*:\s*([^\n|⏪]+)", re.I)
R2_ANSWERED_RE = re.compile(r"Owner answered \d+:\s*([^\n|⏪]+?)(?=\. (?:Queued|working: \S+)\.|\.?\s*(?:[\n|⏪]|$))", re.I)  # his whole answer
ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
XML_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
INFRA_SETUP_ERROR_RE = re.compile(
    r"(?:Boat worker error|repo setup failed|ssh command exited with status[^.\n]*128|exit status:\s*128|"
    r"failed injecting (?:Antigravity|GitHub|Claude) auth|missing Boat (?:Antigravity|GitHub|Claude) auth|"
    r"(?:fm|mc) bridge (?:config|shim) install failed|sandbox (?:boot|start|create|ssh|setup) failed|"
    r"OMP did not start in pane|host (?:fm|mc) binary not executable)",
    re.I,
)
CI_WAIT = re.compile(r"waiting on CI", re.I)  # same words as mc-spawn CI_WAIT
STOPPED = re.compile(r"^\s*⏹️ (?:Stopped|Paused)\b")
GH_LIST = "number,url,title,author,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,createdAt"
CHECK_FAIL = {"FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"}
OWNED = ("held", "live", "question", "stopped", "ci-wait", "blocker", "time-gate", "queued", "escalated")
# Workflows where the newest run on the head decides (card safo-review-sha-ci-mr): they run only on pull_request and
# read the PR body, so a body edit starts a new run and older runs of any result are superseded. Same list in
# scripts/mc-spawn (NEWEST_RUN_WINS).
NEWEST_RUN_WINS = {"review-freshness"}
RUN_ID_RE = re.compile(r"/actions/runs/(\d+)(?:/|$)")


def _superseded(checks):
    """Check runs of an older run (by run id in detailsUrl) when a newer run of the same workflow exists: each older run of
    a NEWEST_RUN_WINS workflow, and for the others a run with a cancelled check (a close and reopen of the PR leaves one,
    card gr-ci-boat-wallet-fallback). Same rule as current_checks in scripts/mc_spawn_queue.py."""
    runs = {}
    for c in checks:
        m = RUN_ID_RE.search(str(c.get("detailsUrl") or "")) if c.get("workflowName") else None
        if m:
            runs.setdefault(c["workflowName"], {}).setdefault(int(m.group(1)), []).append(c)
    return {id(c) for wf, by_run in runs.items() for rid, cs in by_run.items()
            if rid != max(by_run) and (wf in NEWEST_RUN_WINS
                                       or any(str(x.get("conclusion") or "").upper() == "CANCELLED" for x in cs))
            for c in cs}


def pr_tier(d):
    """(state, detail) of an OPEN GitHub PR, in watch-pr's blocker order: conflicts, failing checks, review gates,
    draft, running checks, then ready. Review threads are not read (they need GraphQL). Also used by mc-prwatch."""
    checks = [c for c in (d.get("statusCheckRollup") or []) if isinstance(c, dict)]
    old = _superseded(checks)
    checks = [c for c in checks if id(c) not in old]
    fail = pend = 0
    for c in checks:
        if c.get("__typename") == "StatusContext" or ("state" in c and "conclusion" not in c):
            st = str(c.get("state") or "").upper()
            fail += st in CHECK_FAIL
            pend += st in ("PENDING", "EXPECTED")
        elif str(c.get("status") or "").upper() != "COMPLETED":
            pend += 1
        else:
            fail += str(c.get("conclusion") or "").upper() in CHECK_FAIL
    n = len(checks)
    if d.get("mergeable") == "CONFLICTING" or d.get("mergeStateStatus") == "DIRTY":
        return "conflicts", ""
    if fail:
        return "ci-failing", f"{fail} of {n} checks"
    if d.get("reviewDecision") == "CHANGES_REQUESTED":
        return "changes-requested", ""
    if d.get("isDraft"):
        return "draft", ""
    if pend:
        return "ci-pending", f"{pend} of {n} checks"
    if d.get("reviewDecision") == "REVIEW_REQUIRED":
        return "review-required", ""
    if not n:  # repos migrated to the rig GitLab have GitHub Actions off: no checks is not "ready"
        return "no-ci", ""
    return "ready", f"{n} check{'s' if n != 1 else ''} green"


def gitlab_tier(mr):
    """(state, detail) of an opened rig GitLab MR from its list fields (detailed_merge_status)."""
    dms = str(mr.get("detailed_merge_status") or "")
    if mr.get("has_conflicts") or dms in ("conflict", "need_rebase"):
        return "conflicts", dms if dms == "need_rebase" else ""
    if dms == "ci_must_pass":
        return "ci-failing", "pipeline must pass"
    if mr.get("draft") or mr.get("work_in_progress") or dms == "draft_status":
        return "draft", ""
    if dms == "ci_still_running":
        return "ci-pending", ""
    if dms in ("not_approved", "discussions_not_resolved", "requested_changes"):
        return "review-required", dms
    return "ready", dms


# ---------- inventory ----------

def _keys(text):
    """[(repo key, num, url)] of owner-repo PRs/MRs in text (gitlab.com is never checked)."""
    out = []
    for m in O.PR_URL.finditer(str(text or "")):
        rk = O._repo_key(m.group(1), m.group(2))
        if rk.startswith("gitlabcom:") or not O.own_repo(rk):
            continue
        key = (rk, m.group(4))
        if key not in [(a, b) for a, b, _ in out]:
            out.append((rk, m.group(4), O.pr_url(rk, m.group(4))))
    return out


def receipt_of(mcdir, cid):
    try:
        with open(os.path.join(mcdir, "receipts", f"{cid}.json")) as f:
            rc = json.load(f)
        return rc if isinstance(rc, dict) else {}
    except (OSError, ValueError):
        return {}


def inventory(items, mcdir, now_ms, days=DAYS):
    """{(repo key, num): {"url": url, "cards": {card id: [sources]}}} for every owner-repo PR linked from a card."""
    inv = {}

    def add(rk, num, url, cid, src):
        e = inv.setdefault((rk, num), {"url": url, "cards": {}})
        srcs = e["cards"].setdefault(cid, [])
        if src not in srcs:
            srcs.append(src)

    for it in items:
        cid = it.get("id")
        if not cid:
            continue
        fields = ("l",) if it.get("s") == "done" else ("l", "src", "q", "n", "t")
        for k in fields:
            for rk, num, url in _keys(it.get(k)):
                add(rk, num, url, cid, k)
        rc = receipt_of(mcdir, cid)
        if rc and now_ms - float(rc.get("tsMs") or 0) <= days * 86400e3:
            if rc.get("result") == "done":
                # A done receipt cites PRs for context too: only the ones it says are still open/pending (mc_orphans).
                for rk, num in O.promised_prs(rc.get("summary"), rc.get("evidence")):
                    if not rk.startswith("gitlabcom:") and O.own_repo(rk):
                        add(rk, num, O.pr_url(rk, num), cid, "receipt:done")
            else:
                # A blocked/failed receipt names the job's unfinished PR ("PR #411 merged with origin/main" = base merged
                # into the branch, so promise words cannot decide it): every own-repo PR URL in it counts.
                text = " ".join([str(rc.get("summary") or "")] + [str(x) for x in (rc.get("evidence") or [])])
                for rk, num, url in _keys(text):
                    add(rk, num, url, cid, f"receipt:{rc.get('result')}")
    return inv


# ---------- open PR lists ----------

def _fixture():
    fx = os.environ.get("MC_PRGUARD_GH")
    if not fx:
        return None
    with open(fx) as f:
        return json.load(f)


def _norm_gh(d):
    tier, detail = pr_tier(d)
    checks = [c for c in (d.get("statusCheckRollup") or []) if isinstance(c, dict)]
    old = _superseded(checks)
    n_checks = sum(1 for c in checks if id(c) not in old)
    return {"num": str(d.get("number")), "title": d.get("title") or "", "createdAt": d.get("createdAt") or "",
            "tier": tier, "detail": detail, "author": ((d.get("author") or {}).get("login") or ""),
            "checkCount": n_checks}


def _norm_gl(mr):
    tier, detail = gitlab_tier(mr)
    return {"num": str(mr.get("iid")), "title": mr.get("title") or "", "createdAt": mr.get("created_at") or "",
            "tier": tier, "detail": detail, "author": ((mr.get("author") or {}).get("username") or "")}


def open_prs(rk, timeout=GH_TIMEOUT):
    """{num: pr} of the repo's open PRs/MRs, or None when the lookup failed (state unknown)."""
    fx = _fixture()
    if fx is not None:
        v = fx.get(rk, [])
        if v == "error":
            return None
        return {p["num"]: p for p in ((_norm_gl(x) if rk.startswith("gitlab:") else _norm_gh(x)) for x in v)}
    if rk.startswith("gitlab:"):
        import urllib.parse
        import urllib.request
        try:
            tok = open(os.path.join(HOME, ".config/gitlab-rig/token")).read().strip()
            u = f"{O.GITLAB_API}/projects/{urllib.parse.quote(rk[7:], safe='')}/merge_requests?state=opened&per_page=100"
            with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
                data = json.load(r)
        except Exception:
            return None
        if not isinstance(data, list) or len(data) >= 100:  # a full page may hide more: unknown, not "closed"
            return None
        return {p["num"]: p for p in map(_norm_gl, data)}
    try:
        r = subprocess.run(["gh", "pr", "list", "-R", rk, "--state", "open", "--limit", "200", "--json", GH_LIST],
                           capture_output=True, text=True, timeout=timeout)
        data = json.loads(r.stdout) if r.returncode == 0 else None
    except (subprocess.TimeoutExpired, OSError, ValueError):
        data = None
    if not isinstance(data, list) or len(data) >= 200:  # a full page may hide more open PRs: unknown, not "closed"
        return None
    return {p["num"]: p for p in map(_norm_gh, data)}


# ---------- owner classes ----------

def load_running(path):
    """running.json, or None when missing or older than 5 min (job state unknown: no card counts as ownerless)."""
    try:
        rj = json.load(open(path))
        from datetime import datetime, timezone
        if (datetime.now(timezone.utc) - datetime.fromisoformat(rj["generated"])).total_seconds() > 300:
            return None
        return rj
    except Exception:
        return None


def job_live(item, rj):
    """True when the card's `job` matches a working Herdr job (rj None = unknown -> True). No job -> False."""
    if item.get("s") == "running":
        return True  # Boat/sandbox jobs are not in running.json; mc-autoclear R5/R8 move an ended running card to partial
    jobs = [x.strip() for x in re.split(r"[,\n]", str(item.get("job") or "")) if x.strip()]
    if not jobs:
        return False
    if any(re.search(r"\.(timer|service)$|^remotevps:", x) for x in jobs):
        return True
    if rj is None:
        return True
    for j in rj.get("jobs", []):
        if j.get("status") not in ("working", "busy", "running"):
            continue
        keys = [str(j.get(k) or "") for k in ("id", "tab", "tabLabel", "code", "title")]
        if any(x == k or (len(x) > 3 and x in k) for x in jobs for k in keys if k):
            return True
    return False


def card_active(item, ctx):
    """True when the card has a recent claim, beat or status: a Discord run without a `job` pane still owns its work."""
    import mc_coord
    return mc_coord.card_active(os.path.join(ctx["mcdir"], "items.json"), item, int(ctx["now"] * 1000))


def _links(raw):
    return [str(x).strip() for x in (raw if isinstance(raw, list) else re.split(r"[,\s]+", str(raw or ""))) if str(x).strip()]


def _truthy(v):
    return v is True or str(v).strip().lower() in ("1", "true", "yes")


NONCARD = re.compile(r"(?i)^(ext|time|ci|job|unit|agent|pane):|\.(timer|service)$")  # outside waits (mc-autoclear NONCARD)


def blocker_owned(b, ctx):
    """True when a blockedBy card is itself worked on or waits on a person: live job, recent sign of life, planned/backlog (autogrind starts
    it), running, or an owner state with a question/action. A done, missing or ownerless partial blocker owns nothing."""
    if not b or b.get("s") in (None, "done"):
        return False
    if job_live(b, ctx["rj"]) or b.get("s") in ("planned", "backlog", "running") or card_active(b, ctx):
        return True
    return b.get("s") in ("waiting", "open", "blocked") and bool(b.get("q") or str(b.get("action") or "").strip())


# mc-autoclear ACT_Q only: ACT_SRC ("Read the linked message ...") marks a real owner question in src (R11 --src).
R16_ACTIONS = ("Answer the open question menu (link)",)


def stale_action(c, ctx):
    """True for mc-autoclear R16's generated owner step on a card with no question link whose blockedBy cards are all
    done (owner rule 2026-11-25: stale owner actions are cleared; incident card openbb-iv-history-caveat)."""
    bb = _links(c.get("blockedBy"))
    return (str(c.get("action") or "").strip() in R16_ACTIONS and not c.get("q") and bool(bb)
            and all((ctx["byId"].get(b) or {}).get("s") == "done" for b in bb))


def classify(cards, ctx, menu=None):
    """(class, detail) for an open PR from its linked cards (dicts). ctx: byId, held, rj, mcdir, ci, now.
    menu (card prguard-harness-gate): the open owner menu for this PR in the bot's record. The PR is the owner's then, also when another
    tool cleared the `q` of the card."""
    nd = [c for c in cards if c.get("s") != "done"]
    for c in cards:
        if c.get("id") in ctx["held"]:
            return "held", c["id"]
    for c in nd:
        if job_live(c, ctx["rj"]):
            return "live", c["id"]
    for c in nd:
        # mc-autogrind never starts a card with q, action or owner (an owner step): such a card is the owner's,
        # whatever its state, and a resume would only park it as "queued" forever.
        if c.get("q") or (str(c.get("action") or "").strip() and not stale_action(c, ctx)) or _truthy(c.get("owner")):
            return "question", c["id"]
    if menu:
        return "question", f"menu {menu.get('setId')}" + (f" of {menu['card']}" if menu.get("card") else "")
    for c in nd:
        if STOPPED.search(str(c.get("n") or "")):
            return "stopped", c["id"]
    for c in nd:  # after the owner states: a paused card or an open question keeps its own class
        # A queued card stays "queued": its status can be from a crashed job, and "live" would skip the run cap.
        if c.get("s") not in ("planned", "backlog") and card_active(c, ctx):
            return "live", c["id"]
    for c in nd:
        rc = receipt_of(ctx["mcdir"], c["id"])
        ts = int(rc.get("tsMs") or 0)
        led = ctx["ci"].get(f"{c['id']}:{ts}") or {}
        # Card ci-watch-respect-blockedby: ci_watch holds the card until its blockers are done, then waits for the new CI,
        # at any age of the receipt. `planned` here would let mc-autogrind start it while that CI runs.
        # A CI that ci_watch cannot read (one alert sent) follows the usual rules below.
        if led.get("held") or (led.get("heldAt") and not (led.get("ciDone") or led.get("cannot") or (led.get("stuck") and led.get("alertedStuck")))):
            return "ci-wait", c["id"]
        if rc.get("result") == "blocked" and CI_WAIT.search(str(rc.get("summary") or "")) and c.get("s") != "backlog" \
                and ts and ctx["now"] * 1000 - ts < CI_MAX_AGE_S * 1000:
            led = ctx["ci"].get(f"{c['id']}:{ts}")
            if led is None:  # ci_watch (mc-spawn spawnq, every tick) has not seen it yet: owned for a short grace
                if ctx["now"] * 1000 - ts < CI_GRACE_S * 1000:
                    return "ci-wait", f"{c['id']} (new)"
                continue
            if led.get("cannot"):
                continue  # ci_watch cannot watch it: nobody resumes this card
            done_ms = int(led.get("ciDone") or 0)
            if not done_ms or ctx["now"] * 1000 - done_ms < CI_GRACE_S * 1000:
                return "ci-wait", c["id"]
    for c in nd:
        owned_bb = [b for b in _links(c.get("blockedBy")) if NONCARD.search(b) or blocker_owned(ctx["byId"].get(b), ctx)]
        if owned_bb:
            return "blocker", f"{c['id']} waits on {','.join(owned_bb)}"
    for c in nd:
        try:
            import mc_gates
            if mc_gates.until_active(c, ctx["now"]):
                return "time-gate", f"{c['id']} until {c.get('until')}"
        except Exception:
            pass
    for c in nd:
        if c.get("s") in ("planned", "backlog"):
            return "queued", c["id"]
    return "none", ""


# ---------- runs and actions ----------

SPAWN_LINE = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) spawned .*? card (\S+)")
SPAWN_LINE_PANE = re.compile(r"^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) spawned .*?(?:\bpane (\S+).*?)?\bcard (\S+)")


def spawn_starts_detailed(path=SPAWNLOG):
    """[(card id, epoch ms, pane or '')] of every job start in mc-spawn.log."""
    out = []
    try:
        with open(path, errors="replace") as f:
            for line in f:
                m = SPAWN_LINE_PANE.match(line)
                if m:
                    ts_ms = int(time.mktime(time.strptime(m.group(1), "%Y-%m-%d %H:%M:%S")) * 1000)
                    out.append((m.group(3), ts_ms, m.group(2) or ""))
    except OSError:
        pass
    return out


def spawn_starts(path=SPAWNLOG):
    """[(card id, epoch ms)] of every job start in mc-spawn.log."""
    return [(c, t) for c, t, _p in spawn_starts_detailed(path)]


def _iso_ms(s):
    try:
        from datetime import datetime
        return int(datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp() * 1000)
    except (ValueError, TypeError):
        return 0


def _parse_ts_ms(v):
    """Defensively parse an epoch-ms int/digit string or ISO timestamp into epoch ms (0 on invalid)."""
    if v is None or v == "":
        return 0
    if isinstance(v, (int, float)):
        return int(v) if v > 0 else 0
    s = str(v).strip()
    if s.isdigit():
        return int(s)
    return _iso_ms(s)


def is_infra_setup_error(summary):
    """True when a failed receipt summary names a transient Boat/infra setup error (never a PR-conflict failure)."""
    return bool(INFRA_SETUP_ERROR_RE.search(str(summary or "")))


def load_infra_outcomes(path=None):
    """List of zero-session failed Boat outcome records from outcomes.jsonl (primary deterministic infra-crash signal)."""
    p = path if path is not None else (os.environ.get("MC_PRGUARD_OUTCOMES") or os.environ.get("MC_OUTCOMES") or OUTCOMES)
    out = []
    try:
        with open(p, errors="replace") as f:
            for line in f:
                if '"boat"' not in line or '"failed"' not in line:
                    continue
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if (isinstance(rec, dict) and rec.get("result") == "failed" and rec.get("host") == "boat"
                        and int(rec.get("sessions") or 0) == 0 and not rec.get("session") and not rec.get("model")):
                    out.append(rec)
    except OSError:
        pass
    return out


def _norm_start(item):
    return (item[0], item[1], item[2] if len(item) > 2 else "")


def counted_starts(key, cids, created_ms, starts, ep):
    """[(card, ms)] of the starts in this episode's counting window."""
    cid0 = O.card_id(key[0], key[1])
    base = max(created_ms, int(ep.get("runsFrom") or 0))  # runsFrom: the last run-cap hold/answer reset
    first = max(int(ep.get("firstHeal") or 0), int(ep.get("runsFrom") or 0)) if ep.get("firstHeal") else 0
    out = []
    for item in starts:
        c, t, _p = _norm_start(item)
        if (c == cid0 and t >= base) or (first and c != cid0 and c in cids and t >= first):
            out.append((c, t))
    return out


def partition_starts(key, cids, created_ms, starts, ep, mcdir="", outcomes=()):
    """Split episode starts into (heal_starts, infra_starts, newly_observed_infra) where each entry is (card, ms, pane).
    Transient Boat/infra setup failures (zero-session Boat outcomes, INFRA_SETUP_ERROR_RE receipts, or remembered
    ep['infraStarts']) are excluded from heal_starts so they retry cleanly instead of tripping the PR-conflict run cap."""
    cid0 = O.card_id(key[0], key[1])
    base = max(created_ms, int(ep.get("runsFrom") or 0))
    first = max(int(ep.get("firstHeal") or 0), int(ep.get("runsFrom") or 0)) if ep.get("firstHeal") else 0
    window = []
    for item in starts:
        c, t, p = _norm_start(item)
        if (c == cid0 and t >= base) or (first and c != cid0 and c in cids and t >= first):
            window.append((c, t, p))
    if not window:
        return [], [], []
    by_card_times = {}
    for c, t, _p in window:
        by_card_times.setdefault(c, []).append(t)
    for ts in by_card_times.values():
        ts.sort()
    remembered = {(str(x[0]), int(x[1])) for x in (ep.get("infraStarts") or [])
                  if isinstance(x, (list, tuple)) and len(x) >= 2 and int(x[1]) >= base}
    outcomes_by_card = {}
    for rec in outcomes or ():
        outcomes_by_card.setdefault(rec.get("card"), []).append(rec)
    receipts_cache = {}
    heal, infra, observed = [], [], []
    for c, t, pane in window:
        nxt = next((x for x in by_card_times[c] if x > t), None)
        is_inf = (c, t) in remembered
        if not is_inf:
            for rec in outcomes_by_card.get(c, ()):
                ots = _parse_ts_ms(rec.get("tsMs") or rec.get("ts"))
                rpane = str(rec.get("pane") or "")
                if pane and rpane and rpane == pane and t - 5_000 <= ots <= t + INFRA_WINDOW_MS:
                    is_inf = True
                    break
                if not (pane and rpane and rpane != pane) and ots and 0 <= ots - t <= INFRA_WINDOW_MS and (nxt is None or ots < nxt):
                    is_inf = True
                    break
        if not is_inf and mcdir:
            if c not in receipts_cache:
                receipts_cache[c] = receipt_of(mcdir, c)
            rc = receipts_cache[c]
            if rc and rc.get("result") == "failed" and is_infra_setup_error(rc.get("summary")):
                rts = _parse_ts_ms(rc.get("tsMs") or rc.get("ts"))
                rpane = str(rc.get("pane") or "")
                if pane and rpane and rpane == pane and (not rts or t - 5_000 <= rts <= t + INFRA_WINDOW_MS):
                    is_inf = True
                elif not (pane and rpane and rpane != pane) and rts and 0 <= rts - t <= INFRA_WINDOW_MS and (nxt is None or rts < nxt):
                    is_inf = True
        if is_inf:
            infra.append((c, t, pane))
            if (c, t) not in remembered:
                observed.append([c, t])
        else:
            heal.append((c, t, pane))
    return heal, infra, observed


def heal_runs(key, cids, created_ms, starts, ep, mcdir="", outcomes=()):
    """Real heal runs without a merge (excluding transient Boat/infra setup failures)."""
    heal, _infra, _obs = partition_starts(key, cids, created_ms, starts, ep, mcdir=mcdir, outcomes=outcomes)
    return len(heal)


def primary_card(key, url, cards):
    """The card to resume: not done and not already queued, its own PR first, then the canonical card, newest first."""
    cid0 = O.card_id(key[0], key[1])
    cand = [c for c in cards if c.get("s") not in ("done", "planned", "backlog")]
    own = lambda c: any(k == key[:2] for k in [(a, b) for a, b, _ in _keys(c.get("l"))])  # noqa: E731
    cand.sort(key=lambda c: (not own(c), c.get("id") != cid0, -int(str(c.get("cts") or 0) or 0)))
    return cand[0] if cand else None


def plan_action(key, pr, ent, cards, ctx, ep, starts, cls="none"):
    """(action, card id, why) for an open PR of class none (or queued: only the run cap applies there, so a planned
    "Finish PR" card that already failed MAX_RUNS times is not started again). action: escalate | resume | reopen |
    create | wait | - (nothing)."""
    now_ms = int(ctx["now"] * 1000)
    created_ms = _iso_ms(pr.get("createdAt"))
    heal_st, infra_st, obs_inf = partition_starts(
        key, set(ent["cards"]), created_ms, starts, ep,
        mcdir=ctx.get("mcdir") or "", outcomes=ctx.get("outcomes") or (),
    )
    runs, infra_runs = len(heal_st), len(infra_st)
    ctx.setdefault("runCounts", {})[key] = {"heal": runs, "infra": infra_runs, "observedInfra": obs_inf}
    prim = primary_card(key, ent["url"], cards)
    cid0 = O.card_id(key[0], key[1])
    cap = int(ep.get("cap") or MAX_RUNS)
    infra_cap = int(ep.get("infraCap") or MAX_INFRA_RUNS)
    if runs >= cap or infra_runs >= infra_cap:
        counted = {c for c, _t, _p in (heal_st if runs >= cap else infra_st)}
        ctx.setdefault("counted", {})[key] = counted
        esc_kind = "heal" if runs >= cap else "infra"
        ctx.setdefault("escalateKind", {})[key] = esc_kind
        queued = [c for c in cards if c.get("s") in ("planned", "backlog") and (c.get("id") in counted or c.get("id") == cid0
                                                                               or "l" in ent["cards"].get(c.get("id"), []))]
        target = (queued[0] if cls == "queued" and queued else prim or {}).get("id") or \
            next((c for c in counted if (ctx["byId"].get(c) or {}).get("s") not in (None, "done")), cid0)
        if esc_kind == "heal":
            why = f"{runs} heal runs ended without a merge"
            if infra_runs:
                why += f" ({infra_runs} infra setup failure{'s' if infra_runs != 1 else ''} excluded)"
        else:
            why = f"{infra_runs} Boat/infra setup failures ended before agent start (0 real heal merges)"
        return "escalate", target, why
    if cls != "none":
        return "-", "", ""
    author = str(pr.get("author") or "")
    if author and author.lower() not in AUTHORS:
        # A third-party PR (Dependabot, outside contributor) is never resumed or merged by a job without the owner:
        # its follow-up card is backlog + owner question (mc_orphans owner path), else it is only listed.
        if ctx["byId"].get(cid0) is None:
            return "create-owner", cid0, f"third-party PR by {author}: owner decision"
        return "-", "", f"third-party PR by {author}: owner decision"
    if ep.get("lastAct") and now_ms - int(ep["lastAct"]) < COOLDOWN_S * 1000:
        return "wait", ep.get("card") or "", f"cooldown after {ep.get('act')} {int((now_ms - int(ep['lastAct'])) / 60000)} min ago"
    if prim:
        return "resume", prim["id"], f"run {runs + 1}"
    canon = ctx["byId"].get(cid0)
    if canon is not None and _truthy(canon.get("owner")):
        return "reopen-owner", cid0, "owner-decision PR whose card was closed while the PR is open"
    if canon is not None:
        return "reopen", cid0, f"run {runs + 1}"
    return "create", cid0, "run 1"


def _mc(ctx, argv, auto=True):
    env = {**os.environ, "MC_BY": "mc-prguard"}
    if auto:
        env["MC_AUTO"] = "mc-prguard"
    else:
        env.pop("MC_AUTO", None)
    try:
        r = subprocess.run([ctx["mc"], *argv], env=env, capture_output=True, text=True, timeout=30)
        return r.returncode, (r.stdout + r.stderr).strip()
    except (subprocess.TimeoutExpired, OSError) as e:
        return 1, type(e).__name__


HOLD_MARK_S = mc_retarget.DEFAULT_BOAT_MR_HOLD_S


def _hold_dependents(cards, ctx, log):
    """While an owner menu is open for an open PR, no follow-up card stands for the PR, so cards that wait for its done card would start.
    The mark holds them for 15 min (mc_retarget.boat_mr_pending_blockers); each tick renews it until the menu ends or the PR is not open."""
    for c in cards:
        if c.get("s") == "done":
            rc, out = _mc(ctx, ["field", c["id"], "boatMrPending", "now"])
            if rc != 0:
                log(f"{c['id']}: hold for the cards that wait for it FAILED ({rc}): {out[:160]}")


def _post_url():
    return (os.environ.get("MC_PRGUARD_POST_URL") or os.environ.get("OMP_BOT_POST_URL")
            or f"http://127.0.0.1:{os.environ.get('OMP_BOT_HTTP_PORT') or 47821}/post")


def inject_conflict_guidance(task_path, url, num, repo, mcdir, log=print):
    """Idempotently insert/update preserving-work merge-conflict instructions in a card's task file under <mcdir>/tasks."""
    return O.inject_task_block(task_path, O.conflict_guidance_block(url, num, repo), O.CONFLICT_MARK_A, O.CONFLICT_MARK_B, mcdir, log=log)


def _plain_card_goal(card, pr, repo, num):
    """One plain-English sentence describing what the card does (2026-11-30 rule-match infographic rule)."""
    title = re.sub(r"\s+", " ", str((card or {}).get("t") or "")).strip()
    ptitle = re.sub(r"\s+", " ", str((pr or {}).get("title") or "")).strip()
    label = title or ptitle or f"finish PR #{num} in {repo}"
    if not label.endswith((".", "!", "?")):
        label += "."
    return f"This card tracks work to {label[0].lower() + label[1:]}" if len(label) > 1 and not label.lower().startswith("this card") else label


def _visual_out_dir(mcdir):
    """Choose an allowed /post attach root for the infographic PNG/SVG (src/attach.ts)."""
    allowed = [os.path.realpath(os.path.join(HOME, d)) for d in
               ("Github", "discord-scratch", "Downloads", "Pictures", "Videos", "Music", "Documents", "Games",
                ".local/share/omp-discord-bot/scratch")] + [os.path.realpath("/tmp")]
    real_mc = os.path.realpath(mcdir) if mcdir else ""
    if real_mc and any(real_mc == r or real_mc.startswith(r + os.sep) for r in allowed):
        d = os.path.join(real_mc, "prguard-visuals")
    else:
        d = "/tmp/mc-prguard-visuals"
    os.makedirs(d, exist_ok=True)
    return d


def _write_fallback_dark_png(png_path, width=960, height=480):
    """Minimal pure-Python valid dark PNG fallback for CI containers without rsvg-convert or magick."""
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    top_row = b"\x00" + bytes((24, 34, 58)) * width
    bar_row = b"\x00" + bytes((217, 119, 6)) * width
    body_row = b"\x00" + bytes((11, 16, 32)) * width
    raw = top_row * 64 + bar_row * 4 + body_row * (height - 68)
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b"")
    tmp = f"{png_path}.tmp.{os.getpid()}"
    with open(tmp, "wb") as f:
        f.write(png)
    os.replace(tmp, png_path)


def render_runcap_infographic(mcdir, cid, card, url, pr, repo, rule_text, matched_line, runs, cap, kind="heal"):
    """Generate a dark SVG + PNG rule-match infographic showing the full untruncated card note, exact rule/cap,
    matched line, and plain one-sentence card goal (owner directive 2026-11-30). Returns (svg_path, png_path)."""
    out_dir = _visual_out_dir(mcdir)
    digest = hashlib.sha1(str(cid).encode("utf-8")).hexdigest()[:12]
    svg_path = os.path.join(out_dir, f"prguard-runcap-{digest}.svg")
    png_path = os.path.join(out_dir, f"prguard-runcap-{digest}.png")

    raw_note = str((card or {}).get("n") or "").strip() or "(no card note)"
    goal = _plain_card_goal(card, pr, repo, pr.get("num") or "?")
    tier = str((pr or {}).get("tier") or "open")
    detail = str((pr or {}).get("detail") or "")
    state_label = f"{tier} ({detail})" if detail else tier

    def wrap_lines(text, width=106):
        out = []
        for para in str(text).splitlines() or [""]:
            out.extend(textwrap.wrap(para, width=width, break_long_words=True, break_on_hyphens=False) or [""])
        return out

    goal_lines = wrap_lines(goal, 102)
    rule_lines = wrap_lines(rule_text, 102)
    match_lines = wrap_lines(matched_line, 102)
    note_lines = wrap_lines(raw_note, 106)

    line_h = 19
    box_pad = 16
    y_flow = 94
    flow_h = 104
    y_goal = y_flow + flow_h + 18
    goal_h = 34 + len(goal_lines) * line_h + box_pad
    y_rule = y_goal + goal_h + 14
    rule_h = 34 + len(rule_lines) * line_h + box_pad
    y_match = y_rule + rule_h + 14
    match_h = 34 + len(match_lines) * line_h + box_pad
    y_note = y_match + match_h + 14
    note_h = 38 + len(note_lines) * line_h + box_pad
    total_h = max(620, y_note + note_h + 32)

    esc = lambda s: html.escape(XML_CTRL_RE.sub("", ANSI_CSI_RE.sub("", str(s or ""))))  # noqa: E731
    accent = "#f59e0b" if kind == "infra" else "#f87171"
    badge_bg = "#b45309" if kind == "infra" else "#991b1b"
    badge_text = "INFRA SETUP CAP" if kind == "infra" else "PR-GUARD RUN CAP"
    gauge_pct = min(100, int(100 * runs / max(1, cap)))

    def svg_text_lines(lines_list, x, y0, fill="#e6edf3", size=13, mono=False):
        fam = ' font-family="ui-monospace, SFMono-Regular, Menlo, monospace"' if mono else ""
        return "\n".join(
            f'  <text x="{x}" y="{y0 + i * line_h}" fill="{fill}" font-size="{size}"{fam}>{esc(ln)}</text>'
            for i, ln in enumerate(lines_list)
        )

    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1120 {total_h}" width="1120" height="{total_h}" font-family="Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0b1020"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#60a5fa"/>
    </marker>
    <marker id="arrWarn" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="{accent}"/>
    </marker>
  </defs>
  <rect width="1120" height="{total_h}" rx="16" fill="url(#bg)"/>
  <rect x="1" y="1" width="1118" height="{total_h - 2}" rx="15" fill="none" stroke="#1f2937" stroke-width="2"/>

  <!-- Header -->
  <rect x="32" y="24" width="152" height="26" rx="13" fill="{badge_bg}"/>
  <text x="108" y="41" text-anchor="middle" fill="#fff" font-size="11" font-weight="700">{badge_text}</text>
  <text x="198" y="43" fill="#f9fafb" font-size="20" font-weight="700">PR #{esc(str(pr.get('num') or '?'))} ({esc(str(repo))}) — Choice Required</text>
  <text x="32" y="72" fill="#9ca3af" font-size="13">Card: {esc(str(cid))} · State: {esc(state_label)} · {esc(str(url))}</text>

  <!-- Visual Lifecycle Flow -->
  <rect x="32" y="{y_flow}" width="1056" height="{flow_h}" rx="12" fill="#131a2a" stroke="#263248" stroke-width="1.5"/>
  <!-- Step 1: PR State -->
  <rect x="52" y="{y_flow + 18}" width="208" height="68" rx="10" fill="#1b2438" stroke="#3b82f6"/>
  <circle cx="80" cy="{y_flow + 42}" r="6" fill="none" stroke="#60a5fa" stroke-width="2.5"/>
  <circle cx="80" cy="{y_flow + 66}" r="6" fill="none" stroke="#34d399" stroke-width="2.5"/>
  <path d="M80 {y_flow + 48} L80 {y_flow + 60}" stroke="#60a5fa" stroke-width="2"/>
  <text x="100" y="{y_flow + 46}" fill="#f9fafb" font-size="13" font-weight="700">Open PR</text>
  <text x="100" y="{y_flow + 66}" fill="#93c5fd" font-size="11">{esc(state_label[:24])}</text>
  <line x1="260" y1="{y_flow + 52}" x2="306" y2="{y_flow + 52}" stroke="#60a5fa" stroke-width="2.5" marker-end="url(#arr)"/>

  <!-- Step 2: Runs Gauge -->
  <rect x="314" y="{y_flow + 18}" width="248" height="68" rx="10" fill="#1f1c24" stroke="{accent}"/>
  <text x="332" y="{y_flow + 42}" fill="#f9fafb" font-size="13" font-weight="700">Attempts: {runs} / {cap}</text>
  <rect x="332" y="{y_flow + 54}" width="212" height="14" rx="7" fill="#374151"/>
  <rect x="332" y="{y_flow + 54}" width="{max(14, int(212 * gauge_pct / 100))}" height="14" rx="7" fill="{accent}"/>
  <line x1="562" y1="{y_flow + 52}" x2="608" y2="{y_flow + 52}" stroke="{accent}" stroke-width="2.5" marker-end="url(#arrWarn)"/>

  <!-- Step 3: Rule Triggered -->
  <rect x="616" y="{y_flow + 18}" width="206" height="68" rx="10" fill="#2a161c" stroke="#ef4444"/>
  <polygon points="640,{y_flow + 36} 654,{y_flow + 36} 662,{y_flow + 44} 662,{y_flow + 58} 654,{y_flow + 66} 640,{y_flow + 66} 632,{y_flow + 58} 632,{y_flow + 44}" fill="#991b1b" stroke="#f87171" stroke-width="2"/>
  <text x="647" y="{y_flow + 56}" text-anchor="middle" fill="#fff" font-size="13" font-weight="700">!</text>
  <text x="676" y="{y_flow + 46}" fill="#f9fafb" font-size="13" font-weight="700">Cap Reached</text>
  <text x="676" y="{y_flow + 66}" fill="#fca5a5" font-size="11">No silent hold</text>
  <line x1="822" y1="{y_flow + 52}" x2="868" y2="{y_flow + 52}" stroke="#60a5fa" stroke-width="2.5" marker-end="url(#arr)"/>

  <!-- Step 4: Action Menu -->
  <rect x="876" y="{y_flow + 18}" width="192" height="68" rx="10" fill="#0f2922" stroke="#34d399" stroke-width="2"/>
  <rect x="892" y="{y_flow + 32}" width="64" height="16" rx="4" fill="#059669"/>
  <text x="924" y="{y_flow + 44}" text-anchor="middle" fill="#fff" font-size="9" font-weight="700">Pick Action</text>
  <rect x="892" y="{y_flow + 54}" width="64" height="16" rx="4" fill="#374151"/>
  <text x="924" y="{y_flow + 66}" text-anchor="middle" fill="#e5e7eb" font-size="9">Close PR</text>
  <text x="968" y="{y_flow + 48}" fill="#ecfdf5" font-size="13" font-weight="700">Owner Menu</text>
  <text x="968" y="{y_flow + 66}" fill="#6ee7b7" font-size="11">Needs you</text>

  <!-- Card Goal -->
  <rect x="32" y="{y_goal}" width="1056" height="{goal_h}" rx="10" fill="#131c2e" stroke="#1e3a5f"/>
  <text x="48" y="{y_goal + 24}" fill="#60a5fa" font-size="12" font-weight="700">WHAT THIS CARD DOES (GOAL)</text>
{svg_text_lines(goal_lines, 48, y_goal + 46, fill="#f3f4f6", size=14)}

  <!-- Exact Rule -->
  <rect x="32" y="{y_rule}" width="1056" height="{rule_h}" rx="10" fill="#1f1720" stroke="#7f1d1d"/>
  <text x="48" y="{y_rule + 24}" fill="#fca5a5" font-size="12" font-weight="700">EXACT RULE / CAP</text>
{svg_text_lines(rule_lines, 48, y_rule + 46, fill="#fef2f2", size=13)}

  <!-- Matched Line -->
  <rect x="32" y="{y_match}" width="1056" height="{match_h}" rx="10" fill="#1c1917" stroke="#92400e"/>
  <text x="48" y="{y_match + 24}" fill="#fcd34d" font-size="12" font-weight="700">MATCHED LINE / TRIGGER</text>
{svg_text_lines(match_lines, 48, y_match + 46, fill="#fef3c7", size=13, mono=True)}

  <!-- Full Untruncated Card Note -->
  <rect x="32" y="{y_note}" width="1056" height="{note_h}" rx="10" fill="#0f172a" stroke="#334155"/>
  <text x="48" y="{y_note + 24}" fill="#94a3b8" font-size="12" font-weight="700">FULL CARD NOTE (UNTRUNCATED — {len(raw_note)} CHARS)</text>
{svg_text_lines(note_lines, 48, y_note + 48, fill="#e2e8f0", size=12, mono=True)}
</svg>
"""
    tmp_svg = f"{svg_path}.tmp.{os.getpid()}"
    with open(tmp_svg, "w", encoding="utf-8") as f:
        f.write(svg)
    os.replace(tmp_svg, svg_path)

    rendered = False
    for cmd in (["rsvg-convert", "-f", "png", "-o", png_path, svg_path],
                ["magick", svg_path, png_path],
                ["convert", svg_path, png_path]):
        if not shutil.which(cmd[0]):
            continue
        try:
            r = subprocess.run(cmd, capture_output=True, timeout=20)
            if r.returncode == 0 and os.path.isfile(png_path) and os.path.getsize(png_path) > 32:
                rendered = True
                break
        except (OSError, subprocess.SubprocessError):
            pass
    if not rendered:
        _write_fallback_dark_png(png_path)
    return os.path.realpath(svg_path), os.path.realpath(png_path)


def _post_runcap_ask(cid, card, key, pr, ent, why, rule_text, matched_line, png_path, esc_n, log):
    """POST the run-cap dark infographic + ask menu to /post. Returns parsed dict or None on transport error."""
    post = _post_url()
    if post == "off":
        return {"mode": "off"}
    url, tier = ent["url"], str(pr.get("tier") or "")
    state = f"{tier}{f' ({pr.get('detail')})' if pr.get('detail') else ''}"
    raw_note = str((card or {}).get("n") or "").strip() or "(no card note)"
    goal = _plain_card_goal(card, pr, key[0], key[1])
    qid = f"pg-{hashlib.sha1(f'{cid}:{esc_n}'.encode('utf-8')).hexdigest()[:12]}"
    prefix = "New question (not the earlier menu): " if esc_n > 1 else ""
    harness = mc_pr_harness.reason(key[0], key[1])
    if harness:
        prefix += f"{mc_pr_harness.ALERT} This PR can change how the agents work: {harness}.\n"
    if tier == "conflicts":
        options = [
            {"label": "Resolve & merge (keep both)",
             "description": "Retry conflict resolution preserving work from both branches unless a commit clearly supersedes another."},
            {"label": "Close PR as superseded",
             "description": "Close this PR with a comment noting it is superseded (keeps the branch intact)."},
            {"label": "Retry heal now",
             "description": "Reset the run cap and start one fresh heal run right away."},
            "✏️ Other (type or dictate a reply)",
        ]
    else:
        options = [
            {"label": "Retry heal now",
             "description": "Reset the run cap and start one fresh heal run right away."},
            {"label": "Close PR as superseded",
             "description": "Close this PR with a short reason if it is no longer needed."},
            "✏️ Other (type or dictate a reply)",
        ]
    q_text = (f"{prefix}🛡️ `{cid}` — PR #{key[1]} ({key[0]}) hit {rule_text}.\n"
              f"What this card does: {goal}\n"
              f"Matched: {matched_line}\n"
              f"PR: {url} ({state})\n"
              f"Pick how to proceed:").replace("```", "` ` `")[:7500]
    q_obj = {"id": qid, "question": q_text, "options": options, "multi": False}
    if harness:
        q_obj["gate"] = "harness"
    elif os.environ.get("MC_PRGUARD_ALLOW_AUTODECIDE") != "1":
        q_obj["gate"] = "owner-fact"
    else:
        q_obj["recommended"] = 0
    prose = (f"🛡️⚠️ **PR guard — action needed on `{cid}`**\n"
             f"- **What this card does:** {goal}\n"
             f"- **Exact rule:** {rule_text}\n"
             f"- **Matched line:** {matched_line}\n"
             f"- **PR:** {url} ({state})\n"
             f"- **Full card note:**\n{raw_note}").replace("```", "` ` `")
    text = prose + "\n```ask\n" + json.dumps({"questions": [q_obj]}, ensure_ascii=False) + "\n```"
    body = {
        "channel": os.environ.get("MC_PRGUARD_ASK_CHANNEL") or ASK_CHANNEL,
        "card": cid,
        "files": [png_path],
        "text": text,
    }
    job = str((card or {}).get("job") or "").strip()
    if PANE_RE.match(job):
        body["pane"] = job
    import urllib.request
    try:
        raw = urllib.request.urlopen(urllib.request.Request(
            post, data=json.dumps(body).encode("utf-8"), headers={"Content-Type": "application/json"}
        ), timeout=30).read()
        res = json.loads(raw)
        return res if isinstance(res, dict) else {}
    except Exception as e:
        log(f"{cid}: run-cap ask post FAILED: {str(e)[:200]}")
        return None


def _extract_msg_url(res):
    """Extract a valid Discord ask-menu URL from /post asks / stillOpen (never prose res['url'])."""
    cands = []
    for a in (res.get("asks") or []):
        if isinstance(a, dict):
            for q in (a.get("questions") or []):
                if isinstance(q, dict) and q.get("url"):
                    cands.append(str(q["url"]))
    for s in (res.get("stillOpen") or []):
        if isinstance(s, dict) and s.get("url"):
            cands.append(str(s["url"]))
    for u in cands:
        if MSG_URL_RE.match(u):
            return u
    return cands[0] if cands else ""


_KEEPS_OPEN = re.compile(r"\bnot\s+(?:now|yet|today|tonight|this|before|until)\b|\b(?:don['’]?t|do\s+not|never|not)\s+(?:\w+\s+){0,2}?clos\w*"
                         r"|\b(?:later|tomorrow|until|till|after|before|when|once|unless|if|only|wait|hold|next\s+(?:week|month)|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b")


def _choice_kind(choice):
    lo = str(choice or "").strip().lower()
    park = mc_gates.says_park(lo)  # no option any more (card autogrind-never-park); the owner can still type it
    first = re.match(r"\W*(?:other\W+)?(close pr|retry|resolve)\b", lo)
    # "Close PR, move the rest to the backlog" closes: the park word is about something else. "Retry later, park it" parks.
    # "Close PR as superseded, Other: the first, but not today": the PR stays open. "Close it, no longer needed" closes: the
    # words of a refusal confirm this option, so only a delay, a limit or a negated close counts. A "; " comes from a folded menu.
    picked, *words = re.split(r"[,;]\s*other:", lo, maxsplit=1)
    if words and ("close pr" in picked or "superseded" in picked) and _KEEPS_OPEN.search(re.sub(r"\bthe\s+(?:first|second|third)\b", " ", words[0])):
        return "park" if mc_gates.says_park(words[0]) else "retry"
    if first and not (park and re.search(r"\bkeep\s+(?:it\s+)?parked\b|\bpark\s+it\b", lo)):
        return "close" if first.group(1) == "close pr" else "retry"
    if park:
        return "park"
    if "close pr" in lo or "superseded" in lo:
        return "close"
    return "retry"


def _pick_pr_source(ent, by_id, exclude=None):
    """Pick the originating card for an open PR: prefer primary owners ('l' or 'receipt:*') over incidental
    note/title/src/q mentions, excluding `exclude` (typically the orphan-pr-* cid)."""
    cards_map = (ent or {}).get("cards") or {}
    cands = [c for c in cards_map if c != exclude]
    if not cands:
        return exclude or ""
    primary = [c for c in cands if any(s == "l" or str(s).startswith("receipt:") for s in (cards_map.get(c) or ()))]
    return primary[0] if primary else cands[0]


def _pr_has_gated_owner(ent, by_id, mcdir, exclude=None, *, require_primary=True):
    """Fail-closed check: True if any primary ('l'/'receipt:*') card for this PR (other than `exclude`) is
    missing from `by_id` or gated/unsafe, or (when `require_primary=True`) if no primary owner exists at all
    (preventing incidental note/title/src/q mentions from spoofing autostart inheritance)."""
    cards_map = (ent or {}).get("cards") or {}
    holds = O._load_holds(mcdir)
    if holds is None:
        return True
    primary_seen = False
    for c, srcs in cards_map.items():
        if c == exclude:
            continue
        if any(s == "l" or str(s).startswith("receipt:") for s in (srcs or ())):
            primary_seen = True
            it = by_id.get(c)
            if it is None or O._is_card_gated_or_unsafe(it, mcdir=mcdir, holds=holds):
                return True
    if require_primary and not primary_seen:
        return True
    return False


def _apply_escalate(cid, why, key, pr, ent, ctx, items, ep, log):
    """Run-cap / infra-cap escalation: generate dark infographic, surface owner ask menu (or handle auto-decision),
    never silently park a card in partial + until when /post is enabled."""
    url, tier = ent["url"], str(pr.get("tier") or "")
    state = f"{tier}{f' ({pr.get('detail')})' if pr.get('detail') else ''}"
    card = ctx["byId"].get(cid)
    if card is None or card.get("s") == "done":
        # Ensure target card exists and is non-done BEFORE posting any Discord menu (EGM review Blocker 3).
        src = _pick_pr_source(ent, ctx["byId"], exclude=cid)
        s = ctx["byId"].get(src) or {}
        O.TITLES[f"{key[0]}#{key[1]}"] = pr.get("title") or ""
        os.environ["MC_ORPHAN_BY"] = "mc-prguard"
        gl_gated = False if key[0].startswith("gitlab:") else O.is_gitlab_gated_github_repo(key[0], num=key[1], pr=pr)[0]
        made, _new = O.ensure_card(
            ctx["mc"], items, key[0], key[1], src, (card or s).get("area"),
            f"PR guard: PR #{key[1]} is {state} ({why}).",
            os.path.join(ctx["mcdir"], "tasks"), stack=(card or s).get("stack"),
            log=log, reopen_done=(card is not None and card.get("s") == "done"), tier=tier,
            gitlab_gated=gl_gated, inherit_autostart=False,
        )
        if not made:
            log(f"{cid}: escalate aborted — could not ensure non-done card")
            return False
        cid = made
        card = {**(ctx["byId"].get(cid) or {"t": f"Finish PR #{key[1]} ({key[0]})", "n": ""}), "id": cid, "s": "planned"}
    raw_note = str(card.get("n") or "")
    old = re.sub(r"^🛡️ PR guard:[^|]*\|\s*", "", raw_note)[:400]
    counts = ctx.get("runCounts", {}).get(key) or {}
    esc_kind = ctx.get("escalateKind", {}).get(key) or "heal"
    cap = int((ep or {}).get("cap") or MAX_RUNS) if esc_kind == "heal" else int((ep or {}).get("infraCap") or MAX_INFRA_RUNS)
    runs_n = int(counts.get("heal" if esc_kind == "heal" else "infra") or 0)
    rule_text = (f"mc-prguard run cap ({runs_n}/{cap} real heal runs ended without a merge)"
                 if esc_kind == "heal" else
                 f"mc-prguard infra setup cap ({runs_n}/{cap} Boat/infra setup failures before agent start)")
    rc = receipt_of(ctx["mcdir"], cid)
    rc_sum = re.sub(r"\s+", " ", str(rc.get("summary") or "")).strip()
    matched_line = f"PR {url} is {state}; {why}" + (f" | last receipt ({rc.get('result')}): {rc_sum}" if rc_sum else "")
    svg_path, png_path = render_runcap_infographic(
        ctx["mcdir"], cid, card, url, pr, key[0], rule_text, matched_line, runs_n, cap, kind=esc_kind,
    )
    meta = ctx.setdefault("escalateMeta", {})[key] = {
        "card": cid, "kind": esc_kind, "svg": svg_path, "png": png_path, "mode": "offline",
    }

    cid0 = O.card_id(key[0], key[1])
    counted = ctx.get("counted", {}).get(key) or set()
    hold = [c for c in (ctx["byId"].get(x) for x in ent["cards"]) if c and c.get("s") != "done"
            and (c.get("id") in (cid0, cid) or "l" in ent["cards"].get(c.get("id"), []) or c.get("id") in counted)]
    until = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(ctx["now"] + HOLD_S))

    if _post_url() == "off":
        # Offline fixture mode: preserve until-hold behavior so offline tests pass while still generating the infographic.
        note = (f"🛡️ PR guard: {url} is {state}; {why}. Held until {until} (run cap); check the earlier runs' "
                f"receipts for the root cause before a new run. | {old}").strip(" |")[:600]
        held = 0
        wrote = ctx.setdefault("heldCards", {}).setdefault(key, {})
        for c in hold:
            old_until = str(c.get("until") or "")
            if old_until and _iso_ms(old_until) >= _iso_ms(until):
                held += 1
                continue
            rc_mc, out = _mc(ctx, ["field", c["id"], "until", until, "--from", c.get("s")])
            if rc_mc != 0:
                log(f"{c['id']}: escalate hold FAILED ({rc_mc}): {out[:160]}")
            else:
                held += 1
                wrote[c["id"]] = {"until": until, "prev": old_until}
        if hold and not held:
            return False
        if card and card.get("s") in ("partial", "planned", "blocked", "backlog"):
            _mc(ctx, ["set", cid, card["s"], note, "--from", card["s"]])
        return True

    esc_n = int((ep or {}).get("escalateCount") or 0) + 1
    pending_url = str((ep or {}).get("pendingAskUrl") or "")
    menu = None if pending_url else O.open_menu(key[0], key[1], ent["cards"])
    if menu:  # posted by another tool since the start of this tick; the next tick sees it as the owner's question
        log(f"{cid}: no run-cap menu: owner menu {menu.get('setId')} of card {menu.get('card')} is open")
        return False
    res = {"asks": [{"questions": [{"url": pending_url}]}]} if pending_url else _post_runcap_ask(
        cid, card, key, pr, ent, why, rule_text, matched_line, png_path, esc_n, log,
    )
    if res is None:
        return False  # transient /post error: retry on next tick, never park silently for 24h

    def _apply_decision(choice_label, ref_url, prefix_word):
        ck = _choice_kind(choice_label)
        if ck == "park" and prefix_word == "auto-decided":
            ck = "retry"  # card autogrind-never-park (owner 2026-12-26): only the owner parks a card
        meta.update({"mode": "decided", "choice": choice_label, "url": ref_url, "choiceKind": ck})
        now_ms_str = str(int(ctx["now"] * 1000))
        if ck == "park":
            # Clear autostart (field and tag) BEFORE moving to backlog so a concurrent mc-autogrind tick
            # never observes a parked trading card in backlog with autostart still enabled.
            if O._is_flag_on(card.get("autostart")):
                rc_a, out_a = _mc(ctx, ["field", cid, "autostart", "-"], auto=False)
                if rc_a != 0:
                    log(f"{cid}: decision park autostart clear FAILED ({rc_a}): {out_a[:160]}")
                    return False
                card.pop("autostart", None)
            if "autostart" in O._card_tags(card):
                rc_t, out_t = _mc(ctx, ["tag", cid, "-autostart"], auto=False)
                if rc_t != 0:
                    log(f"{cid}: decision park -autostart tag FAILED ({rc_t}): {out_t[:160]}")
                    return False
                if isinstance(card.get("tags"), list):
                    card["tags"] = [t for t in card["tags"] if str(t).strip().lower() != "autostart"]
            note = f"🛡️ PR guard: {prefix_word} ({choice_label}) {ref_url}; PR {url} parked. | {old}".strip(" |")[:600]
            rc_d, out_d = _mc(ctx, ["set", cid, "backlog", note, *(["--owner-answer", ref_url] if MSG_URL_RE.match(ref_url) else [])], auto=False)
            if rc_d != 0:
                log(f"{cid}: decision park FAILED ({rc_d}): {out_d[:160]}")
                return False
        elif ck == "close":
            note = f"🛡️ PR guard: {prefix_word} ({choice_label}) {ref_url}; close PR {url} with a reason (keep branch). | {old}".strip(" |")[:600]
            rc_d, out_d = _mc(ctx, ["set", cid, "planned", note], auto=False)
            if rc_d != 0:
                log(f"{cid}: decision close FAILED ({rc_d}): {out_d[:160]}")
                return False
            _mc(ctx, ["field", cid, "priority", "p0", "--from", "planned"], auto=False)
            _mc(ctx, ["field", cid, "triesFrom", now_ms_str], auto=False)
        else:
            note = f"🛡️ PR guard: {prefix_word} ({choice_label}) {ref_url}; retrying PR {url}. | {old}".strip(" |")[:600]
            rc_d, out_d = _mc(ctx, ["set", cid, "planned", note], auto=False)
            if rc_d != 0:
                log(f"{cid}: decision retry FAILED ({rc_d}): {out_d[:160]}")
                return False
            _mc(ctx, ["field", cid, "priority", "p0", "--from", "planned"], auto=False)
            _mc(ctx, ["field", cid, "triesFrom", now_ms_str], auto=False)
            if tier == "conflicts":
                tpath = card.get("task") or os.path.join(ctx["mcdir"], "tasks", f"{cid}-task.md")
                inject_conflict_guidance(tpath, url, key[1], key[0], ctx["mcdir"], log=log)
        if card.get("until"):
            _mc(ctx, ["field", cid, "until", "-"], auto=False)
        return True

    # Precedence 1: /post auto-decided (checked BEFORE asks because src/main.ts populates both).
    decided = res.get("decided") or []
    if isinstance(decided, list) and decided and isinstance(decided[0], dict):
        d0 = decided[0]
        return _apply_decision(str(d0.get("choice") or ""), str(d0.get("url") or ""), "auto-decided")

    # Precedence 2: alreadyAnswered (earlier identical menu answered).
    already = res.get("alreadyAnswered") or []
    ask_url = _extract_msg_url(res)
    if not ask_url and isinstance(already, list) and already and isinstance(already[0], dict):
        a0 = already[0]
        ans = ", ".join(str(x) for x in (a0.get("answer") or [])) or "answered"
        return _apply_decision(ans, str(a0.get("url") or ""), "owner already chose")

    if not ask_url:
        log(f"{cid}: run-cap /post returned no ask URL and no decision: {str(res)[:200]}")
        return False

    # Link q first (no MC_AUTO so queued cards are accepted), then waiting + --action; roll back q on failure.
    meta["pendingAskUrl"] = ask_url
    rc_q, out_q = _mc(ctx, ["q", cid, ask_url], auto=False)
    if rc_q != 0:
        log(f"{cid}: mc q FAILED ({rc_q}): {out_q[:160]}")
        return False
    action_text = (f"Answer the PR #{key[1]} run-cap menu: resolve & merge (keep both), close as superseded, or retry"
                   if tier == "conflicts" else
                   f"Answer the PR #{key[1]} run-cap menu: retry heal or close PR")
    wait_note = (f"🛡️ PR guard: {url} is {state}; {why} (run cap). Owner choice posted with dark infographic: {ask_url} | {old}").strip(" |")[:600]
    rc_w, out_w = _mc(ctx, ["set", cid, "waiting", wait_note, "--action", action_text,
                            "--from", "partial,planned,blocked,backlog,waiting,open"], auto=False)
    if rc_w != 0:
        log(f"{cid}: mc set waiting FAILED ({rc_w}): {out_w[:160]}")
        _mc(ctx, ["q", cid, "-"], auto=False)
        return False

    # Never keep a 24h `until` blocker on the ask card itself (answering the menu must resume immediately).
    if card.get("until"):
        _mc(ctx, ["field", cid, "until", "-", "--from", "waiting"], auto=False)
    # Hold only secondary linked cards while waiting for the owner's answer.
    wrote = ctx.setdefault("heldCards", {}).setdefault(key, {})
    for c in hold:
        if c.get("id") == cid:
            continue
        old_until = str(c.get("until") or "")
        if old_until and _iso_ms(old_until) >= _iso_ms(until):
            continue
        rc_h, out_h = _mc(ctx, ["field", c["id"], "until", until, "--from", c.get("s")])
        if rc_h == 0:
            wrote[c["id"]] = {"until": until, "prev": old_until}
        else:
            log(f"{c['id']}: secondary hold FAILED ({rc_h}): {out_h[:160]}")

    meta.update({"mode": "ask", "askUrl": ask_url, "askCard": cid, "escalateCount": esc_n})
    meta.pop("pendingAskUrl", None)
    return True


def apply(action, cid, why, key, pr, ent, ctx, items, log, ep=None):
    """Run one action through mc. Returns True when it took effect."""
    url, tier = ent["url"], str(pr.get("tier") or "")
    state = f"{tier}{f' ({pr.get('detail')})' if pr.get('detail') else ''}"
    card = ctx["byId"].get(cid) or {}
    old = re.sub(r"^🛡️ PR guard:[^|]*\|\s*", "", str(card.get("n") or ""))[:400]
    if action == "escalate":
        return _apply_escalate(cid, why, key, pr, ent, ctx, items, ep, log)
    if action == "reopen-owner":
        # A menu that opened after this run read the menus: a card in backlog without a question would then stay silent.
        menu = O.open_menu(key[0], key[1], (cid, *ent["cards"]))
        if menu:
            log(f"{cid}: not reopened: owner menu {menu.get('setId')} of card {menu.get('card')} is open for {url}")
            return False
        rc, out = _mc(ctx, ["set", cid, "backlog", f"🛡️ PR guard: {url} is still open; owner decision needed again. | {old}"[:600],
                            "--from", "done"])
        if rc != 0:
            log(f"{cid}: reopen-owner FAILED ({rc}): {out[:160]}")
            return False
        O.TITLES[f"{key[0]}#{key[1]}"] = pr.get("title") or ""
        O.owner_ask(ctx["mc"], cid, key[0], key[1], "Its card was closed while the PR stayed open.",
                    {**os.environ, "MC_BY": "mc-prguard"}, log, cards=tuple(ent["cards"]))
        return True
    def _is_gl_gated():
        return False if key[0].startswith("gitlab:") else O.is_gitlab_gated_github_repo(key[0], num=key[1], pr=pr)[0]

    if action == "reopen":
        src = _pick_pr_source(ent, ctx["byId"], exclude=cid)
        O.TITLES[f"{key[0]}#{key[1]}"] = pr.get("title") or ""
        reopen_owner = O.needs_owner(key[0], key[1], f"{card.get('t', '')} {card.get('n', '')}")
        has_title_parent = bool(O._AFTER_CARD_RE.search(str(card.get("t") or "")))
        allow_auto = not _pr_has_gated_owner(ent, ctx["byId"], ctx["mcdir"], exclude=cid,
                                             require_primary=not has_title_parent)
        made, _new = O.ensure_card(ctx["mc"], items, key[0], key[1], src, card.get("area"),
                                   f"PR guard: PR #{key[1]} is {state} and no job owns it ({why}).",
                                   os.path.join(ctx["mcdir"], "tasks"), stack=card.get("stack"),
                                   log=log, owner=reopen_owner, reopen_done=True, tier=tier,
                                   gitlab_gated=_is_gl_gated(), inherit_autostart=allow_auto)
        if made != cid:
            log(f"{cid}: reopen FAILED or another card owns it ({made})")
            return False
        if tier == "conflicts":
            tpath = card.get("task") or os.path.join(ctx["mcdir"], "tasks", f"{cid}-task.md")
            inject_conflict_guidance(tpath, url, key[1], key[0], ctx["mcdir"], log=log)
        _mc(ctx, ["field", cid, "priority", "p0", "--from", "planned"])
        return True
    if action == "resume":
        rule = O.harness_job_rule(key[0], key[1], card, os.path.join(ctx["mcdir"], "tasks"), log)
        if tier == "conflicts":
            note = (f"🛡️ PR guard: {url} is {state} and no job owns it; resumed ({why}). "
                    f"Resolve merge conflicts and merge without losing work from either side (unless context clearly shows "
                    f"one change supersedes another, such as a correction); get CI green, review, merge.{rule} | {old}").strip(" |")[:600]
        else:
            note = (f"🛡️ PR guard: {url} is {state} and no job owns it; resumed "
                    f"({why}). Finish it: rebase, CI green, review, merge (or close it with a reason).{rule} | {old}").strip(" |")[:600]
        rc, out = _mc(ctx, ["set", cid, "planned", note, "--from", card.get("s")])
        if rc != 0:
            log(f"{cid}: {action} FAILED ({rc}): {out[:160]}")
            return False
        if tier == "conflicts":
            tpath = card.get("task") or os.path.join(ctx["mcdir"], "tasks", f"{cid}-task.md")
            inject_conflict_guidance(tpath, url, key[1], key[0], ctx["mcdir"], log=log)
        if stale_action(card, ctx):  # after the state change: mc refuses to drop an action on waiting/open cards
            rc, out = _mc(ctx, ["action", cid, "-", "--from", "planned"])
            if rc != 0:
                log(f"{cid}: stale action not removed ({rc}): {out[:160]}")
        _mc(ctx, ["field", cid, "priority", "p0", "--from", "planned"])
        need_boat = str(card.get("boat") or "").strip().lower() != "off"
        need_rn = O.should_set_rig_need(card.get("rigNeed"))
        if str(cid).startswith("orphan-pr-") and (need_boat or need_rn) and (key[0].startswith("gitlab:") or _is_gl_gated()):
            rig_need = O.GITLAB_RIG_NEED if key[0].startswith("gitlab:") else O.GITLAB_GATED_RIG_NEED
            # Write rigNeed before boat=off so boat=off is never observed without a named rig need.
            rn_ok = True
            if need_rn:
                rc_rn, out_rn = _mc(ctx, ["field", cid, "rigNeed", rig_need, "--from", "planned"])
                if rc_rn != 0:
                    rn_ok = False
                    log(f"{cid}: field rigNeed FAILED ({rc_rn}): {out_rn[:160]}")
            if rn_ok and need_boat:
                rc_b, out_b = _mc(ctx, ["field", cid, "boat", "off", "--from", "planned"])
                if rc_b != 0:
                    log(f"{cid}: field boat=off FAILED ({rc_b}): {out_b[:160]}")
        return True
    if action in ("create", "create-owner"):
        src = _pick_pr_source(ent, ctx["byId"])
        s = ctx["byId"].get(src) or {}
        O.TITLES[f"{key[0]}#{key[1]}"] = pr.get("title") or ""
        ctx_text = f"{s.get('t', '')} {s.get('n', '')}"
        owner = action == "create-owner" or O.needs_owner(key[0], key[1], ctx_text)
        allow_auto = not _pr_has_gated_owner(ent, ctx["byId"], ctx["mcdir"])
        os.environ["MC_ORPHAN_BY"] = "mc-prguard"  # the card's `by` names its real writer
        made, new = O.ensure_card(ctx["mc"], items, key[0], key[1], src, s.get("area"),
                                  f"PR guard: card {src} has no live job and PR #{key[1]} is {state}.",
                                  os.path.join(ctx["mcdir"], "tasks"), stack=s.get("stack"), log=log, owner=owner,
                                  src=s.get("src") or s.get("q"), tier=tier, gitlab_gated=_is_gl_gated(),
                                  inherit_autostart=allow_auto)
        if not made:
            log(f"{cid}: create FAILED (ensure_card returned nothing)")
            return False
        if new and not owner:
            _mc(ctx, ["field", made, "priority", "p0", "--from", "planned"])
        return True
    return False


# ---------- alerts, files ----------

def post_alert(text, log):
    url = _post_url()
    if url == "off":
        return True
    import urllib.request
    try:
        urllib.request.urlopen(urllib.request.Request(url, data=json.dumps({"channel": "omp-alerts", "text": text[:1800]}).encode(),
                                                      headers={"Content-Type": "application/json"}), timeout=10).read()
        return True
    except Exception as e:
        log(f"alert post FAILED: {str(e)[:160]}")
        return False


def _write_json(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, path)


def load_state(path=STATE):
    try:
        st = json.load(open(path))
        return st if isinstance(st, dict) else {}
    except (OSError, ValueError):
        return {}


def due(st, now, every=EVERY_S):
    return now - float(st.get("last") or 0) >= every


# ---------- one tick ----------

def _row(ent, key, pr, cls, cdetail, action, acid, why, heal_runs_n=0, infra_runs_n=0):
    return {"pr": ent["url"], "repo": key[0], "num": key[1], "tier": pr["tier"], "detail": pr.get("detail", ""),
            "class": cls, "classDetail": cdetail, "cards": list(ent["cards"]), "action": action, "actionCard": acid,
            "why": why, "healRuns": heal_runs_n, "infraRuns": infra_runs_n}


def tick(items, mcdir, mc_bin, running_path, held=(), dry=False, now=None, log=print, budget_s=BUDGET_S):
    """One guard pass. Returns the snapshot rows. dry: nothing is written, posted or changed (lines are printed).
    budget_s bounds the PR list lookups; the state is saved before the lookups and after each action, so a killed
    step neither reruns the tick every minute nor forgets an action."""
    now = time.time() if now is None else now
    st = load_state()
    eps = st.setdefault("prs", {})
    if not dry:
        st["last"] = now
        _write_json(STATE, st)
    try:
        ci = json.load(open(CI_LEDGER))
        ci = ci if isinstance(ci, dict) else {}
    except (OSError, ValueError):
        ci = {}
    by_id = {i.get("id"): i for i in items if i.get("id")}
    ctx = {"byId": by_id, "held": set(held), "rj": load_running(running_path), "mcdir": mcdir, "ci": ci, "now": now,
           "mc": mc_bin, "outcomes": load_infra_outcomes()}
    menus = mc_steps.open_menus()
    inv = inventory(items, mcdir, now * 1000)
    repos = sorted({k[0] for k in inv}, key=lambda r: float((st.get("checked") or {}).get(r) or 0))
    lists, unknown, deadline = {}, [], time.monotonic() + budget_s
    for rk in repos:
        left = deadline - time.monotonic()
        if left < 2:
            unknown.append(f"{rk} (time budget)")
            continue
        lists[rk] = open_prs(rk, timeout=min(GH_TIMEOUT, left))
        if lists[rk] is None:
            unknown.append(rk)
        else:
            st.setdefault("checked", {})[rk] = now
    starts = spawn_starts_detailed()
    rows, acts, alerts = [], 0, []
    for key in sorted(inv, key=lambda k: (k[0], int(k[1]))):
        ent, ks = inv[key], f"{key[0]}#{key[1]}"
        opl = lists.get(key[0])
        if opl is None:  # repo unknown this tick: listed, no action; a hold that is still on goes on
            marked = [by_id[c] for c in ent["cards"] if c in by_id and now * 1000 - _parse_ts_ms(by_id[c].get("boatMrPending")) < HOLD_MARK_S * 1000]
            if marked and not dry and O.open_menu(key[0], key[1], ent["cards"], menus):
                _hold_dependents(marked, ctx, log)
            rows.append({"pr": ent["url"], "repo": key[0], "num": key[1], "tier": "unknown", "detail": "repo lookup failed",
                         "class": "unknown", "classDetail": "", "cards": list(ent["cards"]), "action": "-",
                         "actionCard": "", "why": ""})
            continue
        pr = opl.get(key[1])
        if pr is None and mc_pr_owners.ci_restarting(*key):
            continue  # closed for a moment to start its CI again; the next tick sees it open
        ep = eps.get(ks)
        if pr is None:  # merged or closed: the episode ends
            if ep is not None:
                log(f"{ks}: recovered: PR is merged or closed ({ent['url']})")
                if ep.get("alerted"):
                    rcid = str(ep.get("card") or "").strip() or None
                    rpanes = [
                        str(by_id[c].get("job") or "")
                        for c in ([rcid] if rcid else []) + [x for x in ent["cards"] if x != rcid]
                        if c in by_id and by_id[c].get("job")
                    ]
                    alerts.append(mc_status_msg.format_status_message(
                        "✅ **PR guard — recovered**",
                        card_id=rcid,
                        channel_id=mc_status_msg.job_channel_id(rpanes),
                        prs=[ent["url"]],
                        reason="PR is merged or closed",
                    ))
                if not dry:
                    for hid, hv in (ep.get("heldCards") or {}).items():  # lift the run-cap holds this guard wrote
                        hv = hv if isinstance(hv, dict) else {"until": hv, "prev": ""}
                        hc = by_id.get(hid) or {}
                        if hc and str(hc.get("until") or "") == hv["until"] and hc.get("s") != "done":
                            prev = hv.get("prev") or ""  # the card's own earlier gate comes back while still ahead
                            _mc(ctx, ["field", hid, "until", prev if prev and _iso_ms(prev) > now * 1000 else "-",
                                      "--from", hc.get("s")])
                    ask_cid = ep.get("askCard")
                    ask_url = ep.get("askUrl")
                    if ask_cid and ask_url:
                        ac = by_id.get(ask_cid) or {}
                        if ac and ac.get("s") != "done" and str(ac.get("q") or "") == ask_url:
                            _mc(ctx, ["set", ask_cid, "partial", f"🛡️ PR guard: PR {ent['url']} merged or closed; run-cap question cleared."], auto=False)
                            _mc(ctx, ["q", ask_cid, "-"], auto=False)
                            _mc(ctx, ["action", ask_cid, "-"], auto=False)
                    eps.pop(ks, None)
            continue
        cards = [by_id[c] for c in ent["cards"] if c in by_id]
        menu = O.open_menu(key[0], key[1], ent["cards"], menus)
        pending = str((ep or {}).get("pendingAskUrl") or "").rsplit("/", 1)[-1]
        if menu and pending and pending in map(str, (menu.get("messageIds") or {}).values()):
            menu = None  # the guard's own run-cap menu, posted but not linked yet (mc failed): the escalation below links it
        if menu and not dry:
            _hold_dependents(cards, ctx, log)
        cls, cdetail = classify(cards, ctx, menu)
        # If the owner resumed a card that was previously parked via run-cap choice, re-enable PR guard (Blocker 2).
        if ep and ep.get("parkedByOwner") and not dry:
            park_cid = ep.get("askCard") or ep.get("card")
            pc = by_id.get(park_cid) if park_cid else None
            if pc and pc.get("s") not in ("backlog", "done"):
                ep["parkedByOwner"] = False
                ep.pop("lastAct", None)
                ep["runsFrom"] = max(int(ep.get("runsFrom") or 0), _parse_ts_ms(pc.get("cts")) or int(now * 1000))
                log(f"{ks}: parked card {park_cid} moved to {pc.get('s')}; re-enabled PR guard")
                _write_json(STATE, st)
        # Answer-triggered hold lift: when the owner answers (or clears/cancels) an escalated run-cap menu, honor it right away.
        if ep and ep.get("escalated") and not dry:
            ask_cid = ep.get("askCard") or ep.get("card")
            ask_url = str(ep.get("askUrl") or "")
            ac = by_id.get(ask_cid) if ask_cid else None
            ans_ms = max(_parse_ts_ms((ac or {}).get("queued")), _parse_ts_ms((ac or {}).get("triesFrom")))
            esc_at = int(ep.get("escalatedAt") or 0)
            # A cleared link is no answer while the menu itself is still open (card prguard-harness-gate).
            q_cleared = bool(ask_url and ac and str(ac.get("q") or "") != ask_url
                             and not any(ask_url.rsplit("/", 1)[-1] in map(str, (x.get("messageIds") or {}).values()) for x in menus))
            if ac and ((ans_ms > esc_at and not ac.get("q")) or q_cleared):
                eff_ms = max(ans_ms, _parse_ts_ms(ac.get("cts")), int(now * 1000)) if ans_ms <= esc_at else ans_ms

                def _unhold_secondary():
                    for hid, hv in (ep.get("heldCards") or {}).items():
                        hv = hv if isinstance(hv, dict) else {"until": hv, "prev": ""}
                        hc = by_id.get(hid) or {}
                        if hc and str(hc.get("until") or "") == hv["until"] and hc.get("s") != "done":
                            prev = hv.get("prev") or ""
                            new_u = prev if prev and _iso_ms(prev) > now * 1000 else "-"
                            rc_u, _out_u = _mc(ctx, ["field", hid, "until", new_u, "--from", hc.get("s")])
                            if rc_u == 0:
                                if new_u == "-":
                                    hc.pop("until", None)
                                else:
                                    hc["until"] = new_u
                    ep["heldCards"] = {}

                ac_note = str(ac.get("n") or "")
                m_ans = ANSWERED_RE.search(ac_note) or R2_ANSWERED_RE.search(ac_note)
                choice_txt = m_ans.group(1).strip() if m_ans else ""
                ck = _choice_kind(choice_txt)
                if ck == "park":
                    ok_mc = True
                    # Clear autostart (field and tag) BEFORE moving to backlog so a concurrent mc-autogrind tick
                    # never observes a parked trading card in backlog with autostart still enabled.
                    if O._is_flag_on(ac.get("autostart")):
                        rc_a, out_a = _mc(ctx, ["field", ask_cid, "autostart", "-"], auto=False)
                        if rc_a != 0:
                            log(f"{ks}: owner park autostart clear FAILED ({rc_a}): {out_a[:160]}")
                            ok_mc = False
                        else:
                            ac.pop("autostart", None)
                    if ok_mc and "autostart" in O._card_tags(ac):
                        rc_t, out_t = _mc(ctx, ["tag", ask_cid, "-autostart"], auto=False)
                        if rc_t != 0:
                            log(f"{ks}: owner park -autostart tag FAILED ({rc_t}): {out_t[:160]}")
                            ok_mc = False
                        elif isinstance(ac.get("tags"), list):
                            ac["tags"] = [t for t in ac["tags"] if str(t).strip().lower() != "autostart"]
                    if ok_mc and ac.get("s") not in ("backlog", "done"):
                        old_n = re.sub(r"^🛡️ PR guard:[^|]*\|\s*", "", ac_note)[:400]
                        rc_p, out_p = _mc(ctx, ["set", ask_cid, "backlog", f"🛡️ PR guard: owner parked PR {ent['url']} ({choice_txt}). | {old_n}"[:600 + len(choice_txt)],
                                                    "--owner-answer", ask_url], auto=False)
                        if rc_p != 0:
                            log(f"{ks}: owner park transition FAILED ({rc_p}): {out_p[:160]}")
                            ok_mc = False
                        else:
                            ac["s"] = "backlog"
                    if ok_mc:
                        _unhold_secondary()
                        ep.pop("pendingAskUrl", None)
                        ep.pop("lastAct", None)
                        ep.pop("askUrl", None)
                        ep["infraStarts"] = [x for x in (ep.get("infraStarts") or []) if isinstance(x, list) and len(x) >= 2 and int(x[1]) >= eff_ms]
                        ep.update({"escalated": False, "parkedByOwner": True, "runsFrom": eff_ms})
                        cls, cdetail = "stopped", f"{ask_cid} parked by owner"
                        log(f"{ks}: owner answered ({choice_txt}); parked {ask_cid} in backlog")
                        _write_json(STATE, st)
                elif ck == "close":
                    old_n = re.sub(r"^🛡️ PR guard:[^|]*\|\s*", "", ac_note)[:400]
                    rc_c, out_c = _mc(ctx, ["set", ask_cid, "planned",
                                            f"🛡️ PR guard: owner chose to close PR {ent['url']} as superseded ({choice_txt}). Close PR with a comment (keep branch). | {old_n}"[:600 + len(choice_txt)]],
                                      auto=False)
                    if rc_c != 0:
                        log(f"{ks}: owner close transition FAILED ({rc_c}): {out_c[:160]}")
                    else:
                        _unhold_secondary()
                        ep.pop("pendingAskUrl", None)
                        ep.pop("lastAct", None)
                        ep.pop("askUrl", None)
                        ep.pop("askCard", None)
                        ep["infraStarts"] = [x for x in (ep.get("infraStarts") or []) if isinstance(x, list) and len(x) >= 2 and int(x[1]) >= eff_ms]
                        ep.update({"escalated": False, "runsFrom": eff_ms, "cap": MAX_RUNS, "parkedByOwner": False})
                        _mc(ctx, ["field", ask_cid, "triesFrom", str(eff_ms)], auto=False)
                        _mc(ctx, ["field", ask_cid, "priority", "p0", "--from", "planned"], auto=False)
                        ac["s"] = "planned"
                        cls, cdetail = "queued", ask_cid
                        log(f"{ks}: owner answered ({choice_txt}); queued close-only task for {ask_cid}")
                        _write_json(STATE, st)
                else:
                    _unhold_secondary()
                    ep.pop("pendingAskUrl", None)
                    ep.pop("lastAct", None)
                    ep.pop("askUrl", None)
                    ep.pop("askCard", None)
                    ep["infraStarts"] = [x for x in (ep.get("infraStarts") or []) if isinstance(x, list) and len(x) >= 2 and int(x[1]) >= eff_ms]
                    ep.update({"escalated": False, "runsFrom": eff_ms, "cap": MAX_RUNS, "parkedByOwner": False})
                    _mc(ctx, ["field", ask_cid, "triesFrom", str(eff_ms)], auto=False)
                    cls, cdetail = classify(cards, ctx, menu)  # recompute after unholding secondary heldCards (Major 5)
                    log(f"{ks}: owner answered ({choice_txt or 'retry'}); lifted run-cap escalation for {ask_cid}")
                    _write_json(STATE, st)
        if ep and ep.get("parkedByOwner"):
            rows.append(_row(ent, key, pr, cls if cls != "none" else "stopped", cdetail or "parked by owner", "-", "", ""))
            continue
        if ep and ep.get("escalated") and not ep.get("askUrl") and _post_url() != "off" and not dry:
            # Legacy or offline silent-hold episode with no ask menu: lift immediately so this tick either
            # retries (if prior runs were Boat/infra failures) or surfaces the dark infographic + owner ask menu.
            for hid, hv in (ep.get("heldCards") or {}).items():
                hv = hv if isinstance(hv, dict) else {"until": hv, "prev": ""}
                hc = by_id.get(hid) or {}
                if hc and str(hc.get("until") or "") == hv["until"] and hc.get("s") != "done":
                    prev = hv.get("prev") or ""
                    new_u = prev if prev and _iso_ms(prev) > now * 1000 else "-"
                    rc_u, _out_u = _mc(ctx, ["field", hid, "until", new_u, "--from", hc.get("s")])
                    if rc_u == 0:
                        if new_u == "-":
                            hc.pop("until", None)
                        else:
                            hc["until"] = new_u
            ep["heldCards"] = {}
            ep.update({"escalated": False})
            ep.pop("until", None)
            ep.pop("lastAct", None)
            cls, cdetail = classify(cards, ctx, menu)
            log(f"{ks}: legacy silent run-cap hold (no askUrl) lifted for immediate re-evaluation")
            _write_json(STATE, st)
        if ep and ep.get("escalated") and not ep.get("askUrl") and now * 1000 - int(ep.get("escalatedAt") or 0) >= HOLD_S * 1000 and not dry:
            ep.update({"escalated": False, "runsFrom": int(now * 1000), "cap": 1})  # offline/until hold over: one more run
            ep.pop("lastAct", None)
            ep["infraStarts"] = [x for x in (ep.get("infraStarts") or []) if isinstance(x, list) and len(x) >= 2 and int(x[1]) >= int(now * 1000)]
            log(f"{ks}: run-cap hold ended; one more heal run allowed before the next hold")
        if ep and ep.get("escalated"):
            if cls == "none":
                cls, cdetail = "escalated", (f"{ep.get('runs')} runs; ask {ep.get('askUrl')}" if ep.get("askUrl")
                                             else f"{ep.get('runs')} heal runs; held until {ep.get('until') or '-'}")
            rows.append(_row(ent, key, pr, cls, cdetail, "-", "", ""))
            continue
        action, acid, why = "-", "", ""
        if cls in ("none", "queued"):
            ep = (eps.setdefault(ks, {"since": int(now * 1000), "url": ent["url"]}) if not dry else dict(ep or {})) \
                if cls == "none" else (ep if ep is not None else {})
            action, acid, why = plan_action(key, pr, ent, cards, ctx, ep, starts, cls)
            rcnt = ctx.get("runCounts", {}).get(key) or {}
            if not dry and rcnt.get("observedInfra"):
                ep = eps.setdefault(ks, ep or {"since": int(now * 1000), "url": ent["url"]})
                merged_inf = list(ep.get("infraStarts") or []) + list(rcnt["observedInfra"])
                seen_inf = {}
                for x in merged_inf:
                    if isinstance(x, list) and len(x) >= 2:
                        seen_inf[(str(x[0]), int(x[1]))] = [str(x[0]), int(x[1])]
                rf = int(ep.get("runsFrom") or 0)
                ep["infraStarts"] = sorted((v for v in seen_inf.values() if v[1] >= rf), key=lambda x: x[1])[-50:]
                _write_json(STATE, st)
            if action == "-" and why.startswith("third-party"):
                cls, cdetail = "question", why  # an outside author's PR waits on the owner, never on a job
            if action in ("-", "wait"):
                pass
            elif acts >= MAX_ACTS:
                action, why = "deferred", f"action cap {MAX_ACTS} per tick ({action} {acid} next tick)"
            else:
                acts += 1
                mark = len(alerts)
                log(f"{ks}: {'DRY ' if dry else ''}{action} {acid}: {why}; PR {pr['tier']} {ent['url']}")
                linked_cids = [acid] + [c for c in ent["cards"] if c != acid]
                live_panes = [
                    str(by_id[c].get("job") or "")
                    for c in linked_cids
                    if c in by_id and by_id[c].get("job")
                ]
                job_ch = mc_status_msg.job_channel_id(live_panes)
                if action == "escalate" and dry:
                    esc_reason = (f"{why}; owner ask menu with dark infographic posted"
                                  if _post_url() != "off" else
                                  f"{why}; linked cards held {int(HOLD_S / 3600)} h — check root cause before a new run")
                    alerts.append(mc_status_msg.format_status_message(
                        "🛡️⚠️ **PR guard — linked cards held**",
                        card_id=acid,
                        channel_id=job_ch,
                        prs=[(ent["url"], pr["tier"])],
                        reason=esc_reason,
                    ))
                elif action != "escalate" and not (ep or {}).get("alerted"):
                    outcome = "owner question" if action.endswith("-owner") else "planned p0"
                    alerts.append(mc_status_msg.format_status_message(
                        "🛡️ **PR guard — unowned PR**",
                        card_ids=linked_cids[:4],
                        channel_id=job_ch,
                        prs=[(ent["url"], pr["tier"])],
                        reason=f"PR had no live owner; {action} ({outcome})",
                    ))
                try:
                    done = not dry and apply(action, acid, why, key, pr, ent, ctx, items, log, ep=ep)
                except Exception as e:  # noqa: BLE001  one failed action never stops the tick
                    log(f"{ks}: {action} {acid} FAILED: {type(e).__name__}: {str(e)[:160]}")
                    done = False
                if done:
                    if action == "escalate":
                        emeta = ctx.get("escalateMeta", {}).get(key) or {}
                        if emeta.get("mode") == "decided":
                            alerts.append(mc_status_msg.format_status_message(
                                "🤖 **PR guard — auto-decided**",
                                card_id=acid,
                                channel_id=job_ch,
                                prs=[(ent["url"], pr["tier"])],
                                reason=f"{why}; decided '{emeta.get('choice')}' {emeta.get('url') or ''}".strip(),
                            ))
                        else:
                            esc_reason = (f"{why}; owner ask menu with dark infographic posted ({emeta.get('askUrl') or ''})"
                                          if emeta.get("mode") == "ask" else
                                          f"{why}; linked cards held {int(HOLD_S / 3600)} h — check root cause before a new run")
                            alerts.append(mc_status_msg.format_status_message(
                                "🛡️⚠️ **PR guard — linked cards held**",
                                card_id=acid,
                                channel_id=job_ch,
                                prs=[(ent["url"], pr["tier"])],
                                reason=esc_reason,
                            ))
                    for a in alerts[mark:]:  # post before the state says "alerted", so a killed step cannot lose it
                        if post_alert(a, log):
                            log(f"alert: {a}")
                    del alerts[mark:]
                    ep = eps.setdefault(ks, ep or {"since": int(now * 1000), "url": ent["url"]})
                    ep.update({"lastAct": int(now * 1000), "act": action, "card": acid, "alerted": True})
                    if action == "escalate":
                        emeta = ctx.get("escalateMeta", {}).get(key) or {}
                        if emeta.get("card"):
                            ep["card"] = emeta["card"]
                        ep["heldCards"] = {**(ep.get("heldCards") or {}), **ctx.get("heldCards", {}).get(key, {})}
                        if emeta.get("mode") == "decided":
                            ck = emeta.get("choiceKind")
                            ep.pop("pendingAskUrl", None)
                            ep.pop("askCard", None)
                            ep["decided"] = {"choice": emeta.get("choice") or "", "url": emeta.get("url") or "", "at": int(now * 1000)}
                            ep["infraStarts"] = [x for x in (ep.get("infraStarts") or []) if isinstance(x, list) and len(x) >= 2 and int(x[1]) >= int(now * 1000)]
                            if ck == "park":
                                ep.update({"escalated": False, "parkedByOwner": True, "runsFrom": int(now * 1000)})
                            else:
                                ep.update({"escalated": False, "runsFrom": int(now * 1000), "cap": MAX_RUNS})
                                ep.pop("lastAct", None)
                        else:
                            ep.update({
                                "escalated": True,
                                "escalatedAt": int(now * 1000),
                                "runs": why.split(" ")[0],
                                "escalateKind": emeta.get("kind") or "heal",
                                "infographic": emeta.get("png") or "",
                            })
                            if emeta.get("mode") == "ask":
                                ep.update({
                                    "askUrl": emeta.get("askUrl") or "",
                                    "askCard": emeta.get("askCard") or acid,
                                    "escalateCount": int(emeta.get("escalateCount") or 1),
                                })
                                ep.pop("until", None)
                                ep.pop("pendingAskUrl", None)
                            else:
                                ep["until"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now + HOLD_S))
                    else:
                        ep.setdefault("firstHeal", int(now * 1000))
                    _write_json(STATE, st)
                elif not dry:
                    del alerts[mark:]  # the action did not take effect: no alert (next tick tries again)
                    emeta = ctx.get("escalateMeta", {}).get(key) or {}
                    if emeta.get("pendingAskUrl"):
                        ep = eps.setdefault(ks, ep or {"since": int(now * 1000), "url": ent["url"]})
                        ep["pendingAskUrl"] = emeta["pendingAskUrl"]
                        _write_json(STATE, st)
        rcnt = ctx.get("runCounts", {}).get(key) or {}
        rows.append(_row(ent, key, pr, cls, cdetail, action, acid, why,
                         heal_runs_n=int(rcnt.get("heal") or 0), infra_runs_n=int(rcnt.get("infra") or 0)))
    inv_keys = {f"{k[0]}#{k[1]}" for k in inv}
    for ks in [k for k in eps if k not in inv_keys]:  # no card links the PR any more: its episode ends here
        log(f"{ks}: no card links this PR any more; episode closed")
        if not dry:
            eps.pop(ks, None)
    lines = [f"# prguard tick {time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(now))}: {len(rows)} open card-linked PRs, "
             f"{sum(1 for r in rows if r['class'] == 'none')} without owner, {acts} action(s), "
             f"{len(repos) - len(unknown)}/{len(repos)} repos read" + (f"; unknown: {', '.join(unknown)}" if unknown else "")]
    for r in rows:
        inf_tag = f" infraExcluded={r['infraRuns']}" if r.get("infraRuns") else ""
        lines.append(f"{r['pr']} tier={r['tier']}{'(' + r['detail'] + ')' if r['detail'] else ''} class={r['class']}"
                     f"{':' + r['classDetail'] if r['classDetail'] else ''} cards={','.join(r['cards'])} action={r['action']}"
                     f"{' ' + r['actionCard'] if r['actionCard'] else ''}{' (' + r['why'] + ')' if r['why'] else ''}{inf_tag}")
    if dry:
        print("\n".join(lines))
        for a in alerts:
            print(f"DRY alert: {a}")
        return rows
    for a in alerts:
        if post_alert(a, log):
            log(f"alert: {a}")
    with open(os.path.join(mcdir, "prguard-tick.log"), "w") as f:
        f.write("\n".join(lines) + "\n")
    _write_json(os.path.join(mcdir, "prguard.json"), {
        "generated": int(now * 1000), "prs": rows, "escalated": sorted(k for k, e in eps.items() if e.get("escalated")),
        "cards": {c: {"pr": r["pr"], "class": r["class"]} for r in rows for c in r["cards"]}})
    st["last"] = now
    _write_json(STATE, st)
    return rows


def escalated_keys(mcdir, now=None):
    """{"repo key#num"} mc-orphanheal leaves to the guard: PRs the guard escalated (run cap, always), and every PR a
    fresh (30 min) prguard.json lists, so the guard is the one PR healer and the two never race on one mc add."""
    try:
        pg = json.load(open(os.path.join(mcdir, "prguard.json")))
    except (OSError, ValueError):
        return set()
    if not isinstance(pg, dict):
        return set()
    keys = set(pg.get("escalated") or [])
    if (time.time() if now is None else now) * 1000 - float(pg.get("generated") or 0) < 1800e3:
        keys |= {f"{r.get('repo')}#{r.get('num')}" for r in pg.get("prs") or [] if isinstance(r, dict) and r.get("class") != "unknown"}
    return keys


# ---------- close guard (mc set/receipt done) ----------

def close_refusal(item, items, mcdir, running_path, followup=(), state_fn=None):
    """None when the card may close as done, else the refusal text. A card whose own PR (field `l`) is OPEN may not
    close unless a follow-up card that is not done owns it (--followup, or the receipt's followup), or another card
    that names the PR has a live job. An unknown PR state (gh error) lets the close through (the guard tick catches it)."""
    state_fn = state_fn or (lambda r, n: O.pr_state(r, n, timeout=15))
    by_id = {i.get("id"): i for i in items if i.get("id")}
    fu = [x for x in list(followup) + _links(receipt_of(mcdir, item.get("id")).get("followup")) if x]
    for rk, num, url in _keys(item.get("l")):
        if state_fn(rk, num) != "OPEN":
            continue
        if any((by_id.get(x) or {}).get("s") not in (None, "done") and x != item.get("id") for x in fu):
            continue
        rj = load_running(running_path)
        if any(job_live(o, rj) for o in O.owning_cards(items, rk, num, exclude=(item.get("id"),))):
            continue
        return (f"{item.get('id')}: its PR {url} is still OPEN (owner hard rule 2026-11-25: a PR is watched until it "
                f"merges or closes). Merge it, or close it with a reason (gh pr close {num} -R {rk.split(':')[-1]} -c "
                f"\"<why>\"), or name the card that finishes it in a receipt: mc receipt <card> done ... --followup <card> (a "
                f"card that is not done), or let a card with a live job own it. 'Superseded' is not enough while the PR is open.")
    return None
