"""Fable probe, model roles, vertex overlay, E2BIG, and stack catalog helpers for mc-spawn (P0-3)."""
import contextlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


def limitwatch_fable_open(now_ms=None, *, deps):
    """Same rule as limitwatchFableOpen in src/models.ts: some account has both its weekly Fable and shared weekly window open."""
    now_ms = now_ms if now_ms is not None else time.time() * 1000
    try:
        w = json.load(open(deps.LIMITWATCH)).get("windows") or {}
    except Exception:
        return True
    def is_open(v):
        r = v.get("resetsAt") if v else None
        return v is None or v.get("fraction", 0) < 1 or (isinstance(r, (int, float)) and not isinstance(r, bool) and r <= now_ms)
    accts = [k[:-len(":7d:fable")] for k in w if k.endswith(":7d:fable")]
    return not accts or any(is_open(w.get(a + ":7d:fable")) and is_open(w.get(a + ":7d")) for a in accts)

def fable_probe_cached(now_ms, *, deps):
    """The cached probe verdict (True/False) while fresh, else None."""
    try:
        p = json.load(open(deps.FABLE_PROBE))
        ok, at = p.get("ok"), p.get("checkedAt")
        if not isinstance(ok, bool) or isinstance(at, bool) or not isinstance(at, (int, float)) or at > now_ms:
            return None
        return ok if now_ms - at < (deps.FABLE_PROBE_OK_TTL_MS if ok else deps.FABLE_PROBE_FAIL_TTL_MS) else None
    except Exception:
        return None

def fable_probe_verdict(rc, out, err, *, deps):
    """Same as fableProbeVerdict in src/models.ts: ok only when OMP exited 0 and answered; '429' for a rate limit."""
    if rc == 0 and "ok" in (out or "").lower():
        return {"ok": True, "status": "ok"}
    m = re.search(r"\b429\b.*?retry-after-ms=(\d+)", err or "", re.S)
    if m or re.search(r"\b429\b", err or ""):
        return {"ok": False, "status": "429", **({"retryAfterMs": int(m.group(1))} if m else {})}
    return {"ok": False, "status": "error", "detail": ((err or "").strip().splitlines() or [f"rc={rc}"])[-1][:200]}

def run_fable_probe(now_ms=None, *, deps):
    """One live Fable request through OMP's own account pick; writes and returns the cache entry. Never raises."""
    omp = os.environ.get("MC_SPAWN_OMP") or os.path.join(deps.HOME, ".local/bin/omp")
    # PI_CONFIG_FILES would add config overlays (the vertex one turns autoRedeem on): never pass it to the probe
    env = {k: v for k, v in os.environ.items() if k != "PI_CONFIG_FILES"}
    try:
        r = subprocess.run([omp, *deps.FABLE_PROBE_ARGS], cwd=tempfile.gettempdir(), stdin=subprocess.DEVNULL, env=env,
                           capture_output=True, text=True, errors="replace", timeout=deps.FABLE_PROBE_TIMEOUT_S)
        entry = _call(deps, "fable_probe_verdict", fable_probe_verdict, r.returncode, r.stdout, r.stderr)
    except subprocess.TimeoutExpired:
        entry = {"ok": False, "status": "error", "detail": "timeout"}
    except Exception as e:  # a missing omp, a bad binary: no answer = no Fable, never a failed spawn
        entry = {"ok": False, "status": "error", "detail": type(e).__name__}
    entry = {**entry, "checkedAt": int(now_ms if now_ms is not None else time.time() * 1000), "by": "mc-spawn"}
    tmp = f"{deps.FABLE_PROBE}.{os.getpid()}.tmp"
    try:
        os.makedirs(os.path.dirname(deps.FABLE_PROBE), exist_ok=True)
        with open(tmp, "w") as f:
            json.dump(entry, f)
        os.replace(tmp, deps.FABLE_PROBE)
    except Exception:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
    return entry

def fable_available(now_ms=None, probe=True, *, deps):
    """Same rule as fableAvailable in src/models.ts: limitwatch shows Fable room AND the live probe (cached) passed.
    A stale or missing probe runs one now when `probe`; otherwise it counts as passed (limitwatch alone)."""
    now = now_ms if now_ms is not None else time.time() * 1000
    if not _call(deps, "limitwatch_fable_open", limitwatch_fable_open, now):
        return False
    cached = _call(deps, "fable_probe_cached", fable_probe_cached, now)
    if cached is not None:
        return cached
    return _call(deps, "run_fable_probe", run_fable_probe, now_ms)["ok"] if probe else True  # checkedAt = probe end, unless a test pins now_ms

