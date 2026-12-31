"""Pane liveness, live_slots, reservations, lane routing, boat_only_gate, and coord_guard for mc-spawn (P0-3)."""
import atexit
import contextlib
import datetime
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


def _job_ctx(card, r, all_panes, *, deps):
    """Where the card's job ran: {cwd, task, label, workspace, stack, wt, boat_*} from spawned.jsonl (the receipt's
    pane first), worktrees.json and the live pane list."""
    import mc_boat
    rows = [e for e in deps.read_jsonl(deps.SPAWNED) if e.get("card") == card]
    e = next((x for x in reversed(rows) if r.get("pane") and x.get("pane") == r.get("pane")), None) or (rows[-1] if rows else {})
    pane = next((p for p in all_panes if p.get("pane_id") == (r.get("pane") or e.get("pane"))), {})
    cwd = e.get("cwd") or pane.get("cwd")
    wt = next((w for w in reversed(deps.reg_read()) if (e.get("worktree") and w.get("path") == e.get("worktree"))
               or (cwd and w.get("path") and deps.inside(cwd, w["path"]))), {})
    bw = e.get("boat_worker") if isinstance(e.get("boat_worker"), list) else None
    return {"cwd": cwd, "task": deps._orig_task(e.get("task") or wt.get("task")), "label": e.get("label") or wt.get("label"),
            "workspace": e.get("home_workspace") or e.get("workspace") or pane.get("workspace_id"), "stack": e.get("stack"), "wt": wt,
            "mode": e.get("mode"),
            "boat_env": e.get("boat_env") or (mc_boat.worker_arg(bw, "--env") if bw else None),
            "boat_worker": bw,
            "boat_branch": mc_boat.worker_arg(bw, "--branch") or e.get("boat_branch"),
            "boat_base": mc_boat.worker_arg(bw, "--base-branch"),
            "boat_model": mc_boat.worker_arg(bw, "--model"),
            "mac_branch": mc_boat.worker_arg(e.get("mac_worker"), "--branch"),  # card mac-lane-first: it has no rig folder
            "mac_base": mc_boat.worker_arg(e.get("mac_worker"), "--base"),
            "isolate": e.get("isolate")}

def panes_mod(*, deps):
    """kit/bin/mc_panes.py (dead OMP panes), one copy shared with mc-tabwatch."""
    kit = os.path.join(deps.HERE, "..", "kit", "bin")
    if kit not in sys.path:
        sys.path.insert(0, kit)
    import mc_panes
    return mc_panes

def disk_mod(*, deps):
    """kit/bin/mc_disk.py (rig root disk headroom guard), shared with mc-stallheal and mc-autogrind."""
    kit = os.path.join(deps.HERE, "..", "kit", "bin")
    if kit not in sys.path:
        sys.path.insert(0, kit)
    import mc_disk
    return mc_disk

def pane_pi(pane, *, deps):
    """Herdr process-info of a pane (memoized for this run)."""
    if pane not in deps._PI:
        deps._PI[pane] = (deps.herdr("pane", "process-info", "--pane", pane, check=False).get("result") or {}).get("process_info") or {}
    return deps._PI[pane]

def pane_fg(pane, *, deps):
    return _call(deps, "pane_pi", pane_pi, pane).get("foreground_processes") or []

def plain_shell(pane, *, deps):
    """The pane's foreground process is its own shell (shared via kit/bin/mc_panes.py)."""
    pi = _call(deps, "pane_pi", pane_pi, pane)
    return _call(deps, "panes_mod", panes_mod).is_plain_shell_fg(pi.get("foreground_processes"), shell_pid=pi.get("shell_pid"))

def dead_pane(p, *, deps):
    """Reason when `p` is a dead OMP pane (kit/bin/mc_panes.py, card fm-dead-pane-slots; includes crashed-to-shell), else None."""
    return _call(deps, "panes_mod", panes_mod).dead_pane(p, fg=getattr(deps, "pane_pi", lambda *_a, **_kw: pane_pi(*_a, deps=deps, **_kw)), include_crashed=True)

def pane_busy(p, *, deps):
    """The pane's agent works or waits for input: Herdr agent_status working/blocked, or OMP's spinner in the
    terminal title (the same test as mc-tabwatch looks_finished), unless it is a dead OMP pane (dead_pane: the
    turn ended in an error such as a given-up 429 retry, or a wake notice started no turn, hours ago)."""
    busy = p.get("agent_status") in ("working", "blocked") or bool(deps.SPINNER.search(p.get("terminal_title") or ""))
    return busy and not _call(deps, "dead_pane", dead_pane, p)

def pane_working(p, *, deps):
    """Canonical live-working check (kit/bin/mc_panes.py): actively working or streaming spinner, not dead."""
    return _call(deps, "panes_mod", panes_mod).pane_working(p, fg=getattr(deps, "pane_pi", lambda *_a, **_kw: pane_pi(*_a, deps=deps, **_kw)), include_crashed=True)

_STALE_PLANNED_QUIET_S = 600
_HERDR_ID = re.compile(r"w[A-Za-z0-9]+:[pt][A-Za-z0-9]+", re.I)  # a pane or tab id in a card's `job`; other tags are labels, codes or units (a label with this exact form is read as an id)

def _comma_key(text):
    """`text` in lower case, each comma-separated part trimmed, with a comma at both ends."""
    return "," + ",".join(x.strip() for x in str(text).lower().split(",") if x.strip()) + ","

def _pane_last_active_ms(c, pane_obj, running_by_id, *, deps):
    """Latest known activity time (epoch ms) for a pane from beat, running.json active, or session mtime (0 if none)."""
    best = 0
    try:
        best = max(best, int(c.get("beat") or 0))
    except (TypeError, ValueError):
        pass
    rj = running_by_id.get(pane_obj.get("pane_id")) if isinstance(pane_obj, dict) else None
    if isinstance(rj, dict) and rj.get("active"):
        try:
            best = max(best, int(datetime.datetime.fromisoformat(str(rj["active"]).replace("Z", "+00:00")).timestamp() * 1000))
        except Exception:
            pass
    sp = _call(deps, "panes_mod", panes_mod).session_path(pane_obj) if isinstance(pane_obj, dict) else None
    if sp:
        try:
            best = max(best, int(os.path.getmtime(sp) * 1000))
        except OSError:
            pass
    return best

def _is_abandoned_planned_pane(c, pane, ts, now_ms, tab_of, working_tabs, worker_panes, pane_by_id=None, running_by_id=None, *, deps):
    """Card fix-queued-already-running-limbo: structural abandonment check (no prose scraping). True iff `c` is
    `planned` or `backlog` (the two states mc-autogrind starts from; card spawn-abandoned-pane-backlog), never
    `running` or `partial`, past LAUNCH_HOLD_S, the pane is not actively working or driven by a
    live Boat/Mac worker, AND either (a) `pane` was already unlinked from `c['job']`, or (b) `pane` is non-working
    and quiet past _STALE_PLANNED_QUIET_S (600 s) so mc-spawn agrees with mc-autogrind during the 1-tick race before
    mc-autoclear unlinks `job` (avoiding spurious EXIT 7 + 30-min refusal backoff). A backlog card without
    `autostart` that the owner parked or that is his (mc_gates.owner_park) keeps a pane that it still links: a park does
    not end the job, and no rule moves that card back to `running`. `autostart` ends that protection, also when a gate
    note or a risk came later (such a note does not remove `autostart`). A label or code in `job` that cannot be read,
    because running.json has no row, no label or no code for the pane, counts as a link: (b) decides, or the owner park.
    A pane with the status `done` ends at once, except under the owner park."""
    if not isinstance(c, dict) or c.get("s") not in ("planned", "backlog"):
        return False
    if now_ms - ts < deps.LAUNCH_HOLD_S * 1000:
        return False
    tab = tab_of.get(pane, pane)
    if tab in working_tabs or pane in worker_panes:
        return False
    rj = (running_by_id or {}).get(pane) or {}
    names = [x for x in (pane, tab, rj.get("tabLabel"), rj.get("code")) if x]  # mc-autoclear accepts a label or code too
    import mc_gates
    tags = deps._tags(c.get("job"))
    unread = not (rj.get("tabLabel") and rj.get("code")) and any(not _HERDR_ID.fullmatch(t) and not mc_gates.is_unit_tag(t) for t in tags)
    # A label can have a comma, and mc stores such a `job` as a list of its parts: compare on comma boundaries.
    joined = _comma_key(",".join(tags))
    if not unread and not any(_comma_key(n) in joined for n in names):
        return True
    if c["s"] == "backlog":
        import mc_retry_cause
        # os.devnull: do not read the menus in asks.json for each slot count. A park answer counts here once mc wrote
        # parkedBy (at `mc set <id> backlog`); until then mc-autogrind, which reads asks.json, holds the card.
        if not mc_retry_cause.released(c) and mc_gates.owner_park(c, os.devnull):
            return False
    p_obj = (pane_by_id or {}).get(pane)
    if p_obj and p_obj.get("agent_status") == "done":
        return True
    act_ms = _call(deps, "_pane_last_active_ms", _pane_last_active_ms, c, p_obj, running_by_id or {})
    if act_ms > 0:
        return (now_ms - act_ms) >= _STALE_PLANNED_QUIET_S * 1000
    # No activity metadata available: fall back to spawn age >= _STALE_PLANNED_QUIET_S for blocked panes, and for any
    # pane whose link cannot be read (else such a card would stay live with no time limit)
    return bool(p_obj and (unread or p_obj.get("agent_status") == "blocked") and (now_ms - ts) >= _STALE_PLANNED_QUIET_S * 1000)

