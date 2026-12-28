"""Live inputs, Neon/Antigravity/Boat lanes, quota watcher, and starve alerts for mc-autogrind (P0-3)."""
import datetime
import json
import os
import re
import subprocess
import time

import mc_agquota
import mc_boat
import mc_gates
import mc_mac


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


def usage_high(conf, *, deps):
    """(True, why) when the default model's provider is above usageMax of its capacity; (False, why) else.
    Reads `omp usage --json --redact` (the same data as the bot's /usage); unreadable usage blocks (fail closed)."""
    if conf.get("usageMax") is None:  # owner 2026-11-20: usage gate off; claude-quota-failover switches models
        return False, "usage gate off (usageMax null)"
    try:
        model = ""
        in_roles = False
        for line in getattr(deps, "open", open)(deps.OMP_CONFIG, encoding="utf-8"):
            if re.match(r"^modelRoles:", line):
                in_roles = True
                continue
            if in_roles and not line.startswith((" ", "\t")):
                in_roles = False
            m = re.match(r"^\s+default:\s*(\S+)", line) if in_roles else None
            if m:
                model = m.group(1)
        provider = model.split("/", 1)[0] or "anthropic"
    except OSError:
        provider = "anthropic"
    provider = conf.get("usageProvider") or provider  # one shared Claude plan: total over all accounts, not per stack
    try:
        if deps.USAGE_CMD:
            u = json.load(getattr(deps, "open", open)(deps.USAGE_CMD))
        else:
            p = subprocess.run(["omp", "usage", "--json", "--redact"], capture_output=True, text=True, timeout=45, cwd="/tmp")
            u = json.loads(p.stdout)
    except Exception as e:
        return True, f"usage unreadable ({str(e)[:80]}): fail closed"  # review finding 4: never start blind
    windows = (u.get("capacity") or {}).get(provider) or []
    if not windows:
        return True, f"no {provider} usage rows: fail closed"
    worst, counted = 0.0, 0
    dm = model.split("/", 1)[-1].lower()  # `model` is set ("" when unknown) before the config read can fail
    for w in windows:  # every shared window, and the meters of the default model; the fullest one decides
        # Card autogrind-starve-1116: a model meter (11-16: meter "fable" 3/3) caps only that model; jobs run on the
        # default model (Opus), so another model's full meter must not stop them. Unknown default model: count all.
        meter = str(w.get("meter") or "").lower()
        if meter and dm and meter not in dm:
            continue
        counted += 1
        acc = float(w.get("accounts") or 0)
        if acc > 0:
            worst = max(worst, float(w.get("usedAccounts") or 0) / acc)
    if not counted:
        return True, f"no {provider} usage rows for {dm or 'the default model'}: fail closed"
    reports = [r for r in u.get("reports") or [] if r.get("provider") == provider]
    if reports and all((r.get("metadata") or {}).get("limitReached") for r in reports):
        worst = max(worst, 1.0)
    # omp usage never reports more used accounts than accounts, so the share tops out at 1.0: a strict `> usageMax`
    # never fired with usageMax 1.0. Owner rule: no starts while the total Claude plan is at 100% -> `>=`.
    return worst >= min(float(conf["usageMax"]), 1.0), f"{provider} {round(worst * 100)}%"

def service_start_ok(now=None, *, deps):
    """A service-deploy job may START only when its deploy cannot fall in market hours by itself (NYSE calendar). One rule
    for mc-autogrind, mc-audit and the `window` field: mc_gates.service_start_ok."""
    return getattr(deps, "mc_gates", mc_gates).service_start_ok(now)

def force_dry(a, *, deps):
    """--explain and --report never start anything (card autogrind-starve-1116: a --report check started 2 real jobs
    on 2026-11-16 06:43). Only a plain run launches."""
    if getattr(a, "explain", False) or getattr(a, "report", False):
        a.dry_run = True
    return a

def quiet_now(conf, now=None, *, deps):
    """True inside the configured quiet hours (e.g. ["23:00", "07:00"], zone conf tz). Default: none (owner 2026-11-16,
    card autogrind-starve-1116: autogrind runs overnight)."""
    try:
        from zoneinfo import ZoneInfo
        t = now or datetime.datetime.now(ZoneInfo(conf.get("tz") or "America/New_York"))
    except Exception:
        t = now or datetime.datetime.now()
    q = conf.get("quietHours") or []
    if len(q) != 2:
        return False
    cur = t.hour * 60 + t.minute
    a, b = (int(x.split(":")[0]) * 60 + int(x.split(":")[1]) for x in q)
    return (a <= cur or cur < b) if a > b else (a <= cur < b)

def holds(*, deps):
    d = deps.SP._json(deps.HOLD, {})
    return set(((d or {}).get("cards") or {}).keys()) if isinstance(d, dict) else set()

def ledger(*, deps):
    return deps.SP.read_jsonl(deps.LEDGER)

def today_starts(rows, now_s=None, *, deps):
    day = time.strftime("%Y-%m-%d", time.localtime(now_s or time.time()))
    return [r for r in rows if time.strftime("%Y-%m-%d", time.localtime(int(r.get("tsMs") or 0) / 1000)) == day
            and r.get("result") in ("launched", "started")]

def free_slots(cards, conf, all_panes, lanes=None, neon_open=True, boat_claude_open=True, receipts=None, now=None, *, deps):
    """{stack: free} for every stack that has a candidate. Caller holds no lock (read-only snapshot).
    Card autogrind-dual-model-throughput: a stack has a Claude lane (its mc-spawn cap) and a Neon lane (neonCaps /
    neonDefaultCap) whose jobs carry card field model = neonModel. Card boat-claude-login-bundle: a Boat Claude lane
    (boatClaudeCaps / boatClaudeDefaultCap, model = boatClaudeModel). `lanes` (a dict) gets {stack: {claude, neon,
    boatclaude}} free slots; a paused lane has 0. Free = all lanes together."""
    caps = deps.SP.stack_caps()
    queue = deps.SP.read_jsonl(deps.SP.QUEUE)
    res = deps.SP.reservations()
    by_id = {c["id"]: c for c in cards}
    lane = lambda m: deps.SP.lane_of(m, conf)  # noqa: E731
    mod, btabs = {c["id"]: c.get("model") for c in cards}, deps.SP.boat_tabs()
    mtabs = deps.SP.mac_tabs() if hasattr(deps.SP, "mac_tabs") else set()
    boat_paused = bool(deps.BOAT_OFF and os.path.exists(deps.BOAT_OFF))
    global_counts = deps.SP.live_lane_counts(all_panes, cards, res=res, conf=conf) if hasattr(deps.SP, "live_lane_counts") else {"claude": 0, "neon": 0, "mac": 0}
    mac_open = bool(conf.get("_macOpen"))
    mcap = getattr(deps, "mc_mac", mc_mac).mac_overflow_cap(conf) if mac_open else 0
    mused = global_counts.get("mac", 0) if mac_open else 0
    # `_macRoom` (mc_mac.mac_room): how many jobs the Mac's free memory and /tmp hold now, for all starts of this run.
    mroom = conf.get("_macRoom")
    mfree = max(0, mcap - mused if mroom is None else min(mcap - mused, int(mroom))) if (mac_open and mcap > 0) else 0
    out, detail = {}, {}
    for stack in {deps.SP.card_stack(c) for c in cards if deps.is_candidate(c, receipts, by_id, now=now)}:
        cap = caps.get(stack) or int(conf["defaultCap"])
        held = deps.SP.live_slots(stack, all_panes, cards)
        sres = [r for r in res if r.get("stack") == stack and not r.get("own")]
        squeue = [q for q in queue if q.get("stack") == stack]
        tabs = {"claude": set(), "neon": set(), "boatclaude": set(), "mac": set()}
        for k, t in held.items():  # a Boat job on the sandbox default model counts as Neon (p0 2026-11-22)
            tabs[deps.SP.held_lane(k, t, mod, conf, btabs, mtabs)].add(t)
        rl = lambda r: lane(deps.SP.row_lane_model(r, conf, by_id))  # noqa: E731  queued Boat jobs count as Neon (review round 2)
        used = {ln: len(tabs[ln]) + len([r for r in sres if rl(r) == ln])
                + len([q for q in squeue if rl(q) == ln]) for ln in tabs}
        # A tab counted in another lane never also fills the Claude lane (same rule as before: set difference).
        used["claude"] = len(set(held.values()) - tabs["neon"] - tabs["boatclaude"] - tabs["mac"]) + \
            len([r for r in sres if rl(r) == "claude"]) + len([q for q in squeue if rl(q) == "claude"])
        ncap, bcap = _call(deps, "neon_cap", neon_cap, conf, stack), deps.SP.boat_claude_cap(stack, conf)
        cfree = max(0, cap - used["claude"])
        nfree = max(0, ncap - used["neon"]) if (neon_open and not boat_paused) else 0
        bfree = max(0, bcap - used["boatclaude"]) if (boat_claude_open and not boat_paused) else 0
        out[stack] = cfree + nfree + bfree + mfree
        detail[stack] = f"{used['claude']}/{cap}" + \
            (f" neon {used['neon']}/{ncap}" + ("" if (neon_open and not boat_paused) else " paused") if ncap else "") + \
            (f" boat-claude {used['boatclaude']}/{bcap}" + ("" if (boat_claude_open and not boat_paused) else " paused") if bcap else "") + \
            (f" mac {mused}/{mcap}" + ("" if mroom is None else f" room {mroom}") if (mac_open and mcap > 0) else "")
        if lanes is not None:
            lane_entry = {"claude": cfree, "neon": nfree, "boatclaude": bfree}
            if mac_open and mcap > 0:
                lane_entry["mac"] = mfree
            lanes[stack] = lane_entry
    return out, detail