def fable_probe_state(now_ms=None, *, deps):
    """For --dry-run: 'fresh-ok' / 'fresh-fail' from the cache, else 'stale' (a real spawn probes first)."""
    cached = _call(deps, "fable_probe_cached", fable_probe_cached, now_ms if now_ms is not None else time.time() * 1000)
    return "stale" if cached is None else "fresh-ok" if cached else "fresh-fail"

def vertex_overlay(write=True, *, deps):
    """The --config path a Vertex job gets: VERTEX_OVERLAY_STABLE, refreshed from this release's overlay when its bytes
    differ (temp file + os.replace, so a running job never reads a half-written file and the path never disappears).
    write=False (dry run) only reports the path. If the refresh fails, the job gets the existing stable copy, else the
    release path (old behavior), and the log says why; a missing overlay is worse than an older or removable one."""
    src = os.path.realpath(deps.VERTEX_OVERLAY)
    dst = deps.VERTEX_OVERLAY_STABLE
    if not write:
        return dst
    tmp = None
    try:
        with open(src, "rb") as f:
            data = f.read()
        try:
            with open(dst, "rb") as f:
                same = f.read() == data
        except OSError:
            same = False
        if not same:
            os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dst) or ".", prefix=".vertex-overlay.", suffix=".tmp")
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, 0o644)
            os.replace(tmp, dst)
            tmp = None
        return dst
    except OSError as e:
        # On any failure an existing stable copy wins: its path survives every install, and this release's overlay can
        # itself be gone (a long-running mc-spawn whose release a later install deleted).
        use = dst if os.path.isfile(dst) else src
        with contextlib.suppress(Exception):
            deps.log(f"vertex overlay: stable copy {dst} not refreshed ({e}); this job gets {use}")
        return use
    finally:
        if tmp:
            with contextlib.suppress(OSError):
                os.unlink(tmp)

# Card fm-spawn-no-openai-inherit (owner 2026-11-22, AGENTS.md "Claude only": jobs never route to Codex/OpenAI).
# A job without --model starts on OMP's global modelRoles.default (config.yml), and its advisor and subagents use the
# other global roles. On 2026-11-21 an interactive session set default and advisor to openai-codex/gpt-6-luna for 11 h;
# every job started then ran on OpenAI. When a global role is OpenAI/Codex, a job now gets one more --config overlay
# with those roles set to JOB_SAFE_MODEL (an overlay's modelRoles.default sets the start model; checked with OMP 19.1.0).
# No --model pin: the card `model` field stays "default", because "anthropic/claude-opus-5-5" in that field means the
# Boat Claude lane (lane_of), and a pinned rig job would be counted in the wrong lane.
JOB_SAFE_MODEL = "anthropic/claude-opus-5-5"

BARE_OPENAI_RE = re.compile(r"^(gpt|chatgpt|codex|o\d)")  # OMP fuzzy-matches a bare --model id (gpt-6-luna)

def is_openai_model(model, *, deps):
    """True for an OpenAI/Codex model: the provider part starts with "openai" (openai-codex/…), or a later part does
    after an optional "~" (openrouter/~openai/…, venice/openai-gpt-…), or a bare id without a provider that OMP would
    fuzzy-match to an OpenAI model (gpt-…, codex-…). Open-weight gpt-oss ids count only on an openai* provider:
    nous/openai/gpt-oss-…:free can be a free promo failover model (claude-quota-failover), which jobs must keep.
    Case, quotes and a thinking suffix (:max) do not matter. A Claude, Gemini or Qwen id never matches."""
    m = str(model or "").strip().strip("'\"").lower()
    if not m:
        return False
    parts = m.split("/")
    if len(parts) == 1:
        return bool(BARE_OPENAI_RE.match(m)) and "gpt-oss" not in m
    if parts[0].startswith("openai"):
        return True
    return "gpt-oss" not in m and any(p.lstrip("~").startswith("openai") for p in parts[1:])