def dead_tab(tab, all_panes, *, deps):
    """Reason when every agent pane of `tab` (a tab id, or a pane id for a tab-less pane) is a dead OMP pane, else
    None. A running card whose job names such a tab holds no slot and no live job (card fm-dead-pane-slots)."""
    agents = [p for p in all_panes if (p.get("tab_id") or p.get("pane_id")) == tab
              and (p.get("agent") or _call(deps, "panes_mod", panes_mod).session_path(p))]
    whys = [_call(deps, "dead_pane", dead_pane, p) for p in agents]
    return whys[0] if whys and all(whys) else None

@contextlib.contextmanager
def slot_snapshot(*, deps):
    """Inside this block every slot count shares one `ps` read and one spawned.jsonl read; an inner block shares the
    outer one, and nothing is kept after the block. Use it only around counts that need no newer data: under
    slots_lock (spawned.jsonl is written only under that lock), or for one count (live_lane_counts). Card
    fm-spawn-drain-ps-lock, 2026-12-27: a drain with 8 waiting rows read both 233 times and held slots.lock 22-39 s of
    every minute, so each other start waited."""
    if getattr(deps, "_SNAP", None) is not None:
        yield
        return
    deps._SNAP = {}
    try:
        yield
    finally:
        deps._SNAP = None

def _snap(key, read, *, deps):
    """read(), kept for the rest of the open slot_snapshot block; outside a block it reads each time."""
    snap = getattr(deps, "_SNAP", None)
    if snap is None:
        return read()
    if key not in snap:
        snap[key] = read()
    return snap[key]

def spawned_rows(*, deps):
    """Rows of spawned.jsonl for a slot count (shared inside slot_snapshot: callers must not change them)."""
    return _snap("spawned", lambda: deps.read_jsonl(deps.SPAWNED), deps=deps)

def slot_worker_panes(*, deps):
    """_live_worker_panes for a slot count (shared inside slot_snapshot)."""
    return _snap("workers", lambda: _call(deps, "_live_worker_panes", _live_worker_panes), deps=deps)

def live_slots(stack, all_panes, cards, why=None, *, deps):
    """{card id (or pane id): tab id} for the jobs that hold a slot of `stack` now. One Herdr tab = one job session =
    one slot, also when several cards name it (count with len(set(held.values()))).
    A slot is held by (1) a running card whose `job` names a live pane/tab that is not a dead_tab, or (2) a live pane from spawned.jsonl
    whose card is not done and has no done/failed/non-CI blocked receipt since the spawn (a non-CI blocked receipt
    does not free it while that pane is busy: the job got its answer and works on; card sweep-dup-live-job), while
    one of these is true: a pane in its tab works or is blocked (pane_busy); the card's receipt since the spawn waits
    on CI; the spawn is younger than LAUNCH_HOLD_S (the agent has not started yet). A done/idle pane of a paused or
    partial card frees the slot (card fm-spawn-dead-slots, 2026-11-01: 6 finished Vertex tabs held 3 slots for hours).
    A CI wait that ci_watch saw end (every check finished) no longer holds the slot (card fm-ci-wait-no-resume).
    `why` (a dict) gets the reason per key: running, busy, ci or launch."""
    tab_of = {p.get("pane_id"): p.get("tab_id") or p.get("pane_id") for p in all_panes if p.get("pane_id")}
    live_tabs = set(tab_of.values())
    running = deps._json(os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.ITEMS), "running.json"), {})
    item_jobs = (running.get("itemJobs") if isinstance(running, dict) else None) or {}
    by_id = {c["id"]: c for c in cards}
    held = {}
    for c in cards:  # running cards whose job pane/tab is live (labels and codes resolved by running.json)
        if c.get("s") != "running" or not c.get("job") or deps.card_stack(c) != stack:
            continue
        hit = next((tab_of.get(t, t) for t in deps._tags(c["job"]) if t in tab_of or t in live_tabs), None) or \
            next((tab_of[p] for p in deps._tags(item_jobs.get(c["id"])) if p in tab_of), None)
        if hit and not _call(deps, "dead_tab", dead_tab, hit, all_panes):
            held[c["id"]] = hit
            if why is not None:
                why[c["id"]] = "running"
    pane_by_id = {p["pane_id"]: p for p in all_panes if p.get("pane_id")}
    running_by_id = {j.get("id"): j for j in (running.get("jobs") if isinstance(running, dict) else []) or [] if isinstance(j, dict) and j.get("id")}
    worker_panes = _call(deps, "slot_worker_panes", slot_worker_panes)
    working_tabs = {tab_of[p["pane_id"]] for p in all_panes if p.get("pane_id") and _call(deps, "pane_working", pane_working, p)}
    busy_tabs = {
        tab_of[p["pane_id"]]
        for p in all_panes
        if p.get("pane_id") and (_call(deps, "pane_busy", pane_busy, p) or p["pane_id"] in worker_panes)
    }
    now, ledger = deps._now_ms(), deps.ci_ledger()
    for e in _call(deps, "spawned_rows", spawned_rows):  # panes mc-spawn started: a CI wait keeps the slot after R11 unlinks the job
        pane, cid = e.get("pane"), e.get("card")
        if pane not in tab_of or (cid or pane) in held or e.get("startFailed"):
            continue
        c = by_id.get(cid) if cid else None
        if (e.get("stack") or (deps.card_stack(c) if c else None)) != stack:
            continue
        ts = int(e.get("tsMs") or 0)
        busy = tab_of[pane] in busy_tabs
        # a blocked receipt does not free the slot while the pane works on (card sweep-dup-live-job)
        if c and (c.get("s") == "done" or (deps.slot_freed_ms(cid) >= ts and not (busy and deps._receipt(cid).get("result") == "blocked"))):
            continue
        ci_ts = deps.ci_wait_ms(cid) if cid else None  # a CI-wait receipt without tsMs counts as written after the spawn
        ci_hold = ci_ts is not None and (ci_ts == 0 or ci_ts >= ts) and not deps.ci_wait_done(cid, ci_ts, ledger)
        if not ci_hold and _call(deps, "_is_abandoned_planned_pane", _is_abandoned_planned_pane, c, pane, ts, now, tab_of, working_tabs, worker_panes, pane_by_id, running_by_id):
            continue  # abandoned non-working pane on a planned or backlog card no longer holds a stack slot
        if not (busy or ci_hold or now - ts < deps.LAUNCH_HOLD_S * 1000):
            continue  # finished pane (done/idle) of a card that does not run and does not wait on CI
        held[cid or pane] = tab_of[pane]
        if why is not None:
            why[cid or pane] = "busy" if busy else "ci" if ci_hold else "launch"
    return held

def _live_worker_panes(*, deps):
    """Pane ids currently running a live mc-boat-worker or mc-mac-worker (`ps -eo args`). Never raises. A failed `ps`
    is tried once more: it shows no worker, and one read now serves each slot count of a drain (slot_snapshot)."""
    out = set()
    for _ in range(2):
        try:
            r = subprocess.run(["ps", "-eo", "args"], capture_output=True, text=True, timeout=5)
        except Exception:
            continue
        if r.returncode == 0:
            break
    else:
        return out
    for line in r.stdout.splitlines():
        if not re.search(r"(^|[\s/])(?:fm|mc)-(?:boat|mac)-worker(\s|$)", line):
            continue
        m = re.search(r"\s--pane[=\s]+(\S+)", line)
        if m:
            pane = m.group(1).strip("'\"")
            if pane:
                out.add(pane)
    return out

def _pid_alive(pid, *, deps):
    try:
        os.kill(int(pid), 0)
        return True
    except PermissionError:
        return True
    except Exception:
        return False