CLAUDE_ONLY_RE = re.compile(r"\b(research|review|egm|backtest|study|audit|strategy|trading method|risk model|evals?|semantic[- ]layer)\b", re.I)

QUOTA_RE = re.compile(r"\b429\b.*(?:too many|quota|rate)|RESOURCE_EXHAUSTED|\bquota\b|rate.?limit", re.I | re.S)

AG_DISABLED_RE = mc_agquota.AG_DISABLED_RE

AG_DISABLED_HIT_RE = re.compile(
    r"[^\n]*(?:disabled in this account|temporarily disabled|violation of terms of service)[^\n]*",
    re.I,
)

PANE_SPINNER_RE = re.compile("[\u2801-\u28ff]")  # OMP braille spinner in terminal_title while actively streaming

def _format_ag_disabled_why(why, *, deps):
    """Anchor the disabled-account/ToS phrase near the start so [:200] truncation and 'paused (recheck due): '
    prefixes never strip the marker on subsequent ticks."""
    raw = str(why or "").strip()
    m = AG_DISABLED_RE.search(raw)
    if m:
        snippet = raw[max(0, m.start() - 40):].strip()
    else:
        snippet = raw or "disabled in this account"
    if snippet.lower().startswith("ag-disabled:"):
        return snippet[:170]
    return f"ag-disabled: {snippet}"[:170]

def _pause_antigravity_disabled(conf, why, now, *, deps):
    """Pause all Antigravity quota groups (gemini + 3p) on a disabled-account/ToS hit without pausing Anthropic.
    Preserves a longer existing quota pause while upgrading its stored reason so subsequent ticks still fall back."""
    reason = _call(deps, "_format_ag_disabled_why", _format_ag_disabled_why, why)
    until_ms = now + int((conf or {}).get("neonPauseMin") or 60) * 60_000
    for grp in (getattr(deps, "mc_agquota", mc_agquota).GEMINI, getattr(deps, "mc_agquota", mc_agquota).THIRD_PARTY):
        _call(deps, "pause_neon", pause_neon, conf or {}, reason, until_ms, now, grp)
        st = deps.SP._json(deps.NEON_PAUSE, {}) or {}
        gs = st.get("groups")
        entry = gs.get(grp) if isinstance(gs, dict) else None
        if isinstance(entry, dict) and int(entry.get("pausedUntilMs") or 0) > now:
            cur_why = str(entry.get("why") or "")
            if not cur_why.startswith("ag-disabled:") and not getattr(deps, "mc_agquota", mc_agquota).is_ag_disabled_error(cur_why):
                st2 = dict(st)
                gs2 = {k: dict(v) for k, v in gs.items() if isinstance(v, dict)}
                gs2[grp]["why"] = reason[:200]
                st2["groups"] = gs2
                _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, st2)
    return reason

def resolve_launch_model(card, conf, lane, nopen, *, deps):
    """Resolve the --model passed to mc-spawn for `card`.
    Preserves an explicit anthropic/claude-opus-5-5 switch recorded on the card (by quota_watch or mc-stallheal),
    and avoids passing a paused Antigravity model on a rig Claude fallback."""
    cm = str((card or {}).get("model") or "").strip()
    note = str((card or {}).get("n") or "")
    if cm == deps.AG_DISABLED_FALLBACK_MODEL and deps.AG_DISABLED_FALLBACK_MODEL in note:
        return deps.AG_DISABLED_FALLBACK_MODEL
    nm = (conf or {}).get("neonModel")
    if not nopen and lane in ("claude", "mac") and getattr(deps, "mc_agquota", mc_agquota).is_antigravity(nm):
        return None
    return nm

NEON_PROBE_TIMEOUT_S = 30  # a hung CLI must not hold the mc-tick run long (review finding)

def neon_cap(conf, stack, *, deps):
    return deps.SP.boat_stack_cap(stack, conf)

def neon_eligible(c, task_text="", *, deps):
    """Owner 2026-12-01 (card boat-unified-model-priority): no job is pinned to a specific provider."""
    return True

def neon_probe(model, *, deps):
    """One tiny request on the Neon model. (ok, detail). Never raises."""
    try:
        r = subprocess.run([os.environ.get("MC_SPAWN_OMP") or "omp", *deps.SP.FABLE_PROBE_ARGS[:-3], "--model", model,
                            "Reply with just: ok"], capture_output=True, text=True, timeout=NEON_PROBE_TIMEOUT_S)
        if r.returncode == 0 and "ok" in (r.stdout or "").lower():
            return True, "ok"
        return False, ((r.stderr or r.stdout or "").strip().splitlines() or [f"rc={r.returncode}"])[-1][:200]
    except Exception as e:
        return False, repr(e)[:200]

# Chief 2026-11-22 05:15 ET: Boat jobs run only on Antigravity, so they share the Neon quota. 24 Vertex Boat jobs
# died on "Individual quota reached ... resets in ~52 min" and stayed 'running'.
# Only the Antigravity banner, only in the last lines of the pane, and on two runs in a row (review finding: a job's
# own output, a diff or a grep can show the words; one sighting never kills a job).
QUOTA_HIT_RE = re.compile(r"Individual quota reached[^\n]*", re.I)

QUOTA_TAIL_LINES = 20

RESET_RE = re.compile(r"\bresets? in ~?\s*(\d+(?:\.\d+)?)\s*(h|hr|hours?|m|min|minutes?)\b", re.I)