def omp_model_roles(path=None, *, deps):
    """{role: model} from the `modelRoles:` map of OMP's config: block style, or a one-line flow map
    (`modelRoles: {default: x, advisor: y}`). Quotes removed, thinking suffix kept; an empty, `null` or `~` value counts
    as unset. {} for a missing or unreadable file or no such map (roles_overlay then adds a safe default)."""
    try:
        with open(path or deps.OMP_CONFIG, encoding="utf-8") as f:
            lines = f.read().splitlines()
    except (OSError, ValueError):
        return {}
    roles, inside = {}, False

    def put(key, val):
        v = val.strip().strip("'\"").strip()
        if v and not v.startswith("#") and v.lower() not in ("null", "~"):
            roles[key] = v

    for line in lines:
        if not inside:
            flow = re.match(r"^modelRoles:\s*\{(.*)\}\s*(#.*)?$", line)
            if flow:
                for item in flow.group(1).split(","):
                    k, sep, v = item.partition(":")
                    if sep and re.fullmatch(r"\s*[A-Za-z0-9_.-]+\s*", k):
                        put(k.strip(), v)
                return roles
            inside = re.match(r"^modelRoles:\s*(#.*)?$", line) is not None
            continue
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if not line[:1].isspace():
            break
        m = re.match(r"^\s+([A-Za-z0-9_.-]+):[ \t]*(\S*)", line)
        if m:
            put(m.group(1), m.group(2))
    return roles