def reservations(stack=None, skip_qid=None, *, deps):
    """Live reservations (caller holds slots_lock): a spawn between its cap check and its spawned.jsonl record
    (kept while its pid lives), or a drained start (`qid`, kept LAUNCH_HOLD_S until the started spawn takes over).
    With `stack` (counting): an `own` reservation (a card that takes over its own CI-wait slot) is not counted."""
    now = deps._now_ms()
    rs = deps._json(deps.RESERVED, [])
    rs = [r for r in (rs if isinstance(rs, list) else []) if isinstance(r, dict) and (
        now - int(r.get("tsMs") or 0) < deps.LAUNCH_HOLD_S * 1000 if r.get("qid")
        else _call(deps, "_pid_alive", _pid_alive, r.get("pid")) and now - int(r.get("tsMs") or 0) < deps.RESERVE_MAX_S * 1000)]
    return [r for r in rs if (stack is None or (r.get("stack") == stack and not r.get("own")))
            and not (skip_qid and r.get("qid") == skip_qid)]

try:
    from mc_model_priority import DEFAULT_NEON_MODEL as _LANE_DEFAULT_MODEL, UNIFIED_MODEL_PRIORITY as _LANE_PRIORITY
except ImportError:
    _LANE_DEFAULT_MODEL, _LANE_PRIORITY = "anthropic/claude-opus-5-6", ("anthropic/claude-opus-5-6", "anthropic/claude-opus-5-5")

NEON_DEFAULTS = {"neonModel": _LANE_DEFAULT_MODEL, "neonCaps": {}, "neonDefaultCap": 0,
                 # Owner 2026-12-23 (card boat-antigravity-accounts-unknown-model): unified lane priority comes from
                 # config/model-priority.json (Opus 5.6 first; Google withdrew Gemini 4 Neon on 2026-12-20).
                 "neonModels": list(_LANE_PRIORITY),
                 # Per-stack Boat fairness cap: 95% of Boat sandboxes, always leaving >= 2 sandboxes free.
                 "boatMaxSandboxes": 20, "boatStackShare": 0.95, "boatMinReserve": 2,
                 # Card fm-spawn-rig-default-mac-overflow: omarchy-mac SSH overflow cap & optional global rig threshold.
                 "macOverflowMax": 64, "rigOverflowThreshold": 0,
                 # Owner 2026-12-27 (card mac-lane-first): a job tries a free Mac slot before Boat (mc_mac.mac_first_skip).
                 "macFirst": True,
                 # Separate Boat Claude lane removed (owner 2026-12-01): Boat shares unified model priority & live OMP usage.
                 "boatClaudeModel": "", "boatClaudeCaps": {}, "boatClaudeDefaultCap": 0}

def apply_neon_overrides(c, d, *, deps):
    """Apply explicit neonModel/neonModels overrides from raw config dict `d` onto merged config `c`.
    Because NEON_DEFAULTS/DEFAULTS populate neonModels with the unified priority list, an explicit neonModel
    without neonModels overrides neonModels (including "" to disable the lane), and an explicit empty
    neonModels list without a non-empty neonModel clears neonModel so lane_models(c) returns []."""
    if not isinstance(d, dict):
        return c
    if "neonModel" in d and "neonModels" not in d:
        nm = d["neonModel"].strip() if isinstance(d["neonModel"], str) else ""
        c["neonModel"] = nm
        c["neonModels"] = [nm] if nm else []
    elif "neonModels" in d and isinstance(d["neonModels"], list) and not any(
        isinstance(m, str) and m.strip() for m in d["neonModels"]
    ):
        nm = d.get("neonModel").strip() if isinstance(d.get("neonModel"), str) else ""
        if not nm:
            c["neonModels"] = []
            c["neonModel"] = ""
    return c

def neon_conf(now_ms=None, *, deps):
    """Lane settings. neonModel is the ACTIVE Antigravity lane model: the first of neonModels whose quota group is not
    paused in neon-lane.json (card lane-auto-group-switch), so a start never picks a used-up group."""
    d = deps._json(deps.AUTOGRIND_CONFIG, None)
    c = {k: (d.get(k, v) if isinstance(d, dict) else v) for k, v in NEON_DEFAULTS.items()}
    _call(deps, "apply_neon_overrides", apply_neon_overrides, c, d)
    import mc_agquota
    models = mc_agquota.lane_models(c)
    if models:
        c["neonModels"] = models
        c["neonModel"] = mc_agquota.active_model(models, deps._json(deps.NEON_LANE, {}) or {},
                                                 deps._now_ms() if now_ms is None else now_ms)
    return c

def is_neon(model, conf=None, *, deps):
    """A model of the Antigravity lane: one of neonModels, or any Antigravity model (a job started before the lane
    model changed still holds an Antigravity slot, never a rig Claude slot)."""
    import mc_agquota
    conf = conf or _call(deps, "neon_conf", neon_conf)
    models = mc_agquota.lane_models(conf)
    return bool(model and models and (model in models or mc_agquota.is_antigravity(model)))

def is_boat_claude(model, conf=None, *, deps):
    # Separate Boat Claude lane removed (owner 2026-12-01, card boat-unified-model-priority).
    return False

def lane_of(model, conf=None, *, deps):
    """"neon" (unified Boat/priority lane), "mac" (omarchy-mac overflow), or "claude" (rig lane)."""
    if model == "__mac__":
        return "mac"
    conf = conf or _call(deps, "neon_conf", neon_conf)
    return "neon" if _call(deps, "is_neon", is_neon, model, conf) else "claude"

def boat_stack_cap(stack, conf=None, *, deps):
    """Per-stack Boat fairness cap: 95% of Boat sandboxes, always reserving >= 1-2 sandboxes for other stacks."""
    c = conf or _call(deps, "neon_conf", neon_conf)
    if not c.get("neonModel"):
        return 0
    total = int(c.get("boatMaxSandboxes") or os.environ.get("MC_BOAT_MAX_SANDBOXES") or 20)
    if total <= 0:
        return 0
    share = float(c.get("boatStackShare") if c.get("boatStackShare") is not None else 0.95)
    reserve = int(c.get("boatMinReserve") if c.get("boatMinReserve") is not None else 2)
    by_share = int(total * share)
    by_reserve = max(1, total - reserve) if total > reserve else 1
    return max(1, min(by_share, by_reserve))

def neon_cap(stack, conf=None, *, deps):
    return _call(deps, "boat_stack_cap", boat_stack_cap, stack, conf)

def boat_claude_cap(stack, conf=None, *, deps):
    return 0

def lane_cap(stack, model, conf=None, *, deps):
    lane = _call(deps, "lane_of", lane_of, model, conf)
    return _call(deps, "neon_cap", neon_cap, stack, conf) if lane == "neon" else _call(deps, "boat_claude_cap", boat_claude_cap, stack, conf) if lane == "boatclaude" \
        else deps.stack_caps().get(stack)

def boat_tabs(*, deps):
    """Tabs and panes of Boat jobs (spawned.jsonl mode boat). p0 2026-11-22 (card boat-claude-login-bundle): a Boat job
    without a Boat Claude model runs on Antigravity, not on the rig's Claude login, so it never fills the rig Claude
    lane ("vertex 24/9" counted Boat jobs as rig Claude jobs and blocked every queued start)."""
    out = set()
    for e in _call(deps, "spawned_rows", spawned_rows):
        if e.get("mode") == "boat":
            out.update(x for x in (e.get("tab"), e.get("pane")) if x)
    return out

def mac_tabs(*, deps):
    """Tabs and panes of omarchy-mac overflow jobs (spawned.jsonl mode mac)."""
    out = set()
    for e in _call(deps, "spawned_rows", spawned_rows):
        if e.get("mode") == "mac":
            out.update(x for x in (e.get("tab"), e.get("pane")) if x)
    return out

def held_lane(key, tab, mod, conf, btabs, mtabs=None, *, deps):
    """Lane of one live_slots() entry: Boat -> "neon", Mac overflow -> "mac", local rig -> "claude"."""
    if mtabs is None:
        mtabs = _call(deps, "mac_tabs", mac_tabs)
    if tab in mtabs or key in mtabs:
        return "mac"
    return "neon" if (tab in btabs or key in btabs) else "claude"

def lane_split(held, cards, model, conf=None, btabs=None, mtabs=None, *, deps):
    """The part of live_slots() `held` in the same lane as `model` (a key that is no card counts as Claude)."""
    conf = conf or _call(deps, "neon_conf", neon_conf)
    btabs = _call(deps, "boat_tabs", boat_tabs) if btabs is None else btabs
    mtabs = _call(deps, "mac_tabs", mac_tabs) if mtabs is None else mtabs
    mod = {c["id"]: c.get("model") for c in cards}
    want = _call(deps, "lane_of", lane_of, model, conf)
    return {k: t for k, t in held.items() if _call(deps, "held_lane", held_lane, k, t, mod, conf, btabs, mtabs) == want}