def _last_reset(text, *, deps):
    """The newest reset time in the text: ('hms', match) for 'Resets in 30m13s' / '1h30m' / '~52 min' (mc_boat's
    banner parser), ('dec', match) for RESET_RE forms such as '1.5 hours', or None. The later match wins (review:
    an older banner must not beat a newer decimal message)."""
    hms = None
    for m in getattr(deps, "mc_boat", mc_boat).RESET_HMS_RE.finditer(text or ""):
        if any(m.groups()):
            hms = m
    dec = None
    for m in RESET_RE.finditer(text or ""):
        dec = m
    if hms and (not dec or hms.start() >= dec.start()):
        return "hms", hms
    return ("dec", dec) if dec else None

def has_reset(text, *, deps):
    return _call(deps, "_last_reset", _last_reset, text) is not None

def reset_ms(text, now, default_min, *, deps):
    """The quota reset time (+2 min margin), else now + default_min. h/m/s forms use the same parser as
    mc-boat-worker (mc_boat.RESET_HMS_RE), so both write the same until time (card boat-autoflag-extend: RESET_RE alone
    missed '30m13s' and fell back to 60 min). RESET_RE stays for decimals such as '1.5 hours'."""
    hit = _call(deps, "_last_reset", _last_reset, text)
    if not hit:
        return now + int(default_min) * 60_000
    kind, m = hit
    if kind == "hms":
        return getattr(deps, "mc_boat", mc_boat).hms_match_ms(m, now)
    n = float(m.group(1)) * (60 if m.group(2).lower().startswith("h") else 1)
    return now + int((n + 2) * 60_000)

def _write_json(path, obj, *, deps):
    try:
        with getattr(deps, "open", open)(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(obj, f)
        os.replace(path + ".tmp", path)
    except OSError as e:
        deps.log(f"{os.path.basename(path)} not saved: {e}")

def pause_neon(conf, why, until_ms, now, group=None, *, deps):
    """Pause one Antigravity quota group until `until_ms` (card usage-antigravity-quota-groups: the Gemini group and the
    Claude+GPT group have separate quotas). `group` defaults to the group of neonModel. Card lane-auto-group-switch
    (owner 2026-11-26): the lane has one model per group (neonModels); a paused group only switches the lane to the
    next model. Only a pause that closes the WHOLE lane longer (every model's group paused) sends one #omp-alerts line;
    the line names the time the lane really opens again."""
    models = getattr(deps, "mc_agquota", mc_agquota).lane_models(conf) or [""]  # no lane model known: any pause closes the lane ('all')
    group = group or getattr(deps, "mc_agquota", mc_agquota).model_group(conf.get("neonModel"))
    lane_groups = {getattr(deps, "mc_agquota", mc_agquota).model_group(m) for m in models}
    st = deps.SP._json(deps.NEON_PAUSE, {}) or {}
    own = int(((st.get("groups") or {}).get(group) or {}).get("pausedUntilMs") or 0)
    if group == getattr(deps, "mc_agquota", mc_agquota).ALL:
        own = max(own, int(st.get("pausedUntilMs") or 0))
    # A new pause counts as a fresh check of its group, so the pool recheck waits neonProbeOkMin before it reads again.
    new = getattr(deps, "mc_agquota", mc_agquota).with_recheck(getattr(deps, "mc_agquota", mc_agquota).with_pause(st, group, until_ms, why, now), group, now) \
        if until_ms > own else st
    if new is not st:
        _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, new)
    hhmm = time.strftime('%H:%M', time.localtime(until_ms / 1000))
    if getattr(deps, "mc_agquota", mc_agquota).ALL not in lane_groups and group not in lane_groups | {getattr(deps, "mc_agquota", mc_agquota).ALL}:
        if new is not st:
            deps.log(f"antigravity group {group} paused until {hhmm}: {why[:160]}; the Neon lane runs "
                f"{conf.get('neonModel')} (groups {'/'.join(sorted(lane_groups))}) and stays open")
        return
    lane_before, lane_until = getattr(deps, "mc_agquota", mc_agquota).lane_until(models, st), getattr(deps, "mc_agquota", mc_agquota).lane_until(models, new)
    if lane_until <= now:  # another lane model's group still has quota: the lane switches model, it stays open
        if new is not st:
            deps.log(f"antigravity group {group} paused until {hhmm}: {why[:160]}; the Neon lane switches to "
                f"{getattr(deps, "mc_agquota", mc_agquota).active_model(models, new, now)}")
        return
    until_ms = lane_until
    # Owner 2026-11-25 (msg 1450000001094713344): Boat is never blocked. A Neon quota pause closes only the Neon
    # lane (NEON_PAUSE); it no longer writes boat.off, so the Boat Claude lane stays open.
    if lane_until <= lane_before:  # the lane was already closed at least this long
        return
    mins = max(1, round((until_ms - now) / 60_000))
    every = " (every quota group of the lane is used up or unavailable)" if len(lane_groups) > 1 else ""
    deps.log(f"neon lane paused {mins} min ({group}){every}: {why[:200]}")
    deps.SP.wall_alert(f"mc-autogrind: Antigravity quota reached ({why[:100]}){every}. Neon lane paused ~{mins} min "
                  f"(until {time.strftime('%H:%M', time.localtime(until_ms / 1000))}); new jobs run locally on Claude.",
                  "neon-lane", url=deps.POST_URL)

def _boat_claude_live_usage(model, *, deps):
    """Read live Anthropic usage via mc_agquota.fetch_anthropic_usage() (exact same `omp usage -p anthropic --json --redact`
    as omp-discord-bot src/usage.ts; card boat-usage-data-parity), falling back to mc_boat.boat_claude_usage()."""
    doc = getattr(deps, "mc_agquota", mc_agquota).fetch_anthropic_usage()
    st = getattr(deps, "mc_boat", mc_boat).claude_pool_state(doc, model) if doc else None
    if st:
        return st, "ok"
    return getattr(deps, "mc_boat", mc_boat).boat_claude_usage(model)

def boat_claude_lane_open(conf, now_ms=None, dry_run=True, usage=None, *, deps):
    """(open, why) for the Boat Claude lane (card boat-claude-login-bundle): a model is set, the boat-anthropic profile
    exists (never the main login), Boat is not paused, and no Claude limit paused the lane (mc_boat.pause_boat_claude).
    Card lane-auto-group-switch (owner 2026-11-26): a pause holds only while every Anthropic account of the profile is
    used up. A real run (dry_run False) re-reads the profile's usage at most every neonProbeOkMin (`usage`, default
    mc_boat.boat_claude_usage): a usable account lifts the pause; all used up moves the pause to the real reset."""
    if not conf.get("boatClaudeModel"):
        return False, "no boatClaudeModel"
    prof = os.path.join(deps.HOME, ".omp", "profiles", getattr(deps, "mc_boat", mc_boat).BOAT_CLAUDE_PROFILE, "agent", "agent.db")
    if not os.path.isfile(prof):
        return False, f"no {getattr(deps, "mc_boat", mc_boat).BOAT_CLAUDE_PROFILE} profile"
    if os.path.exists(deps.BOAT_OFF):
        return False, "boat.off"
    now = now_ms if now_ms is not None else deps.SP._now_ms()
    ok, why = getattr(deps, "mc_boat", mc_boat).boat_claude_open(now)
    st = deps.SP._json(getattr(deps, "mc_boat", mc_boat).BOAT_CLAUDE_LANE, {}) or {}
    if ok or dry_run or now - int(st.get("recheckMs") or 0) < int(conf.get("neonProbeOkMin") or 15) * 60_000:
        return ok, why
    if str(st.get("why") or "").startswith(("login:", "refresh-wait:")):
        return ok, why  # a login failure or token refresh pause (mc-boat-worker) is no quota question
    getattr(deps, "mc_boat", mc_boat).boat_claude_mark_recheck(now)
    try:
        got, uwhy = (usage or getattr(deps, "_boat_claude_live_usage", lambda *_a, **_kw: _boat_claude_live_usage(*_a, deps=deps, **_kw)))(conf["boatClaudeModel"])
    except Exception as e:  # never stop the run
        got, uwhy = None, repr(e)[:120]
    if not got:
        deps.log(f"boat-claude lane recheck: no usage read ({uwhy}); the pause stays")
        return ok, why
    usable, total, reset = got
    if usable > 0:
        if getattr(deps, "mc_boat", mc_boat).boat_claude_unpause(now, f"usage recheck: {usable}/{total} Anthropic account(s) usable", seen=st):
            deps.log(f"boat-claude lane reopened: {usable}/{total} Anthropic account(s) of the profile have quota ({why})")
            return True, f"open (usage recheck: {usable}/{total} usable)"
        return getattr(deps, "mc_boat", mc_boat).boat_claude_open(now)  # a new pause came in during the read: it stays
    if reset and reset > now:
        getattr(deps, "mc_boat", mc_boat).pause_boat_claude(reset + 2 * 60_000, f"every Anthropic account used up ({total}); usage reset", now)
    return getattr(deps, "mc_boat", mc_boat).boat_claude_open(now)