def roles_overlay(roles, write=True, *, deps):
    """The --config overlay that replaces every OpenAI role of `roles` with JOB_SAFE_MODEL (other roles listed as they
    are, so a replace-style merge keeps them too), or None when every role is safe. A missing `default` role (or no
    readable config) is unsafe too: OMP then picks its own start model, and on 2026-11-21 19:46-20:44 ET (config with
    no default after a failover restore) that was openai-codex/gpt-6-luna; the overlay then adds default: JOB_SAFE_MODEL.
    Written atomically to ROLES_OVERLAY when the bytes differ; write=False (dry run) only returns the path."""
    if "default" in roles and not any(_call(deps, "is_openai_model", is_openai_model, v) for v in roles.values()):
        return None
    fixed = {k: JOB_SAFE_MODEL if _call(deps, "is_openai_model", is_openai_model, v) else v for k, v in roles.items()}
    fixed.setdefault("default", JOB_SAFE_MODEL)
    body = "# Written by mc-spawn (card fm-spawn-no-openai-inherit): jobs never use OpenAI/Codex roles.\nmodelRoles:\n" + \
        "".join(f"  {k}: {v}\n" for k, v in fixed.items())
    if not write:
        return deps.ROLES_OVERLAY
    try:
        with open(deps.ROLES_OVERLAY) as f:
            if f.read() == body:
                return deps.ROLES_OVERLAY
    except OSError:
        pass
    os.makedirs(os.path.dirname(deps.ROLES_OVERLAY) or ".", exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(deps.ROLES_OVERLAY) or ".", prefix=".no-openai-roles.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(body)
        os.chmod(tmp, 0o644)
        os.replace(tmp, deps.ROLES_OVERLAY)
    finally:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
    return deps.ROLES_OVERLAY

def stack_omp_args(stack, now_ms=None, probe=True, model=None, boat=False, *, deps):
    """OMP autostart args for a job. `model` (card autogrind-dual-model-throughput: --model, e.g. the Neon lane) replaces
    the stack's model pick; the vertex overlay config stays (its saved-resets setting does not name a model).
    Never OpenAI/Codex (card fm-spawn-no-openai-inherit): an explicit OpenAI `model` is dropped (the stack's own pick is
    used), and when a global model role is OpenAI the job also gets the roles overlay. A Boat job (`boat`) runs no
    local OMP (its sandbox worker gets only Antigravity or Boat Claude models), so it gets no overlay.
    probe=False (dry run) writes nothing; the stderr lines are printed either way."""
    if _call(deps, "is_openai_model", is_openai_model, model):
        msg = f"model {model} dropped: jobs never start on OpenAI/Codex (the stack's own pick is used)"
        if probe:
            with contextlib.suppress(Exception):
                deps.log(msg)
        print(f"mc-spawn: {msg}", file=sys.stderr)
        model = None
    if stack not in deps.VERTEX_STACKS:
        out = ["--model", model] if model else []
    else:
        fable = False if model else _call(deps, "fable_available", fable_available, now_ms, probe)
        out = (["--model", model] if model else ["--model", deps.FABLE_MODEL] if fable else []) + \
            ["--config", _call(deps, "vertex_overlay", vertex_overlay, write=probe)]
    if not boat:
        roles = _call(deps, "omp_model_roles", omp_model_roles)
        try:
            ovl = _call(deps, "roles_overlay", roles_overlay, roles, write=probe)
        except OSError as e:  # never a failed spawn; the job then keeps the global roles
            ovl = None
            print(f"mc-spawn: roles overlay not written ({e}); OpenAI roles stay for this job", file=sys.stderr)
        if ovl:
            bad = [f"{k}={v}" for k, v in roles.items() if _call(deps, "is_openai_model", is_openai_model, v)] + ([] if "default" in roles else ["default unset"])
            msg = f"global model roles ({', '.join(bad)}) -> {JOB_SAFE_MODEL} for this job (roles overlay {ovl})"
            if probe:
                with contextlib.suppress(Exception):
                    deps.log(msg)
            print(f"mc-spawn: {msg}", file=sys.stderr)
            out += ["--config", ovl]
    return out

def job_model(sargs, *, deps):
    """The model a job starts on, for the card's `model` field (dashboard chip)."""
    return next((sargs[i + 1] for i, a in enumerate(sargs[:-1]) if a == "--model"), "default")

def effective_worker_model(sargs, *, deps):
    """Normalized provider/model id a rig-local job starts on (resolving 'default' via omp_model_roles())."""
    sys.path.insert(0, deps.HERE)
    import mc_outcomes
    jm = _call(deps, "job_model", job_model, sargs)
    if jm and jm != "default":
        norm = mc_outcomes.normalize_model_id(jm)
        if norm:
            return norm
    roles = _call(deps, "omp_model_roles", omp_model_roles)
    d = roles.get("default")
    if d and not _call(deps, "is_openai_model", is_openai_model, d):
        norm = mc_outcomes.normalize_model_id(d)
        if norm:
            return norm
    return JOB_SAFE_MODEL

def _e2big_mod(*, deps):
    if deps.HERE not in sys.path:
        sys.path.insert(0, deps.HERE)
    import mc_e2big
    return mc_e2big

def _e2big_context_threshold(env=None, *, deps):
    """Max combined context + prompt bytes before antigravity-cli/* falls back to Opus (<= 0 disables guard)."""
    return _call(deps, "_e2big_mod", _e2big_mod).e2big_context_threshold(env, warn_prefix="mc-spawn")

def measure_context_bytes(cwd, *, home=None, deps):
    """Total byte size of OMP-loaded global and ancestor context files (shared via scripts/mc_e2big.py)."""
    return _call(deps, "_e2big_mod", _e2big_mod).measure_context_bytes(cwd, home=home or deps.HOME)

def _estimate_initial_prompt_bytes(task, args, p, stack, fresh_info=None, gaps=None, *, deps):
    """Estimate UTF-8 byte length of the initial `herdr agent prompt` message before tab creation."""
    msg = f"Read {task} and do the task."
    if fresh_info:
        brief = deps.build_counterfactual_brief(
            fresh_info["card"], fresh_info["attempt"], fresh_info["prior_branch"],
            fresh_info["failure_note"], fresh_info["keep_tests"],
        )
        msg = brief + "\n\n" + msg
    pane_ph = "w0:p000"
    msg += (" Owner questions: ONLY as a fenced ```ask JSON block posted via the bot /post (buttons), never as a numbered list;"
            " last option \"✏️ Other (type or dictate a reply)\"; put"
            + (f" \"pane\": \"{pane_ph}\"" + (f", \"card\": \"{args.card}\"" if args.card else ""))
            + " in the /post body so the menu lands in this job's own channel and Chief gets only a one-line link;"
            " read the message back and confirm it has buttons.")
    if args.card:
        msg += (f" Card: {args.card} (update it with mc set/mc field)."
                f" Last step: write the worker-done receipt with mc receipt {args.card} done|failed|blocked"
                f" \"<summary>\" --verified live|tests --evidence <commit/file/URL> --review-rounds <N> --ci-first-pass yes|no|na"
                f" (flow: ~/Documents/reports/web/chief/flow.md; the last two feed the outcome log);"
                f" Flow: full also needs --evidence \"Agent review: <head SHA>\" from the fresh-context review of the"
                f" head you ship (or \"Agent review: none (<reason>)\" when there is no code diff);"
                f" a blocked receipt that waits for a time takes --until <ISO> or --window remotevps-deploy|market-closed"
                f" (a prose time gate without them is refused), so the card resumes on its own;"
                f" run mc beat {args.card} during long silent work."
                f" When an owner answer changes the scope, run mc title {args.card} \"<new scope>\" and"
                f" mc beat {args.card} \"now: <what you do next>\" at once (the board shows it as the now line)."
                f" Coordination (stack {stack}): run mc board --stack {stack} before each new step; post"
                f" mc status {args.card} \"<one line>\" (or mc beat {args.card} \"<note>\") every 10-15 min; before you"
                f" touch a shared PR, branch, deploy, file area or service, run mc claim {args.card} <resource>"
                " (refused = another job holds it: wait or talk to it).")
    if gaps:
        msg += f" The task file names no {', '.join(gaps)}: write your own before you start and report against it."
    msg += " For engineering work follow ~/Documents/reports/web/chief/flow.md."
    msg += (f" Time budget: 4 h wall-clock max; if stuck, file mc receipt {args.card} blocked before hitting it."
            if args.card else " Time budget: 4 h wall-clock max; file a blocked receipt before hitting it if stuck.")
    msg += (" Fix bugs and gaps you find on the spot inside this job's scope (own commit, same gates); file a follow-up"
            " card only when the fix needs an owner gate, is destructive, touches files another job claimed, lives in"
            " another repo or is too large: mc add ... --why-not-fixed \"<kind>: <why>\" (mc refuses a job's card without"
            " it and lists similar open cards: add to those instead of a new card).")
    if p and p.get("moved"):
        msg += (f" REPO MOVED: {p['moved']}. The task text may name the old folder: read there if you must, but edit, "
                f"commit and merge only in {p['cwd']}.")
    if p and p.get("worktree"):
        with contextlib.suppress(Exception):
            msg += " " + deps.merge_steps(p["repo"], p["worktree"], p["branch"], p["base"], card=args.card, push=p.get("push"))
    return len(msg.encode("utf-8"))

def e2big_preflight_model(stack, model, cwd, *, prompt_bytes=0, probe=True, now_ms=None, env=None, home=None, resolved_sargs=None, deps):
    """Card neon-first-e2big-root-fix (supersedes 80 KB default from fix-agy-e2big-0005-live): optional opt-in
    context-byte pre-flight guard (default 0 = disabled, since OMP 19.x sends system prompts over ACP stdin and
    `e2big-env-guard.ts` scrubs >120 KiB `.env` vars). When `MC_SPAWN_E2BIG_CONTEXT_MAX_BYTES` > 0 and combined
    context + prompt bytes >= threshold for antigravity-cli/*, falls back to JOB_SAFE_MODEL when Anthropic quota
    is open. Returns (selected_model, info_dict_or_None)."""
    threshold = _call(deps, "_e2big_context_threshold", _e2big_context_threshold, env)
    if threshold <= 0 or not cwd:
        return model, None
    sys.path.insert(0, deps.HERE)
    import mc_agquota, mc_outcomes
    preview_args = resolved_sargs if resolved_sargs is not None else _call(deps, "stack_omp_args", stack_omp_args, stack, probe=False, model=model, boat=False)
    eff_model = _call(deps, "effective_worker_model", effective_worker_model, preview_args)
    if not mc_agquota.is_antigravity(eff_model):
        return model, None
    ctx_bytes, p_bytes, total_bytes = _call(deps, "_e2big_mod", _e2big_mod).total_e2big_bytes(cwd, prompt_bytes, home=home or deps.HOME)
    if total_bytes < threshold:
        return model, None
    eff_env = dict(os.environ if env is None else env)
    eff_env.setdefault("MC_SPAWN_STATE", deps.STATE)
    quota = mc_outcomes.cross_model_quota_status(env=eff_env, now_ms=now_ms)
    ant_open = quota.get("anthropicOpen")
    detail = f"context files {ctx_bytes} B" + (f" + prompt {p_bytes} B = {total_bytes} B" if p_bytes else "")
    if ant_open is True:
        info = {
            "reason": "e2big_preflight_fallback",
            "contextBytes": ctx_bytes,
            "promptBytes": p_bytes,
            "totalBytes": total_bytes,
            "thresholdBytes": threshold,
            "fromModel": eff_model,
            "toModel": JOB_SAFE_MODEL,
            "cwd": cwd,
        }
        msg = (f"e2big_preflight_fallback: {detail} >= {threshold} B in {cwd}; "
               f"switching {eff_model} -> {JOB_SAFE_MODEL}")
        if probe:
            with contextlib.suppress(Exception):
                deps.log(msg)
        print(f"mc-spawn: {msg}", file=sys.stderr)
        return JOB_SAFE_MODEL, info
    info = {
        "reason": "e2big_preflight_skipped",
        "contextBytes": ctx_bytes,
        "promptBytes": p_bytes,
        "totalBytes": total_bytes,
        "thresholdBytes": threshold,
        "fromModel": eff_model,
        "anthropicOpen": ant_open,
        "cwd": cwd,
    }
    msg = (f"e2big_preflight_skipped: {detail} >= {threshold} B in {cwd}, "
           f"keeping {eff_model} (anthropicOpen={ant_open})")
    if probe:
        with contextlib.suppress(Exception):
            deps.log(msg)
    print(f"mc-spawn: {msg}", file=sys.stderr)
    return model, info

def cross_model_review_plan(card, flow, sargs, *, boat_env=None, mac_overflow=False, env=None, now_ms=None, deps):
    """Quota-aware Step 6 cross-model review assignment for rig-local Flow: full cards, else None."""
    if not card or flow != "full" or boat_env or mac_overflow:
        return None
    try:
        sys.path.insert(0, deps.HERE)
        import mc_outcomes
        eff_env = dict(os.environ if env is None else env)
        eff_env.setdefault("MC_SPAWN_STATE", deps.STATE)
        wm = _call(deps, "effective_worker_model", effective_worker_model, sargs)
        return mc_outcomes.review_assignment_for_job(card, worker_model=wm, env=eff_env, now_ms=now_ms)
    except Exception as e:
        with contextlib.suppress(Exception):
            deps.log(f"WARN: cross-model review plan skipped for {card}: {e}")
        return None

def cross_model_review_prompt(plan, *, base_ref=None, deps):
    """Step 6 review instruction injected into rig Flow: full worker prompts, or '' when disabled/not applicable."""
    if not isinstance(plan, dict) or not plan.get("enabled"):
        return ""
    try:
        sys.path.insert(0, deps.HERE)
        import mc_outcomes
        return mc_outcomes.format_review_prompt(plan, base_ref=base_ref)
    except Exception:
        return ""

def load_stacks(*, deps):
    """Merge legacy config router.stacks, then the catalog, into STACK_AREAS / STACK_KEYWORDS (bad files are skipped)."""
    entries = []
    try:
        cfg = json.load(open(os.environ.get("OMP_BOT_CONFIG", os.path.join(deps.HOME, ".config/omp-discord/config.json"))))
        entries += ((cfg.get("router") or {}).get("stacks") or []) if isinstance(cfg, dict) else []
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    try:
        cat = json.load(open(deps.STACKS_FILE))
        entries += (cat.get("stacks") if isinstance(cat, dict) else cat) or []
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    for s in entries:
        name = s.get("name") if isinstance(s, dict) else None
        if not (isinstance(name, str) and deps.STACK_NAME.match(name)):
            continue
        name = "chief" if name == "firstmate" else name  # old-name-ok: a catalog from before the rename
        # an entry with areas replaces the list (the catalog may move an area to a new stack)
        if isinstance(s.get("areas"), list):
            deps.STACK_AREAS[name] = sorted({"chief" if x.lower() == "firstmate" else x.lower()  # old-name-ok: same
                                             for x in s["areas"] if isinstance(x, str)})
        else:
            deps.STACK_AREAS.setdefault(name, [])
        if isinstance(s.get("keywords"), list):
            deps.STACK_KEYWORDS[name] = [str(x).lower() for x in s["keywords"] if isinstance(x, str)]

_UNSET = object()


def stack_of_area(area, default=_UNSET, *, deps):
    """Stack for a card area (case-insensitive; 'Example Org: ...' counts as 'example org'); `default` when unknown."""
    if default is _UNSET:
        default = deps.JOB_STACK
    a = (area or "").strip().lower()
    for cand in (a, a.split(":", 1)[0].strip()):
        for stack, areas in deps.STACK_AREAS.items():
            if cand and (cand == stack or cand in areas):
                return stack
    return default

def stack_of_text(text, *, deps):
    """Stack whose keywords match the text best (whole words/phrases, like src/router.ts keywordScores); None on a tie."""
    t = (text or "").lower().replace("’", "'")
    if re.search(r"(^|[^a-z0-9])vertex([^a-z0-9]|$)", t) and "vertex" in deps.STACK_AREAS:
        return "vertex"  # owner rule, as in src/router.ts ruleRoute
    scores = []
    for stack, kws in deps.STACK_KEYWORDS.items():
        hits = {k for k in kws if k.strip() and re.search(
            r"(^|[^a-z0-9])" + r"[\s-]+".join(map(re.escape, re.split(r"[\s-]+", k.strip()))) + r"([^a-z0-9]|$)", t)}
        if hits:
            scores.append((len(hits), stack))
    scores.sort(reverse=True)
    if scores and (len(scores) == 1 or scores[0][0] > scores[1][0]):
        return scores[0][1]
    return None

def slugify_stack(text, *, deps):
    s = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")[:30].rstrip("-")
    return s if deps.STACK_NAME.match(s) else None

def ensure_stack(name, area=None, *, deps):
    """Owner 2026-10-28: a topic with no stack gets a new one. Add `name` to the catalog (scripts/stack-add.ts,
    never overwriting an existing entry) when it is unknown. Returns the stack name; chief if the add fails."""
    if name in deps.STACK_AREAS:
        return name
    a = (area or "").split(":", 1)[0].strip().lower()
    cmd = ["bun", deps.STACK_ADD, "--name", name, "--title", name.replace("-", " ").title(),
           "--description", f"{a or name} (auto-created by mc-spawn)", "--by", "mc-spawn auto", "--only-if-missing"]
    if a:
        cmd += ["--areas", a]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        err = r.stderr.strip()[:200] if r.returncode else None
    except (OSError, subprocess.SubprocessError) as e:
        err = str(e)[:200]
    if err is not None:
        deps.log(f"stack: auto-create {name} failed ({err}); using {deps.JOB_STACK}")
        return deps.JOB_STACK
    deps.STACK_AREAS[name] = [a] if a else []
    deps.log(f"stack: auto-created {name} in {deps.STACKS_FILE}" + (f" (area {a})" if a else ""))
    return name

def resolve_stack(stack=None, area=None, text=None, create=True, *, deps):
    """--stack (any catalog name; an unknown valid name is created), else the card area, else keywords in the
    card title/label, else a new stack named after the area. meta-dev (never chief) when there is no topic at all."""
    if stack:
        if deps.job_stack(stack) != stack:
            deps.log(f"stack: {stack} takes no jobs (card firstmate-stack-no-jobs); using {deps.JOB_STACK}")
            return deps.JOB_STACK
        return _call(deps, "ensure_stack", ensure_stack, stack) if create else stack
    hit = _call(deps, "stack_of_area", stack_of_area, area, None) or _call(deps, "stack_of_text", stack_of_text, text)
    if hit:
        return deps.job_stack(hit)
    name = _call(deps, "slugify_stack", slugify_stack, (area or "").split(":", 1)[0])
    if name:
        return _call(deps, "ensure_stack", ensure_stack, name, area) if create else name
    return deps.JOB_STACK

_PURE_EXPORTS = ('JOB_SAFE_MODEL', 'BARE_OPENAI_RE')
_STATEFUL_EXPORTS = ('limitwatch_fable_open', 'fable_probe_cached', 'fable_probe_verdict', 'run_fable_probe', 'fable_available', 'fable_probe_state', 'vertex_overlay', 'is_openai_model', 'omp_model_roles', 'roles_overlay', 'stack_omp_args', 'job_model', 'effective_worker_model', '_e2big_mod', '_e2big_context_threshold', 'measure_context_bytes', '_estimate_initial_prompt_bytes', 'e2big_preflight_model', 'cross_model_review_plan', 'cross_model_review_prompt', 'load_stacks', 'stack_of_area', 'stack_of_text', 'slugify_stack', 'ensure_stack', 'resolve_stack')