def live_lane_counts(all_panes, cards, res=None, conf=None, *, deps):
    """Global active job counts across all stacks by lane: {"claude": rig_local, "neon": boat, "mac": mac_overflow}.
    A Mac job that only waits for CI is not counted: nothing of it runs on the Mac (card mac-ram-gate). It counts when
    its card started again after that receipt in another live tab: live_slots names only one tab for each card."""
    conf = conf or _call(deps, "neon_conf", neon_conf)
    tabs_by_lane = {"claude": set(), "neon": set(), "mac": set()}
    with _call(deps, "slot_snapshot", slot_snapshot):  # one count for each stack, all from the same reads
        btabs, mtabs = _call(deps, "boat_tabs", boat_tabs), _call(deps, "mac_tabs", mac_tabs)
        mod = {c["id"]: c.get("model") for c in cards}
        rows = _call(deps, "spawned_rows", spawned_rows)
        stacks = {deps.card_stack(c) for c in cards if c.get("s") == "running"} | {
            deps.job_stack(e.get("stack")) for e in rows if e.get("stack")
        }
        tab_of = {p.get("pane_id"): p.get("tab_id") or p.get("pane_id") for p in all_panes if p.get("pane_id")}
        newest = {e["card"]: (tab_of[e["pane"]], int(e.get("tsMs") or 0))
                  for e in rows if e.get("card") and e.get("pane") in tab_of}

        def waits_for_ci(cid, tab):
            last_tab, last_ms = newest.get(cid, (tab, 0))
            return last_tab == tab or not 0 < (deps.ci_wait_ms(cid) or 0) < last_ms
        for st in stacks:
            why = {}
            for k, tab in _call(deps, "live_slots", live_slots, st, all_panes, cards, why).items():
                ln = _call(deps, "held_lane", held_lane, k, tab, mod, conf, btabs, mtabs)
                if ln != "mac" or why.get(k) != "ci" or not waits_for_ci(k, tab):
                    tabs_by_lane[ln].add(tab)
    rs = _call(deps, "reservations", reservations) if res is None else res
    by_id = {c["id"]: c for c in cards}
    counts = {ln: len(tabs_by_lane[ln]) for ln in tabs_by_lane}
    for r in rs:
        # handoff: a --queue hand-off starts nothing, so it uses no lane. placed: the tab of this start is counted above.
        if r.get("own") or r.get("handoff") or r.get("placed"):
            continue
        ln = _call(deps, "lane_of", lane_of, _call(deps, "row_lane_model", row_lane_model, r, conf, by_id), conf)
        counts[ln] = counts.get(ln, 0) + 1
    return counts

CLAUDE_ONLY_RE = re.compile(r"\b(research|review|egm|backtest|study|audit|strategy|trading method|risk model|evals?|semantic[- ]layer)\b", re.I)

def neon_eligible(c, task_text="", *, deps):
    """Owner 2026-12-01 (card boat-unified-model-priority): no job is pinned to a specific provider."""
    return True

def spill_models(r, by_id, conf, now_ms=None, *, deps):
    """Deprecated compatibility helper (card fix-main-ci-boat-unified-model-priority): no longer called by
    drain_queue() because unified model priority (74a38ee/b3bc8e6) maps Boat jobs to "neon" and rig jobs to "claude"
    directly in lane_model(), with no cross-lane spill."""
    if r.get("model") or not r.get("card"):
        return []
    import mc_boat
    c = deps._card_for_boat(r["card"], by_id) or {}
    now = now_ms if now_ms is not None else deps._now_ms()
    out = []
    text = deps._read_task_with_orig(r.get("task"))
    import mc_agquota  # one pause per Antigravity quota group (card usage-antigravity-quota-groups)
    npause = mc_agquota.pause_until(deps._json(os.path.join(deps.STATE, "neon-lane.json"), {}) or {},
                                    mc_agquota.model_group(conf.get("neonModel")))
    if conf.get("neonModel") and now >= npause and _call(deps, "neon_eligible", neon_eligible, c, text):
        out.append(conf["neonModel"])
    prof = os.path.join(deps.HOME, ".omp", "profiles", mc_boat.BOAT_CLAUDE_PROFILE, "agent", "agent.db")
    if conf.get("boatClaudeModel") and os.path.isfile(prof) and mc_boat.boat_claude_open(now)[0]:
        try:
            if mc_boat.resolve_boat_env(
                r.get("boat") or os.environ.get("MC_BOAT_MODE", "auto"),
                r.get("cwd"),
                card=c,
                card_id=r.get("card"),
                stack=r.get("stack"),
                task_text=text,
                label=r.get("label") or "",
                receipt=deps._receipt(r["card"]) if r.get("card") else None,
            ):
                out.append(conf["boatClaudeModel"])
        except ValueError:
            pass
    return out

def lane_model(model, boat, cwd, conf=None, *, card=None, card_id=None, task_text="", label="", receipt=None, stack=None, boat_only=False, deps):
    """(lane model, start model) for a job (review of card boat-claude-login-bundle). A job counts in the lane it really
    uses: a Boat job without a lane model runs on the sandbox's Antigravity default, so it counts as Neon; a Boat Claude
    model without a Boat route (Boat off, no env, or local-only card) starts on the rig's own model (None, rig Claude
    lane). A paused Boat Claude lane keeps the model: the lane then has 0 free slots and the job waits (lane_paused).
    Without a working Claude login on Boat (card boat-claude-login-zero-credentials) a Claude job takes the next open
    lane model of another provider, else it starts on the rig; a boat-only job keeps the lane and waits."""
    import mc_boat
    conf = conf or _call(deps, "neon_conf", neon_conf)
    # Evaluate local-only rules BEFORE _ENV_CACHE so per-card/task attributes never poison repo->env cache entries.
    mode = boat if boat is not None else os.environ.get("MC_BOAT_MODE", "auto")
    if mc_boat.local_only_reason(card=card, card_id=card_id, stack=stack, task_text=task_text, label=label, receipt=receipt, cwd=cwd) or (
        str(mode or "").strip().lower() == "auto" and mc_boat.rig_bound_reason(task_text, boat_only=mc_boat.card_boat_only(card))
    ):
        env = None
    else:
        key = (boat, cwd, os.path.exists(mc_boat.BOAT_OFF_FLAG))
        if key not in deps._ENV_CACHE:
            try:
                deps._ENV_CACHE[key] = mc_boat.resolve_boat_env(
                    boat if boat is not None else os.environ.get("MC_BOAT_MODE", "auto"), cwd
                )
            except ValueError:
                deps._ENV_CACHE[key] = None
        env = deps._ENV_CACHE[key]
    def route(m):
        if not (env and mc_boat.is_claude_model(m) and mc_boat.boat_claude_login_down(deps._now_ms(), m)):
            return (m if env else None), m
        import mc_agquota
        st, now = deps._json(deps.NEON_LANE, {}) or {}, deps._now_ms()
        models = mc_agquota.lane_models(conf)
        # A Claude model outside the lane list is an explicit choice: it keeps its model and starts on the rig.
        other = next((x for x in models if not mc_boat.is_claude_model(x)
                      and now >= mc_agquota.pause_until(st, mc_agquota.model_group(x))), None) if m in models else None
        if other:
            return other, other
        return (m if boat_only or mc_boat.card_boat_only(card) else None), m
    if _call(deps, "is_neon", is_neon, model, conf):
        # Unified priority: a model whose quota group is paused moves to the active priority model.
        import mc_agquota
        model = mc_agquota.start_model(model, mc_agquota.lane_models(conf), deps._json(deps.NEON_LANE, {}) or {}, deps._now_ms())
        return route(model)
    if not model and conf.get("neonModel"):
        # Unified model priority across BOTH rig and Boat: Gemini 4 Neon first, then Opus 5.5 (any provider).
        # First element is the lane slot (Boat vs rig); second element is the start model.
        return route(conf["neonModel"])
    return route(model)

def lane_paused(lane, now_ms=None, *, deps):
    """True while the Boat Claude lane is paused by a Claude limit or a login failure, or while every quota group of
    the Antigravity lane is paused (card lane-auto-group-switch review: a queue drain or a direct mc-spawn start must not
    launch an Antigravity job on a used-up group; the start queues until a group opens)."""
    now = deps._now_ms() if now_ms is None else now_ms
    if lane == "neon":
        import mc_agquota
        models = mc_agquota.lane_models(_call(deps, "neon_conf", neon_conf, now))
        return bool(models) and mc_agquota.lane_until(models, deps._json(deps.NEON_LANE, {}) or {}) > now
    if lane != "boatclaude":
        return False
    import mc_boat
    return not mc_boat.boat_claude_open(now)[0]