def _boat_policy(c, default_boat=None, *, deps):
    """Resolve (boat_mode, rig_need, boat_warn) consistently for _boat_routable() and run()."""
    raw_boat = (
        str(c.get("boat") or "").strip()
        or str(default_boat or "").strip()
        or str(os.environ.get("MC_BOAT_MODE") or "").strip()
        or "auto"
    )
    rig_need = (
        str(c.get("rigNeed") or "").strip()
        or str(os.environ.get("MC_RIG_NEED") or "").strip()
        or None
    )  # card boat-override-guard
    if getattr(deps, "mc_boat", mc_boat).card_boat_only(c) and getattr(deps, "mc_boat", mc_boat).is_boat_fallback_need(rig_need):
        # Card boat-only-guard-and-watchdog: a "Boat fallback: ..." need was written by an automatic rig fallback
        # (before boatOnly was set); it never holds a boat-only card on the rig.
        rig_need = None
    boat_mode, boat_warn = getattr(deps, "mc_boat", mc_boat).guard_boat_off(raw_boat, rig_need)
    return boat_mode, rig_need, boat_warn

def _boat_routable(c, stack, text, boat_mode, receipt=None, *, deps):
    """True when the card's repo runs on Boat (the same route mc-spawn takes)."""
    if not getattr(deps, "mc_boat", mc_boat).card_boat_only(c) and (
            deps._is_agent_step_sandbox_receipt(receipt) or getattr(deps, "mc_gates", mc_gates).receipt_needs_isolate_off(receipt)):
        return False  # a boat-only card retries on Boat instead (card boat-only-guard-and-watchdog; maxTries bounds it)
    try:
        repo, how = deps.resolve_run_cwd(c, text, stack)  # not repo_choice: a stack-default repo runs on Boat too
        return bool(repo and how != "repoless" and getattr(deps, "mc_boat", mc_boat).resolve_boat_env(
            _call(deps, "_boat_policy", _boat_policy, c, boat_mode)[0],  # card boat-override-guard / autogrind-boat-claude-fallback-guard
            repo,
            card=c,
            card_id=c.get("id"),
            stack=stack,
            task_text=text,
            label=deps.label_for(c),
            receipt=receipt,
        ))
    except Exception:
        return False

def _mac_routable(c, stack, text, receipt=None, *, deps):
    """True when card `c` is eligible for Rig overflow to omarchy-mac over SSH (non-rig-bound, non-boat-only, git repo)."""
    try:
        repo, how = deps.resolve_run_cwd(c, text, stack)
        if not repo or how == "repoless":
            return False
        return getattr(deps, "mc_mac", mc_mac).mac_ineligible_reason(
            cwd=repo,
            card=c,
            card_id=c.get("id"),
            risk=c.get("risk"),
            stack=stack,
            task_text=text,
            label=deps.label_for(c),
            receipt=receipt,
            boat_only=getattr(deps, "mc_boat", mc_boat).card_boat_only(c),
            check_git=True,
        ) is None
    except Exception:
        return False

def sync_boat_billing_state(now, conf=None, *, dry_run=False, billing=None, deps):
    """Check Boat billing status (throttled) and set auto-boat-depleted in boat.off if usage_depleted.
    Returns the sync_boat_billing result dict."""
    if billing is None and os.environ.get("MC_BOAT_BILLING_CHECK") == "0":
        return {"action": "disabled"}
    cache_path = os.path.join(os.path.dirname(deps.BOAT_OFF), "boat-billing.json")
    res = getattr(deps, "mc_boat", mc_boat).sync_boat_billing(
        now,
        off_flag=deps.BOAT_OFF,
        state_path=cache_path,
        fetcher=billing,
        dry_run=dry_run,
    )
    if not dry_run and res.get("action") == "paused":
        period = res.get("periodEnd") or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(int(res.get("untilMs") or now) / 1000))
        deps.log(f"boat.off set ({getattr(deps, "mc_boat", mc_boat).AUTO_BILLING_TOKEN}): Boat usage_depleted until {period}; defaulting to omarchy-rig")
        if res.get("alert"):
            deps.SP.wall_alert(
                f"mc-autogrind: Boat has no paid time left (`usage_depleted`) or its grace period ends within "
                f"{mc_boat.DEFAULT_TTL // 3600} hours. New jobs start on omarchy-rig (overflow to omarchy-mac). Boat opens again "
                f"by itself after a payment or when the billing period ends ({period}).",
                "boat-billing-depleted",
                url=deps.POST_URL,
            )
    elif not dry_run and res.get("action") in ("cleared", "cleared_expired"):
        why = "Boat billing credits reset (canStart: true)" if res.get("action") == "cleared" else "Boat billing cycle reset time passed"
        deps.log(f"boat.off cleared ({getattr(deps, "mc_boat", mc_boat).AUTO_BILLING_TOKEN}): {why}")
    return res

def requeue_billing_failures(cards, receipts, recent, act=None, *, deps):
    """Card boat-out-of-hours-rig-fallback: a card whose Boat start failed only because Boat had no paid time left (a
    worker from an older release files `failed` for it) goes back to planned, so autogrind can start it on the rig after
    its normal retry wait. Once per receipt: a start after the receipt ends it. A card that the owner stopped stays
    stopped. Returns the requeued ids."""
    act = act or (lambda cmd: deps.SP.run(cmd, check=False))
    fb, out = getattr(deps, "mc_boat", mc_boat), []
    for c in cards:
        rec = (receipts or {}).get(c.get("id"))
        cnote = str(c.get("n") or "")
        if (c.get("s") not in ("partial", "blocked") or c.get("job") or c.get("q") or not isinstance(rec, dict)
                or deps.STOPNOTE.search(cnote) or deps.PARKED_TEXT.search(cnote) or re.search(r"\bpaused\b", cnote, re.I)):
            continue
        summary = str(rec.get("summary") or "")
        if (rec.get("result") != "failed" or not summary.startswith("Boat sandbox creation failed")
                or not fb.is_usage_depleted_error(summary)):
            continue
        ts = deps.receipt_ts_ms(rec)
        if ts <= 0 or int(((recent or {}).get(c["id"]) or (0,))[0]) > ts:
            continue
        note = fb.BOAT_ONLY_WAIT if fb.card_boat_only(c) else "⏳ Boat had no paid time left; the job starts again on omarchy-rig"
        r = act([deps.SP.MC, "set", c["id"], "planned", note, "--from", c["s"]])
        if r is not None and r.returncode == 0:
            out.append(c["id"])
            deps.log(f"{c['id']}: Boat refused it (no paid time left); planned again for the rig")
    return out