def boat_claude_wait(model, now_ms=None, *, deps):
    """Why a Boat start with this lane model would exit at once, else None: a Claude model while the Boat Claude token
    waits for its refresh (card fix-boat-refresh-wait-phantom-starts), or Boat has no working Claude login (only a
    boat-only job still has a Claude lane model then, see lane_model). `model` is the lane model: None = a rig start."""
    import mc_boat
    if not mc_boat.is_claude_model(model):
        return None
    now = deps._now_ms() if now_ms is None else now_ms
    wait = mc_boat.boat_claude_login_down(now, model) or mc_boat.boat_claude_refresh_wait(now)
    return f"Boat Claude {wait}" if wait else None

# Card fm-spawn-queue-wait-reason: a lane pause reason is free text ("login: ...", "paused until 2026-12-31"). In a card
# note such words are an mc-autogrind hold (paused, date, secrets), so the note gets only the fixed text of its cause.
LANE_PAUSE_NOTES = (  # first match wins; the writers are in mc_autogrind_lanes.py and mc_agquota.exhausted
    (re.compile(r"^ag-disabled:", re.I), "the Antigravity account is disabled"),
    (re.compile(r"^probe failed:", re.I), "the last model check failed"),
    (re.compile(r"used up|\bquota\b|RESOURCE_EXHAUSTED|rate.?limit|\b429\b", re.I), "usage limit reached"),
)
LANE_PAUSE_OTHER = "the reason is in mc-spawn.log"

def lane_hold(stack, lane, wait=None, paused=False, *, deps):
    """Why a lane has 0 slots for `stack` (card fm-spawn-queue-wait-reason): {"why": the recorded reason, redacted, for
    stderr, log and alerts; "note": fixed words for the card note; "ends": when the job can start}. The caller passes
    what made the cap 0: `wait` = the text of boat_claude_wait() (it wins), `paused` = lane_paused(lane). Nothing is
    checked again here, so a pause that ends meanwhile never turns into another cause."""
    import mc_agquota
    import mc_boat
    line = lambda s: " ".join(mc_boat.redact(str(s or "")).split())[:200]
    if str(wait or "").startswith("Boat Claude login:"):
        # "login" or "sign-in" in a card note is an mc-autogrind hold (secrets), so the note names no cause.
        return {"why": line(wait), "note": f"Boat cannot run Claude now; {LANE_PAUSE_OTHER}",
                "ends": f"Boat can run Claude again and stack {stack} has a free slot"}
    if wait:
        return {"why": line(wait), "note": "Boat Claude waits for its token refresh (running Boat Claude jobs still use the old token)",
                "ends": f"that wait ends and stack {stack} has a free slot"}
    if paused:
        now = deps._now_ms()
        st = deps._json(deps.NEON_LANE, {}) or {}
        models = mc_agquota.lane_models(_call(deps, "neon_conf", neon_conf, now))
        # The lane closes only when every quota group is paused, and each group has its own reason: name them all.
        raws = {g: mc_agquota.pause_why(st, g) for g in dict.fromkeys(map(mc_agquota.model_group, models))}
        causes = dict.fromkeys(next((t for rx, t in LANE_PAUSE_NOTES if rx.search(w)), LANE_PAUSE_OTHER) for w in raws.values())
        until = mc_agquota.lane_until(models, st)
        # "12-26 14:05 EST" (rig time): no year and no "until", so the note never becomes a date gate. A far time (a typed
        # "forever" value) is not formatted: a year above 9999 raises and would stop the whole queue drain.
        at = "now" if until <= now else "more than a year away" if until - now > 365 * 86400_000 else \
            datetime.datetime.fromtimestamp(until / 1000).astimezone().strftime("%m-%d %H:%M %Z")
        return {"why": f"the Boat lane is paused, planned opening {at} ("
                       + "; ".join(f"{g}: {line(w) or 'no reason recorded'}" for g, w in raws.items()) + ")",
                "note": f"the Boat lane is closed: {' and '.join(causes)}; planned opening {at}",
                "ends": f"the lane opens and stack {stack} has a free slot"}
    name = "Boat" if lane == "neon" else lane
    return {"why": f"the {name} lane has no slots for stack {stack} (its cap is 0 in the settings)",
            "note": f"the {name} lane has no slots for stack {stack} in the settings", "ends": "the settings give the lane slots"}

def row_lane_model(r, conf=None, by_id=None, *, deps):
    """The lane model of a queue or reservation row: its saved laneModel, else worked out from model/boat/cwd/card."""
    if "laneModel" in r:
        return r.get("laneModel")
    if not r.get("cwd"):
        return r.get("model")
    cid = r.get("card")
    c = deps._card_for_boat(cid, by_id) if cid else None
    txt = deps._read_task_with_orig(r.get("task")) if r.get("task") else ""
    return _call(deps, "lane_model", lane_model, 
        r.get("model"), r.get("boat"), r.get("cwd"), conf,
        card=c, card_id=cid, task_text=txt, label=r.get("label") or "",
        receipt=deps._receipt(cid) if cid else None,
        stack=deps.job_stack(r.get("stack")) if r.get("stack") else None, boat_only=bool(r.get("boatOnly")),
    )[0]

def lane_rows(rows, model, conf=None, by_id=None, *, deps):
    """Reservations or queue rows in the same lane as `model`."""
    conf = conf or _call(deps, "neon_conf", neon_conf)
    want = _call(deps, "lane_of", lane_of, model, conf)
    return [r for r in rows if _call(deps, "lane_of", lane_of, _call(deps, "row_lane_model", row_lane_model, r, conf, by_id), conf) == want]

def own_ci_slot(card, why, cards, res, *, deps):
    """The card holds a slot only through its own idle CI wait (and is not running): its new job (a resume) takes
    over that slot instead of queueing behind it (card fm-ci-wait-no-resume). Only one start per card: a live
    reservation of the card (`res`, a start in flight) means the slot is already taken."""
    # guard reservations (coord_guard) mark a start in this process; a parallel start of the card was refused there
    if not card or why.get(card) != "ci" or any(r.get("card") == card and not r.get("guard") for r in res):
        return False
    return next((c.get("s") for c in cards if c.get("id") == card), None) != "running"

def _write_reserved(rs, *, deps):
    tmp = deps.RESERVED + ".tmp"
    with open(tmp, "w") as f:
        json.dump(rs, f)
    os.replace(tmp, deps.RESERVED)

def _slot_recorded(remote=False, *, deps):
    """The spawned.jsonl record of this start holds its slot now, so its reservations go. Caller holds slots_lock.
    The guard row of a local start stays until this process ends, marked `placed` (no second slot): a start can take
    longer than LAUNCH_HOLD_S, and until the card is `running` only the guard keeps a second start of it out. A Boat or
    Mac start gives it back: its worker can start the job again on the rig while this process still runs."""
    rs, me = _call(deps, "reservations", reservations), os.getpid()
    keep = [{**r, "placed": True} if r.get("pid") == me and r.get("guard") else r for r in rs
            if r.get("pid") != me or r.get("qid") or (r.get("guard") and not remote)]
    if keep != rs:
        _call(deps, "_write_reserved", _write_reserved, keep)

def release_slot(*, deps):
    with deps.slots_lock():
        rs = _call(deps, "reservations", reservations)
        mine = [r for r in rs if r.get("pid") == os.getpid() and not r.get("qid")]
        if mine:
            _call(deps, "_write_reserved", _write_reserved, [r for r in rs if not (r.get("pid") == os.getpid() and not r.get("qid"))])

EXIT_MOVED = 3  # card moved (e.g. closed to done) while mc-spawn ran; matches kit/bin/mc MOVED = 3 (card fm-spawn-cas-set)

def _card_is_done(card, cards=None, *, deps):
    """True when card exists in items.json (or supplied cards list) with status 'done'."""
    if not card:
        return False
    if cards is None:
        cards = deps.card_list()
    c = next((x for x in cards if x.get("id") == card), None)
    return bool(c and c.get("s") == "done")

def _drop_queued(qid=None, card=None, skip_qid=None, *, deps):
    """Remove matching queue rows (and optional drain reservation) under slots_lock without creating empty QUEUE."""
    removed = False
    with deps.slots_lock():
        rows = deps.read_jsonl(deps.QUEUE)
        keep = [r for r in rows if not ((bool(qid) and r.get("id") == qid) or (bool(card) and r.get("card") == card))]
        if len(keep) != len(rows):
            deps.write_jsonl(deps.QUEUE, keep)
            removed = True
        if skip_qid:
            _call(deps, "_write_reserved", _write_reserved, _call(deps, "reservations", reservations, skip_qid=skip_qid))
    return removed

def _cleanup_worktree(p, *, deps):
    """Remove a worktree, branch, and worktrees.json registry entry created for this start."""
    deps.unlink_shared(p["worktree"])
    deps.git(p["from"], "worktree", "remove", "--force", p["worktree"], check=False)
    if p.get("start") != p["branch"]:  # a branch that existed before this start holds earlier work
        deps.git(p["from"], "branch", "-D", p["branch"], check=False)
    deps.reg_update(lambda d: d.update(worktrees=[w for w in d["worktrees"] if w.get("path") != p["worktree"]]))

EXIT_DUPLICATE = 7  # the card already has a live job (card agent-coordination-protocol)

EXIT_CLAIMED = 8  # a resource on the task file's Claims: line is held by another live job

EXIT_ARCHIVED = 9  # origin archived on GitHub, no mc.liveCheckout (card fm-spawn-archived-remote-worktree)

EXIT_BOAT_ONLY = 10  # boat-only start without a Boat route (card boat-only-guard-and-watchdog); same as mc_boat.EXIT_BOAT_ONLY

EXIT_FRESH_CAP = 11  # fresh-attempt counterfactual retry cap exceeded (AMS P1.1, max 2 per card)

EXIT_DISK_LOW = 12  # rig root disk headroom below critical/hard_floor (card job-stall-sigbus-zombie-pane-audit)

FRESH_ATTEMPT_CAP = 2

def boat_only_gate(args, env, why, *, deps):
    """Card boat-only-guard-and-watchdog (owner 2026-11-28, "Boat servers ONLY"): EXIT_BOAT_ONLY when a boat-only start
    (--boat-only, or card boatOnly 1) has no Boat env, else None. Fail closed: nothing was created yet; claims and slot
    reservations go back through the atexit handlers. Logged, written to refused.jsonl (mc-autogrind reads it) and
    printed; a queue drain requeues it (requeue_front), so the start waits and is never moved to the rig."""
    if not getattr(args, "boat_only", False):
        return None
    import mc_boat
    msg = mc_boat.boat_only_refusal(env, why, getattr(args, "card", None))
    if not msg:
        return None
    if not args.dry_run:
        deps.log(f"REFUSED {args.label}: boat-only {args.card or args.label} has no Boat route ({str(why or '')[:200]})")
    deps.record_refusal(args, EXIT_BOAT_ONLY, msg)
    print(msg, file=sys.stderr)
    return EXIT_BOAT_ONLY

def coord_mod(*, deps):
    """kit/bin/mc_coord.py (claims, board), one copy shared with mc and mc-coord."""
    kit = os.path.join(deps.HERE, "..", "kit", "bin")
    if kit not in sys.path:
        sys.path.insert(0, kit)
    import mc_coord
    return mc_coord

def bot_run(card, cards, own=None, *, deps):
    """The Discord bot run (kit/bin/mc_botruns.py) that works on the card now, else None (card
    autogrind-dup-of-bot-run). A start that such a run asks for itself is never held by that run: `own` is its id
    (None = OMP_GATE_RUN; launch_queued sets it again for a start that waited in the queue). A job of the
    card that leaves Boat or the Mac may start again at any time: it asks from its own pane, and only once."""
    kit = os.path.join(deps.HERE, "..", "kit", "bin")
    if kit not in sys.path:
        sys.path.insert(0, kit)
    import mc_botruns
    runs = mc_botruns.active(deps._now_ms()) if card else []
    if not runs:
        return None
    c = next((x for x in cards if x.get("id") == card), None)
    run = mc_botruns.run_of(card, c, runs, mc_botruns.starts(deps.SPAWNED), own=os.environ.get("OMP_GATE_RUN") if own is None else own)
    return None if run and (card, os.environ.get("HERDR_PANE_ID")) in _moved_panes() else run

def claim_holder(card, all_panes, cards, *, deps):
    """The pane of a live claim of the card (mc_coord.split_live: no receipt since the claim, beat in 30 min, card
    not done) whose pane (or tab) still exists in Herdr, else None (card sweep-dup-live-job, 2026-11-05).
    Any existing pane counts, also an idle one: Herdr shows working OMP panes as idle, and the claim is already
    kept alive only by beats and pane activity. A wrong refusal delays a spawn with a clear message; a missed one
    puts two jobs on one deploy. The caller's own pane is skipped (Chief may claim for a card before it spawns
    it). Bad coord.json data never breaks a spawn: then no claim counts."""
    alias = {}  # lowercase pane/tab id -> pane id (a claim may name a tab)
    for p in all_panes:
        if p.get("pane_id"):
            for v in (p.get("tab_id"), p.get("pane_id")):
                if v:
                    alias[str(v).lower()] = p["pane_id"]
    if not alias:  # Herdr did not answer: no proof that a holder pane exists
        return None
    me = str(os.environ.get("HERDR_PANE_ID") or "").lower()
    try:
        moved = _moved_panes()
        fc = _call(deps, "coord_mod", coord_mod)
        running = os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.ITEMS), "running.json")
        receipts = os.environ.get("MC_SPAWN_RECEIPTS") or os.path.join(os.path.dirname(deps.ITEMS), "receipts")
        now = fc.now_ms()
        d = fc.read(fc.path_for(deps.ITEMS))
        num = lambda v: isinstance(v, (int, float)) or (isinstance(v, str) and v.isdigit()) or v is None
        claims = d.get("claims") if isinstance(d.get("claims"), list) else []
        d["claims"] = [c for c in claims if isinstance(c, dict) and c.get("card") == card and "resource" in c
                       and num(c.get("ts")) and num(c.get("renewed"))]  # one bad entry must not hide the others
        live, _ = fc.split_live(d, {x["id"]: x for x in cards if x.get("id")},
                                lambda x: fc.receipt_ms(receipts, x), set(alias), now, fc.job_activity(running, now))
        tab_of = {p.get("pane_id"): p.get("tab_id") or p.get("pane_id") for p in all_panes if p.get("pane_id")}
        card_obj = next((x for x in cards if x.get("id") == card), None)
        for c in live:
            pane = str(c.get("pane") or "").lower()
            if pane in alias and alias[pane].lower() != me:
                holder = alias[pane]
                if (card, holder) in moved:
                    continue
                if card_obj and card_obj.get("s") != "running" and _call(deps, "dead_tab", dead_tab, tab_of.get(holder, holder), all_panes):
                    continue
                return holder
    except Exception as e:
        deps.log(f"claims: claim_holder({card}) failed: {e!r}")
    return None

def _moved_panes():
    """(card, pane) of Mac jobs that went back to the rig (card mac-worker-antigravity-license) and of Boat jobs that
    found no Claude login (card boat-claude-login-zero-credentials) or no paid time (card
    boat-out-of-hours-rig-fallback): their worker starts the replacement itself, so the
    old pane must not refuse it."""
    import mc_boat
    return mc_boat.all_moved_panes()

def card_live_job(card, all_panes, cards, skip_qid=None, *, deps):
    """The live job of a card (pane/tab id or 'starting: <label>'), or None. Card agent-coordination-protocol: one
    live job per card (vertex-phases ran in several panes at once; daytrader-gaps ran twice). Live = (1) the card is
    running and its job names a live pane/tab that is not a dead_tab, (2) a pane mc-spawn started for the card works (pane_busy) or is
    younger than LAUNCH_HOLD_S, with no done/failed receipt since (a blocked receipt does not end it while that pane
    is busy: the job got its answer and works on), (3) a live claim of the card names an existing pane
    (claim_holder; card sweep-dup-live-job), (4) another mc-spawn for the card is between its checks and its
    spawned.jsonl record (reservation), or (5) a Discord bot run works on it (bot_run). The pane of a Mac job that went
    back to the rig is no live job.
    Caller holds slots_lock."""
    if not card:
        return None
    moved = _moved_panes()
    tab_of = {p.get("pane_id"): p.get("tab_id") or p.get("pane_id") for p in all_panes if p.get("pane_id")}
    live_tabs = set(tab_of.values())
    c = next((x for x in cards if x.get("id") == card), None)
    if c and c.get("s") == "running" and c.get("job"):
        running = deps._json(os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.ITEMS), "running.json"), {})
        item_jobs = (running.get("itemJobs") if isinstance(running, dict) else None) or {}
        hit = next((t for t in deps._tags(c["job"]) if t in tab_of or t in live_tabs), None) or \
            next((p for p in deps._tags(item_jobs.get(card)) if p in tab_of), None)
        if hit and not any((card, p) in moved for p, t in tab_of.items() if hit in (p, t)) \
                and not _call(deps, "dead_tab", dead_tab, tab_of.get(hit, hit), all_panes):
            return hit
    pane_by_id = {p["pane_id"]: p for p in all_panes if p.get("pane_id")}
    running_snap = deps._json(os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.ITEMS), "running.json"), {})
    running_by_id = {j.get("id"): j for j in (running_snap.get("jobs") if isinstance(running_snap, dict) else []) or [] if isinstance(j, dict) and j.get("id")}
    worker_panes = _call(deps, "_live_worker_panes", _live_worker_panes)
    working_tabs = {tab_of[p["pane_id"]] for p in all_panes if p.get("pane_id") and _call(deps, "pane_working", pane_working, p)}
    busy_tabs = {
        tab_of[p["pane_id"]]
        for p in all_panes
        if p.get("pane_id") and (_call(deps, "pane_busy", pane_busy, p) or p["pane_id"] in worker_panes)
    }
    now = deps._now_ms()
    blocked = deps._receipt(card).get("result") == "blocked"
    for e in deps.read_jsonl(deps.SPAWNED):
        pane = e.get("pane")
        if e.get("card") != card or pane not in tab_of or (card, pane) in moved or e.get("startFailed"):
            continue
        ts = int(e.get("tsMs") or 0)
        if _call(deps, "_is_abandoned_planned_pane", _is_abandoned_planned_pane, c, pane, ts, now, tab_of, working_tabs, worker_panes, pane_by_id, running_by_id):
            continue
        busy = tab_of[pane] in busy_tabs
        if (c and c.get("s") == "done") or (deps.slot_freed_ms(card) >= ts and not (blocked and busy)):
            continue
        if busy or now - ts < deps.LAUNCH_HOLD_S * 1000:
            return pane
    if not (c and c.get("s") == "done"):
        hit = _call(deps, "claim_holder", claim_holder, card, all_panes, cards)
        if hit:
            return hit
    r = next((r for r in _call(deps, "reservations", reservations, skip_qid=skip_qid) if r.get("card") == card and r.get("pid") != os.getpid()), None)
    if r:
        return f"starting: {r.get('label')}"
    run = None if c and c.get("s") == "done" else _call(deps, "bot_run", bot_run, card, cards)
    if run:
        import mc_botruns
        return mc_botruns.label(run)
    return None