def clear_auto_boat_off(now, conf=None, quota=None, probe=None, billing=None, *, deps):
    """Remove boat.off after its until time, only when an auto pause wrote it (Chief's own flags stay).
    The log names the token, so a fast-fail pause is not reported as a quota reset.
    Card agy-fleet-fallback (2026-11-25): a running auto-neon-quota flag is also cleared early when the Antigravity
    account pool (`quota`, default mc_agquota.fetch_pool) shows the neonModel group usable on some account; the
    neon-lane pause of that group is removed in the same step, so Boat runs again without waiting for the dry
    account's reset.
    Card fm-spawn-rig-default-mac-overflow (2026-12-08): a running auto-boat-depleted flag is cleared when
    `boat billing` reports `canStart: true` again or when the billing cycle reset time (`until_ms`) passes."""
    pool_ok = False
    try:
        words = getattr(deps, "mc_boat", mc_boat)._read_flag(deps.BOAT_OFF)
    except OSError:
        words = None
    prev = getattr(deps, "mc_boat", mc_boat)._auto_flag(words)
    if prev and prev[0] == getattr(deps, "mc_boat", mc_boat).AUTO_BILLING_TOKEN:
        if billing is not None or os.environ.get("MC_BOAT_BILLING_CHECK") != "0":
            res = _call(deps, "sync_boat_billing_state", sync_boat_billing_state, now, conf, dry_run=False, billing=billing)
            return res.get("action") in ("cleared", "cleared_expired")
        token = getattr(deps, "mc_boat", mc_boat).clear_auto_boat_off(now, deps.BOAT_OFF, billing_ok=None)
        if not token:
            return False
        deps.log(f"boat.off cleared ({token}): Boat billing cycle reset time passed")
        return True
    model = (conf or {}).get("neonModel")
    models = [m for m in (getattr(deps, "mc_agquota", mc_agquota).lane_models(conf or {}) or [model]) if getattr(deps, "mc_agquota", mc_agquota).is_antigravity(m)]
    nst = deps.SP._json(deps.NEON_PAUSE, {}) or {}
    due = now - int(nst.get("boatRecheckMs") or 0) >= int((conf or {}).get("neonProbeOkMin") or 15) * 60_000
    ok_group = None
    if prev and prev[0] == getattr(deps, "mc_boat", mc_boat).AUTO_QUOTA_TOKEN and now < prev[1] and models and due:
        _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, dict(nst, boatRecheckMs=now))  # throttle: pool read + probe at most every neonProbeOkMin
        try:
            gs = (quota or getattr(deps, "mc_agquota", mc_agquota).fetch_pool)()
        except Exception:
            gs = None
        # Card lane-auto-group-switch: Boat runs on any lane model, so one group with quota clears the flag; a group
        # the pool shows used up is paused, so the lane moves on to the next model.
        for m in models:
            group = getattr(deps, "mc_agquota", mc_agquota).model_group(m)
            if gs and any(g.get("key") == group for g in gs):
                ex = getattr(deps, "mc_agquota", mc_agquota).exhausted(gs, group, now)
                if ex:
                    _call(deps, "pause_neon", pause_neon, conf or {}, ex[1], ex[0] + 2 * 60_000, now, group)
                    continue
                pool_ok = True
            else:
                try:
                    pool_ok, pwhy = (probe or getattr(deps, "neon_probe", lambda *_a, **_kw: neon_probe(*_a, deps=deps, **_kw)))(m)
                except Exception:
                    pool_ok, pwhy = False, ""
                pool_ok = bool(pool_ok)
                if not pool_ok and getattr(deps, "mc_agquota", mc_agquota).is_ag_disabled_error(pwhy, m):
                    _call(deps, "_pause_antigravity_disabled", _pause_antigravity_disabled, conf, pwhy, now)
                elif not pool_ok and QUOTA_RE.search(pwhy or ""):
                    _call(deps, "pause_neon", pause_neon, conf or {}, pwhy, _call(deps, "reset_ms", reset_ms, pwhy, now, (conf or {}).get("neonPauseMin") or 60), now, group)
            if pool_ok:
                ok_group = group
                break
    token = getattr(deps, "mc_boat", mc_boat).clear_auto_boat_off(now, deps.BOAT_OFF, quota_ok=pool_ok)
    if not token:
        return False
    if pool_ok:
        _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, getattr(deps, "mc_agquota", mc_agquota).without_pause(deps.SP._json(deps.NEON_PAUSE, {}) or {}, ok_group))
        why = "an Antigravity pool account has quota again"
    else:
        why = "Antigravity quota reset time passed" if token == getattr(deps, "mc_boat", mc_boat).AUTO_QUOTA_TOKEN else "fast-fail pause time passed"
    deps.log(f"boat.off cleared ({token}): {why}")
    return True

def neon_lane_open(conf, dry_run=False, probe=None, now_ms=None, quota=None, anthropic_usage=None, *, deps):
    """(open, why). Cached in NEON_PAUSE per Antigravity quota group: a passed probe holds neonProbeOkMin, a quota
    failure pauses only the group of neonModel until the reset (pause_neon). Before the probe, the antigravity CLI's
    /usage (`quota`, default mc_agquota.fetch) names an empty group and its exact reset time without a model turn.
    A dry run never probes and never calls the CLI (it uses the cache)."""
    model = conf.get("neonModel")
    if not model:
        return False, "no neonModel"
    group = getattr(deps, "mc_agquota", mc_agquota).model_group(model)
    now = now_ms if now_ms is not None else deps.SP._now_ms()
    if group == getattr(deps, "mc_agquota", mc_agquota).ANTHROPIC:
        # A Claude quota read cannot lift this: the token needs a refresh that live Boat sandboxes block.
        # The usage read below is the rig's own login, so it says nothing about a missing login of the Boat profile.
        wait = getattr(deps, "mc_boat", mc_boat).boat_claude_login_down(now) or \
            getattr(deps, "mc_boat", mc_boat).boat_claude_refresh_wait(now)
        if wait:
            return False, f"paused: {wait}"[:200]
    st = deps.SP._json(deps.NEON_PAUSE, {}) or {}
    if now < getattr(deps, "mc_agquota", mc_agquota).pause_until(st, group):
        why = f"paused: {getattr(deps, "mc_agquota", mc_agquota).pause_why(st, group)}"[:200]
        # Card agy-fleet-fallback: the pause came from ONE account; another pool account may still have quota. At
        # most every neonProbeOkMin, re-read the pool (or probe when usage has no entry for the group) and lift it.
        recheck = int(conf.get("neonProbeOkMin") or 15) * 60_000
        if (not getattr(deps, "mc_agquota", mc_agquota).is_antigravity(model) and group != getattr(deps, "mc_agquota", mc_agquota).ANTHROPIC) or group == getattr(deps, "mc_agquota", mc_agquota).ALL \
                or now - getattr(deps, "mc_agquota", mc_agquota).recheck_ms(st, group) < recheck:
            return False, why
        if dry_run:  # run() makes the real recheck call when it sees this prefix
            return False, f"paused (recheck due): {getattr(deps, "mc_agquota", mc_agquota).pause_why(st, group)}"[:200]
        st = getattr(deps, "mc_agquota", mc_agquota).with_recheck(st, group, now)
        _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, st)
        if group == getattr(deps, "mc_agquota", mc_agquota).ANTHROPIC:
            got, _uwhy = (anthropic_usage or getattr(deps, "_boat_claude_live_usage", lambda *_a, **_kw: _boat_claude_live_usage(*_a, deps=deps, **_kw)))(model)
            if got and got[0] > 0:
                _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, getattr(deps, "mc_agquota", mc_agquota).with_ok(getattr(deps, "mc_agquota", mc_agquota).without_pause(st, group), now, group))
                deps.log(f"neon lane reopened: {got[0]}/{got[1]} Anthropic account(s) have quota again")
                return True, f"anthropic live usage ok ({got[0]}/{got[1]} usable)"
            return False, why
        try:
            gs = (quota or getattr(deps, "mc_agquota", mc_agquota).fetch_pool)()
        except Exception:
            gs = None
        if gs and any(g.get("key") == group for g in gs) and getattr(deps, "mc_agquota", mc_agquota).exhausted(gs, group, now):
            return False, why
        ok, _pwhy = (probe or getattr(deps, "neon_probe", lambda *_a, **_kw: neon_probe(*_a, deps=deps, **_kw)))(model)
        if not ok:
            if getattr(deps, "mc_agquota", mc_agquota).is_ag_disabled_error(_pwhy, model):
                reason = _call(deps, "_pause_antigravity_disabled", _pause_antigravity_disabled, conf, _pwhy, now)
                deps.log(f"neon recheck probe hit Antigravity disabled/ToS error ({model}): {_pwhy}")
                return False, reason[:200]
            return False, why
        _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, getattr(deps, "mc_agquota", mc_agquota).with_ok(getattr(deps, "mc_agquota", mc_agquota).without_pause(st, group), now, group))
        deps.log(f"neon lane reopened: an Antigravity pool account serves {group} again")
        return True, "pool account has quota"
    if now - getattr(deps, "mc_agquota", mc_agquota).ok_ms(st, group) < int(conf.get("neonProbeOkMin") or 15) * 60_000:
        return True, "probe ok (cached)"
    if dry_run:
        return True, "probe stale (a real run probes first)"
    if getattr(deps, "mc_agquota", mc_agquota).is_antigravity(model) and group != getattr(deps, "mc_agquota", mc_agquota).ALL:
        ex = getattr(deps, "mc_agquota", mc_agquota).exhausted((quota or getattr(deps, "mc_agquota", mc_agquota).fetch_pool)(), group, now)
        if ex:
            _call(deps, "pause_neon", pause_neon, conf, ex[1], ex[0] + 2 * 60_000, now, group)
            return False, f"paused: {ex[1]}"[:200]
    if group == getattr(deps, "mc_agquota", mc_agquota).ANTHROPIC:
        got, _uwhy = (anthropic_usage or getattr(deps, "_boat_claude_live_usage", lambda *_a, **_kw: _boat_claude_live_usage(*_a, deps=deps, **_kw)))(model)
        if got:
            usable, total, reset = got
            if usable <= 0:
                until = (reset + 2 * 60_000) if (reset and reset > now) else (now + int(conf.get("neonPauseMin") or 60) * 60_000)
                _call(deps, "pause_neon", pause_neon, conf, f"every Anthropic account used up ({total})", until, now, group)
                return False, f"paused: every Anthropic account used up ({total})"
            _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, getattr(deps, "mc_agquota", mc_agquota).with_ok(deps.SP._json(deps.NEON_PAUSE, {}) or {}, now, group))
            return True, f"anthropic live usage ok ({usable}/{total} usable)"
    ok, why = (probe or getattr(deps, "neon_probe", lambda *_a, **_kw: neon_probe(*_a, deps=deps, **_kw)))(model)
    if ok:
        _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, getattr(deps, "mc_agquota", mc_agquota).with_ok(deps.SP._json(deps.NEON_PAUSE, {}) or {}, now, group))
        return True, "probe ok"
    if getattr(deps, "mc_agquota", mc_agquota).is_ag_disabled_error(why, model):
        reason = _call(deps, "_pause_antigravity_disabled", _pause_antigravity_disabled, conf, why, now)
        deps.log(f"neon probe hit Antigravity disabled/ToS error ({model}): {why}")
        return False, reason[:200]
    if QUOTA_RE.search(why):
        _call(deps, "pause_neon", pause_neon, conf, why, _call(deps, "reset_ms", reset_ms, why, now, conf.get("neonPauseMin") or 60), now, group)
        return False, f"paused: {why}"[:200]
    deps.log(f"neon probe failed: {why}")  # another error (no network, a bad binary): no pause, no alert
    _call(deps, "_write_json", _write_json, deps.NEON_PAUSE, getattr(deps, "mc_agquota", mc_agquota).with_pause(deps.SP._json(deps.NEON_PAUSE, {}) or {}, group, now + 5 * 60_000,
                                                  f"probe failed: {why}", now))
    return False, f"probe failed: {why}"[:200]

def set_active_neon_model(conf, now_ms=None, *, deps):
    """conf with neonModels (the lane's model list) and neonModel = the first model whose quota group is not paused in
    the cached NEON_PAUSE state (card lane-auto-group-switch). No calls; the run's real check is neon_lane_pick."""
    models = getattr(deps, "mc_agquota", mc_agquota).lane_models(conf)
    if models:
        conf["neonModels"] = models
        conf["neonModel"] = getattr(deps, "mc_agquota", mc_agquota).active_model(models, deps.SP._json(deps.NEON_PAUSE, {}) or {},
                                                    now_ms if now_ms is not None else deps.SP._now_ms())
    return conf

def neon_lane_pick(conf, dry_run=False, probe=None, now_ms=None, quota=None, real=None, anthropic_usage=None, *, deps):
    """(open, why, flags). Card lane-auto-group-switch (owner 2026-11-26, msg 1450000001124073472): try the lane models
    (neonModels, preference order) and set conf["neonModel"] to the first one whose quota group is open, so this run's
    lane starts use it. The lane is closed only when every model's group is closed (all pool accounts used up).
    Card ag-disabled-fallback-anthropic (owner 2026-12-02): when an Antigravity model hits an account-disabled / ToS
    error and no configured lane model is open, automatically fall back to anthropic/claude-opus-5-5 when Anthropic has
    usable quota.
    flags: "recheck" = a dry run met a paused group whose pool recheck is due (run() then does the real call, so the
    preferred model comes back after its reset; "recheck:<model>" names each one); "stale" = the picked model's probe is
    stale (a real run probes it). `real` = models checked for real in a dry pick (the due rechecks), so a recheck never
    probes the backup model while no card asks for the lane (lazy probe)."""
    models = getattr(deps, "mc_agquota", mc_agquota).lane_models(conf)
    if not models:
        return False, "no neonModel", set()
    flags, whys, ag_disabled = set(), [], False
    for m in models:
        dry = dry_run and m not in (real or ())
        ok, why = _call(deps, "neon_lane_open", neon_lane_open, dict(conf, neonModel=m, neonModels=models), dry, probe, now_ms, quota,
                                 anthropic_usage=anthropic_usage)
        if why.startswith("paused (recheck due)"):
            flags.update(("recheck", f"recheck:{m}"))
        if ok:
            conf["neonModels"], conf["neonModel"] = models, m
            if why.startswith("probe stale"):
                flags.add("stale")
            return True, (why if len(models) == 1 else f"{why} [{m}]"), flags
        if getattr(deps, "mc_agquota", mc_agquota).is_antigravity(m) and (
            why.startswith(("ag-disabled:", "paused: ag-disabled:", "paused (recheck due): ag-disabled:"))
            or getattr(deps, "mc_agquota", mc_agquota).is_ag_disabled_error(why, m)
        ):
            ag_disabled = True
        whys.append(why if len(models) == 1 else f"{m.rsplit('/', 1)[-1]}: {why}")
    if ag_disabled and deps.AG_DISABLED_FALLBACK_MODEL not in models:
        fb_models = [*models, deps.AG_DISABLED_FALLBACK_MODEL]
        fb_dry = dry_run and deps.AG_DISABLED_FALLBACK_MODEL not in (real or ())
        ok, fb_why = _call(deps, "neon_lane_open", neon_lane_open, 
            dict(conf, neonModel=deps.AG_DISABLED_FALLBACK_MODEL, neonModels=fb_models),
            fb_dry, probe, now_ms, quota, anthropic_usage=anthropic_usage,
        )
        if fb_why.startswith("paused (recheck due)"):
            flags.update(("recheck", f"recheck:{deps.AG_DISABLED_FALLBACK_MODEL}"))
        if ok:
            conf["neonModels"], conf["neonModel"] = models, deps.AG_DISABLED_FALLBACK_MODEL
            if fb_why.startswith("probe stale"):
                flags.add("stale")
            if not fb_dry:
                deps.log(f"neon lane switched to {deps.AG_DISABLED_FALLBACK_MODEL} after Antigravity disabled/ToS error ({fb_why})")
            return True, f"ag-disabled fallback -> {deps.AG_DISABLED_FALLBACK_MODEL} ({fb_why})", flags
        whys.append(f"{deps.AG_DISABLED_FALLBACK_MODEL.rsplit('/', 1)[-1]}: {fb_why}")
    _call(deps, "set_active_neon_model", set_active_neon_model, conf, now_ms)
    return False, "; ".join(whys)[:400], flags