def coord_guard(args, all_panes, text, *, deps):
    """Card agent-coordination-protocol. Refuse a spawn whose card already has a live job (EXIT_DUPLICATE) or whose
    task file Claims: resources another live job holds (EXIT_CLAIMED). On success (not --dry-run) the card's claims
    are taken at once (pane filled in after the tab exists) and a per-card reservation blocks a parallel spawn of
    the same card until spawned.jsonl records this one. A --queue hand-off with a held claim is queued by spawn(), so it
    gets the reservation too: the drain keeps its new entry until the card is set (card mc-drain-reads-cards-in-lock).
    -> (rc, message) or None."""
    fc = _call(deps, "coord_mod", coord_mod)
    want, bad = fc.task_claims(text)
    if bad:
        return 5, (f"mc-spawn: refused: task file Claims: line has unknown resource(s) {', '.join(bad)}; {fc.HELP}")
    if want and not args.card:
        return 5, "mc-spawn: refused: the task file has a Claims: line, so --card is required (claims belong to a card)"
    cards = deps.card_list()
    if args.card and _call(deps, "_card_is_done", _card_is_done, args.card, cards):
        return EXIT_MOVED, f"mc-spawn: aborted: card {args.card} is already done. Nothing was created."
    hits = []
    with deps.slots_lock():
        dup = _call(deps, "card_live_job", card_live_job, args.card, all_panes, cards, skip_qid=args.queue_id)
        if dup:
            c = next((x for x in cards if x.get("id") == args.card), {})
            import mc_botruns
            if dup.startswith(mc_botruns.LABEL):
                return EXIT_DUPLICATE, (f"mc-spawn: refused: card {args.card} already has a live job ({dup}). One live job "
                                        "per card. Wait until that run ends, or stop it with ❌ Stop in its channel, then spawn again.")
            link = fc.channel_link(dup if deps.PANE_ID.match(str(dup)) else None, c)
            return EXIT_DUPLICATE, (
                f"mc-spawn: refused: card {args.card} already has a live job ({dup}"
                + (f", channel {link}" if link else "") + "). One live job per card. Talk to that job (its channel), "
                f"or end it first (`mc stop {args.card} <reason>` or its receipt), then spawn again.")
        if want:
            by_id = {x["id"]: x for x in cards}
            live_p = {str(v).lower() for p in all_panes for v in (p.get("pane_id"), p.get("tab_id")) if v} or None
            receipts = os.environ.get("MC_SPAWN_RECEIPTS") or os.path.join(os.path.dirname(deps.ITEMS), "receipts")
            path, now = fc.path_for(deps.ITEMS), fc.now_ms()
            active = fc.job_activity(os.environ.get("MC_SPAWN_RUNNING") or os.path.join(os.path.dirname(deps.ITEMS), "running.json"), now)
            if args.dry_run:
                d = fc.read(path)
                live, _ = fc.split_live(d, by_id, lambda x: fc.receipt_ms(receipts, x), live_p, now, active)
                hits = fc.conflicts(live, args.card, want)
            else:
                with fc.locked(path) as d:
                    live, _ = fc.split_live(d, by_id, lambda x: fc.receipt_ms(receipts, x), live_p, now, active)
                    d["claims"] = live
                    hits = fc.conflicts(live, args.card, want)
                    for r, h in hits:
                        fc.add_wait(d, args.card, r, h["card"], now)
                    if not hits:
                        held = {c["resource"] for c in live if c.get("card") == args.card}
                        fc.claim(d, args.card, want, "", now)
                        deps.CLAIMED.extend(r for r in want if r not in held)  # a failed start gives back only these
                        deps.CLAIM_ALL.extend(want)
                        atexit.register(getattr(deps, "unclaim_if_not_started", lambda *_a, **_kw: unclaim_if_not_started(*_a, deps=deps, **_kw)), args.card)
        handoff = getattr(args, "queue", None) is not None and not args.queue_id
        if args.card and not args.dry_run and (handoff or not hits):
            _call(deps, "_write_reserved", _write_reserved, _call(deps, "reservations", reservations) + [{"pid": os.getpid(), "tsMs": deps._now_ms(), "label": args.label,
                                               "card": args.card, "guard": True, **({"handoff": True} if handoff else {})}])
            atexit.register(getattr(deps, "release_slot", lambda *_a, **_kw: release_slot(*_a, deps=deps, **_kw)))
        if hits:
            return EXIT_CLAIMED, "mc-spawn: refused: " + "; ".join(
                f"{r} is held by " + fc.holder_text(h, by_id, now) for r, h in hits) + (
                ". Nothing was created. Wait for the holder's receipt, or agree a split with it.")
    return None

TAGS_LINE = re.compile(r"(?im)^[ \t]*Tags:[ \t]*(.*)$")

def task_tags(text, *, deps):
    """Theme tags from the task file's `Tags:` line(s) (card fm-card-tags, owner 2026-11-05): slugs split on commas
    and spaces, `#` and backticks ignored, lowercased; invalid slugs are dropped."""
    out = []
    for m in TAGS_LINE.finditer(text or ""):
        for tok in re.split(r"[,\s]+", m.group(1).replace("`", "")):
            t = tok.strip().lstrip("#").lower()
            if t and t not in ("none", "-", "n/a") and re.fullmatch(r"[a-z0-9][a-z0-9-]{0,31}", t) and t not in out:
                out.append(t)
    return out

def _release_claims(card, *, deps):
    """Best-effort release of claims acquired for this spawn."""
    if not card or not deps.CLAIMED:
        return
    try:
        fc = _call(deps, "coord_mod", coord_mod)
        with fc.locked(fc.path_for(deps.ITEMS)) as d:
            fc.release(d, card, list(deps.CLAIMED))
        deps.CLAIMED.clear()
    except Exception as e:
        deps.log(f"claims: release after a failed start of {card} failed: {e}")

def unclaim_if_not_started(card, *, deps):
    """A spawn that claimed but never made its tab gives the claims back."""
    if deps.STARTED or not deps.CLAIMED:
        return
    _call(deps, "_release_claims", _release_claims, card)

def _drop_spawned_row(tab, pane, closed=True, *, deps):
    """Remove the spawned.jsonl record of a start that was rolled back. A tab that did not close keeps its record for
    the cleanup steps, marked `startFailed`: it is no live job and holds no slot. Caller holds slots_lock."""
    if os.path.exists(deps.SPAWNED):
        srows = deps.read_jsonl(deps.SPAWNED)
        mine = lambda r: r.get("pane") == pane and r.get("tab") == tab  # noqa: E731
        skeep = [{**r, "startFailed": True} if mine(r) else r for r in srows if not (closed and mine(r))]
        if skeep != srows:
            deps.write_jsonl(deps.SPAWNED, skeep)