def quota_watch(conf, cards, all_panes, read=None, act=None, now_ms=None, quota=None, anthropic_usage=None, *, deps):
    """Running Boat or Neon-lane jobs whose pane ends with the Antigravity quota banner or disabled-account/ToS error
    on two runs in a row: pause the group, put the card back to planned (switching to anthropic/claude-opus-5-5 on
    disabled-account/ToS errors when Anthropic has usable quota), then close the dead tab. Returns the requeued ids."""
    now = now_ms if now_ms is not None else deps.SP._now_ms()
    nmodel = conf.get("neonModel")
    live = {p.get("pane_id"): p.get("tab_id") for p in all_panes if p.get("pane_id")}
    live_meta = {p.get("pane_id"): p for p in all_panes if p.get("pane_id")}
    spawn = {}
    for r in deps.SP.read_jsonl(os.path.join(deps.STATE, "spawned.jsonl")):
        if r.get("card"):
            spawn[r["card"]] = r
    read = read or (lambda pane: deps.SP.run([deps.SP.HERDR, "pane", "read", pane, "--source", "recent-unwrapped"],
                                        check=False).stdout or "")
    act = act or (lambda argv: subprocess.run(argv, capture_output=True, text=True, timeout=30))
    seen_before = deps.SP._json(deps.QUOTA_SEEN, {}) or {}
    seen, hits = {}, []
    for c in cards:
        if c.get("s") != "running":
            continue
        r = spawn.get(c["id"]) or {}
        cmodel = c.get("model")
        # Any Antigravity model counts, also one started before neonModel changed (card usage-antigravity-quota-groups).
        if not (r.get("mode") == "boat" or (nmodel and cmodel == nmodel) or getattr(deps, "mc_agquota", mc_agquota).is_antigravity(cmodel)):
            continue
        pane = r.get("pane")
        if pane not in live:
            continue
        try:
            tail = "\n".join([x for x in read(pane).splitlines() if x.strip()][-QUOTA_TAIL_LINES:])
        except Exception:
            continue
        m_quota = QUOTA_HIT_RE.search(tail)
        # Resolve actual running model: prefer boat_worker --model for Boat jobs so a Boat Anthropic job with blank
        # card model never triggers the Antigravity path, and a Boat "default" card running Antigravity is still caught.
        worker_model = getattr(deps, "mc_boat", mc_boat).worker_arg(r.get("boat_worker"), "--model") if r.get("mode") == "boat" else None
        effective_model = worker_model or ("" if str(cmodel or "").strip().lower() == "default" else str(cmodel or "").strip())
        is_ag_card = getattr(deps, "mc_agquota", mc_agquota).is_antigravity(effective_model) or (not effective_model and r.get("mode") == "boat")
        pane_spinning = bool(PANE_SPINNER_RE.search(str((live_meta.get(pane) or {}).get("terminal_title") or "")))
        m_disabled = AG_DISABLED_HIT_RE.search(tail) if (not m_quota and is_ag_card and not pane_spinning) else None
        if not m_quota and not m_disabled:
            continue
        kind = "disabled" if m_disabled else "quota"
        cause_line = (m_disabled.group(0) if m_disabled else m_quota.group(0)).strip()
        key = f"{c['id']}|{pane}"
        seen[key] = seen_before.get(key) or now
        if key in seen_before:  # the banner is still the pane's last output one run later: the job is dead
            hits.append((c, pane, live.get(pane) or r.get("tab"), tail, kind, cause_line))
    _call(deps, "_write_json", _write_json, deps.QUOTA_SEEN, seen)
    # One pause per quota group: the reset time a message names wins over the default (hits of one group share one
    # quota). A job on an Antigravity model gives its group. Any other hit (a Boat job on the sandbox's default model;
    # its card model, e.g. a Fable model, is not what the sandbox runs: review finding) asks the CLI which group is empty
    # and pauses that group to the CLI's reset time; only when the CLI names none does it pause 'all'.
    by_group, unknown, disabled_hits = {}, [], []
    for h in hits:
        if h[4] == "disabled":
            disabled_hits.append(h)
            continue
        m = h[0].get("model")
        if getattr(deps, "mc_agquota", mc_agquota).is_antigravity(m):
            by_group.setdefault(getattr(deps, "mc_agquota", mc_agquota).model_group(m), []).append(h)
        else:
            unknown.append(h)
    if unknown:
        gs = (quota or getattr(deps, "mc_agquota", mc_agquota).fetch)()
        empty = [(k, ex) for k in (getattr(deps, "mc_agquota", mc_agquota).GEMINI, getattr(deps, "mc_agquota", mc_agquota).THIRD_PARTY) if (ex := getattr(deps, "mc_agquota", mc_agquota).exhausted(gs, k, now))]
        # Longest first, so a shorter pause of the same lane is a no-op and sends no second alert (review nit).
        for k, (until, why) in sorted(empty, key=lambda e: -e[1][0]):
            _call(deps, "pause_neon", pause_neon, conf, why, until + 2 * 60_000, now, k)
        # Owner 2026-11-25: an Antigravity quota no longer writes boat.off; Boat starts stay open.
        if not empty:
            by_group.setdefault(getattr(deps, "mc_agquota", mc_agquota).ALL, []).extend(unknown)
    for group, gh in by_group.items():
        named = [_call(deps, "reset_ms", reset_ms, h[3], now, 0) for h in gh if h[4] == "quota" and _call(deps, "has_reset", has_reset, h[3])]
        _call(deps, "pause_neon", pause_neon, conf, gh[0][5],
                   min(named) if named else _call(deps, "reset_ms", reset_ms, "", now, conf.get("neonPauseMin") or 60), now, group)
    if disabled_hits:
        _call(deps, "_pause_antigravity_disabled", _pause_antigravity_disabled, conf, disabled_hits[0][5], now)
    anthropic_ok = None
    if any(h[4] == "disabled" for h in hits):
        try:
            got, _uwhy = (anthropic_usage or getattr(deps, "_boat_claude_live_usage", lambda *_a, **_kw: _boat_claude_live_usage(*_a, deps=deps, **_kw)))(deps.AG_DISABLED_FALLBACK_MODEL)
            anthropic_ok = bool(got and got[0] > 0)
        except Exception:
            anthropic_ok = False
    done = []
    for c, pane, tab, text, kind, cause_line in hits:
        lane = "boat" if (spawn.get(c["id"]) or {}).get("mode") == "boat" else "neon"
        if kind == "disabled":
            note = (f"[{lane} job hit Antigravity disabled/ToS error; switched to {deps.AG_DISABLED_FALLBACK_MODEL}; "
                    f"tab closed] mc-autogrind" if anthropic_ok
                    else f"[{lane} job hit Antigravity disabled/ToS error; tab closed; "
                         f"waiting for usable provider] mc-autogrind")
        else:
            note = (f"[{lane} job stopped on the Antigravity quota; tab closed; "
                    f"restarts on the next open lane] mc-autogrind")
        try:  # card first: a closed tab with a card still 'running' would never be seen again (review finding)
            a = act([deps.SP.MC, "set", c["id"], "planned", note, "--from", "running"])
            if getattr(a, "returncode", 0) != 0:
                deps.log(f"quota watch: {c['id']} not requeued (mc set rc {a.returncode}); tab kept")
                continue
            act([deps.SP.MC, "field", c["id"], "job", "-"])
            if kind == "disabled" and anthropic_ok:
                act([deps.SP.MC, "field", c["id"], "model", deps.AG_DISABLED_FALLBACK_MODEL])
            if tab:
                act([deps.SP.HERDR, "tab", "close", tab])
        except Exception as e:
            deps.log(f"quota watch: {c['id']} requeue failed: {e!r}"[:300])
            continue
        done.append(c["id"])
        if kind == "disabled":
            switched = f" and switched model to {deps.AG_DISABLED_FALLBACK_MODEL}" if anthropic_ok else " (Anthropic quota unavailable)"
            deps.log(f"quota watch: {c['id']} ({lane}, pane {pane}) hit Antigravity disabled/ToS error; requeued to planned{switched}")
        else:
            deps.log(f"quota watch: {c['id']} ({lane}, pane {pane}) stopped on the Antigravity quota; requeued to planned")
    return done