def wait_omp(pane, *, deps):
    """True when OMP runs in the new pane (it auto-starts there, .bashrc) within OMP_WAIT_S. A hung herdr is no answer."""
    t0 = time.time()
    while True:
        time.sleep(2 * deps.PAUSE)
        with contextlib.suppress(subprocess.TimeoutExpired):
            info = json.dumps(deps.herdr("pane", "process-info", "--pane", pane, check=False)).replace(" ", "")
            if '"name":"omp"' in info:
                if time.time() - t0 > 60:  # the old limit: shows how much of the longer wait is needed
                    deps.log(f"OMP started after {time.time() - t0:.0f} s in {pane}")
                return True
        if time.time() - t0 >= deps.OMP_WAIT_S:  # checked after the look, so the last look is never before the deadline
            return False

def _close_tab(tab, pane, *, deps):
    """Close the tab of a failed start. True only when Herdr confirms it: exit 0, or the pane left the pane list."""
    for _ in range(2):
        try:
            if deps.run([deps.HERDR, "tab", "close", tab], check=False).returncode == 0:
                return True
            left = deps.panes()
            if left and pane not in {x.get("pane_id") for x in left}:
                return True
        except Exception as e:  # a hung or broken herdr answer is no proof that the tab is gone
            deps.log(f"tab close {tab} failed: {e!r}")
    return False

def _stopped_since(card, asked, *, deps):
    """True when the card was stopped, parked or closed after this start began (`asked` = the card at that time). A
    card that was stopped before is no hit: the start itself can be the owner's restart."""
    now = next((c for c in deps.card_list() if c.get("id") == card), None)
    if not now or not asked:
        return False
    if now.get("s") in ("done", "backlog") and (now.get("s"), now.get("parkedBy")) != (asked.get("s"), asked.get("parkedBy")):
        return True
    return bool(deps.STOPNOTE.search(str(now.get("n") or ""))) and now.get("n") != asked.get("n")

def omp_start_failed(args, tab, pane, stack, ws, p=None, wt_created=False, asked=None, *, deps):
    """Card fm-spawn-late-omp-start: OMP did not show in the new pane in OMP_WAIT_S, so no prompt was sent and no work
    can be lost. Close the tab (before, it stayed open and an OMP that came up a second later sat there without a
    prompt), undo the start and queue the job again. A drained start (--queue-id) returns 1: run_queued puts it back at
    the head and counts the attempt. A direct start gets a queue entry (EXIT_QUEUED). When the owner stopped the card
    meanwhile, the job is not queued (EXIT_MOVED). The card's guard reservation keeps a parallel start out until this process ends."""
    closed = _call(deps, "_close_tab", _close_tab, tab, pane)
    fail = f"OMP did not start in pane {pane} within {deps.OMP_WAIT_S} s"
    deps.log(f"FAILED: {fail} ({args.label}); tab {tab} " + ("closed" if closed else "could not be closed"))
    with deps.slots_lock():
        _call(deps, "_drop_spawned_row", _drop_spawned_row, tab, pane, closed)
    if closed and wt_created and p:  # a tab that is still open keeps its folder
        try:
            _call(deps, "_cleanup_worktree", _cleanup_worktree, p)
        except Exception as e:
            deps.log(f"worktree: cleanup after the failed start of {args.label} failed: {e}")
    _call(deps, "_release_claims", _release_claims, args.card)
    if deps.CLAIM_ALL:  # claims that the card had before this start stay, but must not name the failed pane
        try:
            fc = _call(deps, "coord_mod", coord_mod)
            with fc.locked(fc.path_for(deps.ITEMS)) as d:
                for c in d["claims"]:
                    if c.get("card") == args.card and c.get("pane") == pane:
                        c["pane"] = ""
        except Exception as e:
            deps.log(f"claims: pane reset for {args.card} failed: {e}")
    deps.STARTED.clear()  # the start was undone: run_queued may put the job back
    moved = _call(deps, "_stopped_since", _stopped_since, args.card, asked)
    if args.queue_id and not moved:
        print(f"mc-spawn: {fail}; the job goes back to the queue", file=sys.stderr)
        return 1
    if args.card:
        if not moved:  # before the queue entry: the drain drops an entry whose card is still `running` (a worker's restart)
            note = f"📥 Queued by mc-spawn: OMP did not start within {deps.OMP_WAIT_S} s; mc-tick starts it when stack {stack} has a free slot (queue {deps.QUEUE})."
            try:
                rc = deps.run([deps.MC, "set", args.card, "planned", note, "--from", deps.OPEN_STATES], check=False).returncode
                moved = rc == deps.EXIT_MOVED
                if rc and not moved:
                    deps.log(f"queue: mc set {args.card} planned failed (rc {rc}); queued anyway")
            except Exception as e:
                deps.log(f"queue: mc set {args.card} planned failed ({e!r}); queued anyway")
        if moved:
            why = f"mc-spawn: aborted: {fail}, and card {args.card} was stopped, parked or closed meanwhile; not queued."
            deps.log(f"ABORTED {args.label}: {why}")
            deps.record_refusal(args, deps.EXIT_MOVED, why)
            print(why, file=sys.stderr)
            return deps.EXIT_MOVED
    q = deps.enqueue(args, stack, ws)
    deps.log(f"QUEUED {args.label}: {fail}; stack {stack} position {q['position']}")
    print(json.dumps(q, ensure_ascii=False))
    print(f"mc-spawn: queued: {fail}. Stack {stack}, position {q['position']}; mc-tick (spawnq) starts it when the stack "
          "has a free slot.", file=sys.stderr)
    return deps.EXIT_QUEUED

def _abort_started_moved(args, tab, pane, p=None, wt_created=False, boat_launcher=None, why=None, *, deps):
    """Roll back resources created after tab creation when the card moved to done (EXIT_MOVED)."""
    why = why or f"mc-spawn: aborted: card {args.card} moved (done) while starting; tab {tab} closed."
    deps.herdr("tab", "close", tab, check=False)
    with deps.slots_lock():
        _call(deps, "_drop_spawned_row", _drop_spawned_row, tab, pane)
        if args.card:
            qrows = deps.read_jsonl(deps.QUEUE)
            qkeep = [r for r in qrows if r.get("card") != args.card]
            if len(qkeep) != len(qrows):
                deps.write_jsonl(deps.QUEUE, qkeep)
    _call(deps, "_release_claims", _release_claims, args.card)
    if wt_created and p:
        try:
            _call(deps, "_cleanup_worktree", _cleanup_worktree, p)
        except Exception as e:
            deps.log(f"worktree: cleanup after moved abort for {args.card or args.label} failed: {e}")
    if boat_launcher:
        try:
            os.unlink(boat_launcher)
        except OSError:
            pass
    deps.log(f"ABORTED {args.label}: {why}")
    deps.record_refusal(args, EXIT_MOVED, why)
    print(why, file=sys.stderr)

_PURE_EXPORTS = ('LANE_PAUSE_NOTES', 'LANE_PAUSE_OTHER', '_STALE_PLANNED_QUIET_S', 'NEON_DEFAULTS', 'CLAUDE_ONLY_RE', 'EXIT_MOVED', 'EXIT_DUPLICATE', 'EXIT_CLAIMED', 'EXIT_ARCHIVED', 'EXIT_BOAT_ONLY', 'EXIT_FRESH_CAP', 'EXIT_DISK_LOW', 'FRESH_ATTEMPT_CAP', 'TAGS_LINE')
_STATEFUL_EXPORTS = ('bot_run', '_job_ctx', '_drop_spawned_row', '_slot_recorded', 'wait_omp', '_close_tab', '_stopped_since', 'omp_start_failed', 'panes_mod', 'disk_mod', 'pane_pi', 'pane_fg', 'plain_shell', 'dead_pane', 'pane_busy', 'pane_working', '_pane_last_active_ms', '_is_abandoned_planned_pane', 'dead_tab', 'slot_snapshot', 'spawned_rows', 'slot_worker_panes', 'live_slots', '_live_worker_panes', '_pid_alive', 'reservations', 'apply_neon_overrides', 'neon_conf', 'is_neon', 'is_boat_claude', 'lane_of', 'boat_stack_cap', 'neon_cap', 'boat_claude_cap', 'lane_cap', 'boat_tabs', 'mac_tabs', 'held_lane', 'lane_split', 'live_lane_counts', 'neon_eligible', 'spill_models', 'lane_model', 'lane_paused', 'boat_claude_wait', 'lane_hold', 'row_lane_model', 'lane_rows', 'own_ci_slot', '_write_reserved', 'release_slot', '_card_is_done', '_drop_queued', '_cleanup_worktree', 'boat_only_gate', 'coord_mod', 'claim_holder', 'card_live_job', 'coord_guard', 'task_tags', '_release_claims', 'unclaim_if_not_started', '_abort_started_moved')