def starve_groups(skipped, explained, *, deps):
    """[(reason, count, example phrase)] most common first; digits in reasons fold ("22.0 h ago" -> "N h ago")."""
    groups = {}
    for cid, why in skipped:
        key = re.sub(r"\d+(?:\.\d+)?", "N", str(why))
        g = groups.setdefault(key, [0, ""])
        g[0] += 1
        if not g[1] and (explained or {}).get(cid):
            g[1] = explained[cid]
    return sorted(((k, n, ph) for k, (n, ph) in groups.items()), key=lambda x: (-x[1], x[0]))

def starve_text(streak, nfree, skipped, explained, top=6, *, deps):
    """(summary, phrases): both fit omp-notify's 240-char fields; the full list goes to the autogrind log."""
    gs = _call(deps, "starve_groups", starve_groups, skipped, explained)
    head = f"autogrind: {streak} runs, 0 starts, {nfree} free slot(s); {len(skipped)} skipped:"
    parts, summary = [], head
    for k, n, _ph in gs:
        nxt = summary + f" {n}x {k[:40]};"
        if len(nxt) > 225:
            break
        summary, parts = nxt, parts + [k]
    if len(parts) < len(gs):
        summary += f" +{len(gs) - len(parts)} more"
    # only the matched words («...»), labelled by reason, so several groups fit the 240-char action field
    phrases = "; ".join(f"{k[:30]}: " + ", ".join(dict.fromkeys(re.findall(r"«([^»]{1,40})»", ph)))
                        for k, _n, ph in gs[:top] if "«" in ph)
    full = "\n".join([head] + [f"- {n}x {k}" + (f" (e.g. {ph})" if ph else "") for k, n, ph in gs])
    return summary[:240], phrases[:240], full

def starve_check(nfree, launched, skipped, explained, conf, state, send, budget=1, *, deps):
    """Card autogrind-starve-alert. Updates `state` {streak, alertedMs}; calls send(text) ONCE per incident when
    `starveTicks` runs in a row had free slots, skipped cards and no start. A start (or no free slot / nothing to
    pick) ends the incident. Returns the alert text or None."""
    n = int(conf.get("starveTicks") or 0)
    if launched or nfree <= 0 or not skipped or n <= 0 or budget <= 0:  # budget 0 = start limit, not starvation
        was = state.get("alertedMs")
        state.clear()
        state.update({"streak": 0})
        if was and launched:  # recovery note, once (owner rule: alert once per incident plus recovery)
            send("autogrind: recovered, cards start again", "", "")
        return None
    state["streak"] = int(state.get("streak") or 0) + 1
    if state["streak"] < n or state.get("alertedMs"):
        return None
    text = _call(deps, "starve_text", starve_text, state["streak"], nfree, skipped, explained)
    if send(*text):
        state["alertedMs"] = deps.SP._now_ms()
    return text

def save_starve(st, *, deps):
    try:
        with getattr(deps, "open", open)(deps.STARVE + ".tmp", "w", encoding="utf-8") as f:
            json.dump(st, f)
        os.replace(deps.STARVE + ".tmp", deps.STARVE)
    except OSError as e:
        deps.log(f"could not save {deps.STARVE}: {e}")

def starve_send(summary, phrases, text, *, deps):
    action = ("Matched: " + phrases if phrases else "" if summary.startswith("autogrind: recovered") else
              "Run mc-autogrind --explain")[:240]
    try:
        r = subprocess.run([deps.NOTIFY, "--kind", "progress", "--summary", summary] + (["--action", action] if action else []),
                           capture_output=True, text=True, timeout=60)
        ok = r.returncode == 0
    except Exception as e:
        ok, r = False, e
    head = (text.splitlines() or [summary or ""])[0]  # empty detail text (recovery note) must not crash the log line
    deps.log(f"starve alert {'sent' if ok else 'FAILED'}: {head}" + ("" if ok else f" ({str(r)[:200]})"))
    for line in text.splitlines()[1:]:
        deps.log(f"  {line}")
    return ok

_PURE_EXPORTS = ('CLAUDE_ONLY_RE', 'QUOTA_RE', 'AG_DISABLED_RE', 'AG_DISABLED_HIT_RE', 'PANE_SPINNER_RE', 'NEON_PROBE_TIMEOUT_S', 'QUOTA_HIT_RE', 'QUOTA_TAIL_LINES', 'RESET_RE')
_STATEFUL_EXPORTS = ('usage_high', 'service_start_ok', 'force_dry', 'quiet_now', 'holds', 'ledger', 'today_starts', 'free_slots', '_format_ag_disabled_why', '_pause_antigravity_disabled', 'resolve_launch_model', 'neon_cap', 'neon_eligible', 'neon_probe', '_last_reset', 'has_reset', 'reset_ms', '_write_json', 'pause_neon', '_boat_claude_live_usage', 'boat_claude_lane_open', '_boat_policy', '_boat_routable', '_mac_routable', 'sync_boat_billing_state', 'requeue_billing_failures', 'clear_auto_boat_off', 'neon_lane_open', 'set_active_neon_model', 'neon_lane_pick', 'quota_watch', 'starve_groups', 'starve_text', 'starve_check', 'save_starve', 'starve_send')
