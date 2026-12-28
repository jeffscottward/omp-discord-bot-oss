"""Workspace overflow, safe tab close, terminal adoption, and Discord channel helpers for mc-spawn (P0-3)."""
import contextlib
import argparse
import fcntl
import itertools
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


def workspaces(*, deps):
    """Herdr's workspace list ([{workspace_id, label, tab_count, ...}]) or None when Herdr does not answer."""
    ws = (deps.herdr("workspace", "list", check=False).get("result") or {}).get("workspaces")
    return ws if isinstance(ws, list) else None

def ws_tabs(ws, *, deps):
    return deps.herdr("tab", "list", "--workspace", ws, check=False).get("result", {}).get("tabs") or []

def live_tab_count(ws, all_panes=None, *, deps):
    """(live_count, total_count, dead_count) of tabs in workspace `ws` (card fm-ratelimit-dead-panes).
    A tab whose agent panes are all dead (dead_tab) counts as free toward MAX_TABS; total_count still enforces
    the physical ceiling MAX_TABS * 2 so unclosed dead tabs cannot grow unboundedly."""
    tabs = _call(deps, "ws_tabs", ws_tabs, ws)
    total = len(tabs)
    if all_panes is None:
        all_panes = deps.panes()
    dead = sum(1 for t in tabs if t.get("tab_id") and deps.dead_tab(t["tab_id"], all_panes)) if all_panes else 0
    return total - dead, total, dead

def has_room(ws, all_panes=None, *, deps):
    """The workspace may get another tab: live tabs <= MAX_TABS and total tabs <= MAX_TABS * 2."""
    live, total, _dead = _call(deps, "live_tab_count", live_tab_count, ws, all_panes)
    return live <= deps.MAX_TABS and total <= deps.MAX_TABS * 2

def family(ws, wl, *, deps):
    """(base label, [workspace ids]) of ws's family: the base workspace first, then base-2, base-3, ... in number
    order. ws itself may be an overflow workspace ("Github-2" whose "Github" exists). ws is always in the list."""
    me = next((w for w in wl if w.get("workspace_id") == ws), None)
    label = str((me or {}).get("label") or "")
    m = re.fullmatch(r"(.+)-(\d+)", label)
    base = m.group(1) if m and any(str(w.get("label") or "") == m.group(1) for w in wl) else label
    if not base:
        return base, [ws]
    num = re.compile(re.escape(base) + r"-(\d+)")
    rank = []
    for w in wl:
        lab, wid = str(w.get("label") or ""), w.get("workspace_id")
        n = 1 if lab == base else (int(num.fullmatch(lab).group(1)) if num.fullmatch(lab) else 0)
        if wid and (n >= 1 or wid == ws):
            rank.append((n or 1, wid != ws, wid))  # same label twice: the caller's workspace first
    return base, [wid for *_, wid in sorted(rank)]

def fam_key(ws, *, deps):
    """The family's base label (else ws): one alert key per family, whichever member the caller sits in."""
    wl = _call(deps, "workspaces", workspaces)
    return (_call(deps, "family", family, ws, wl)[0] if wl and ws else "") or str(ws)

def place(ws, all_panes=None, *, deps):
    """Where the next job tab goes: {"ws": id} (existing workspace with room), {"new": label} (create that overflow
    workspace) or {"refused": text}. Reads Herdr only; creates nothing."""
    if not ws:
        return {"ws": ws}
    if all_panes is None:
        all_panes = deps.panes()
    wl = _call(deps, "workspaces", workspaces)
    if wl and not any(w.get("workspace_id") == ws for w in wl):
        # A closed overflow workspace (a queued resume may still name it): start from Herdr's first workspace.
        ws = wl[0].get("workspace_id")
    if _call(deps, "has_room", has_room, ws, all_panes):
        return {"ws": ws}
    if deps.MAX_WORKSPACES <= 1:
        return {"refused": "overflow is off: MC_SPAWN_MAX_WORKSPACES=1"}
    if wl is None:
        return {"refused": "herdr workspace list gave no answer"}
    base, fam = _call(deps, "family", family, ws, wl)
    if not base:  # "<id>-2" would never count as a member: no ceiling
        return {"refused": f"workspace {ws} has no label, so it has no overflow workspaces"}
    for wid in fam:
        if wid != ws and _call(deps, "has_room", has_room, wid, all_panes):
            return {"ws": wid}
    if len(fam) >= deps.MAX_WORKSPACES:
        return {"refused": f"all {len(fam)} workspaces of {base} ({', '.join(fam)}) are full"}
    labels = {str(w.get("label") or "") for w in wl}
    return {"new": next(f"{base}-{n}" for n in range(2, 1000) if f"{base}-{n}" not in labels)}

def tab_cap(ws, all_panes=None, *, deps):
    """None when a job tab can start in ws or one of its overflow workspaces; else the refusal text (hard ceiling:
    MAX_WORKSPACES workspaces of MAX_TABS live tabs each and MAX_TABS * 2 physical tabs, or Herdr does not list its
    workspaces)."""
    if all_panes is None:
        all_panes = deps.panes()
    pl = _call(deps, "place", place, ws, all_panes)
    if "refused" not in pl:
        return None
    live, total, dead = _call(deps, "live_tab_count", live_tab_count, ws, all_panes)
    count_txt = (f"{live} live tabs ({total} total, {dead} dead; max {deps.MAX_TABS}, physical ceiling {deps.MAX_TABS * 2})"
                 if dead else f"{total} tabs (max {deps.MAX_TABS})")
    # The first line (refused.jsonl keeps 300 chars of it, the alert uses it) says what is full; the next says what to do.
    lines = [f"mc-spawn: refused: Herdr workspace {ws} already has {count_txt} and no "
             f"overflow workspace can take the job ({pl['refused']}; max {deps.MAX_WORKSPACES} workspaces). Nothing was created.",
             "Close finished tabs first (`mc-spawn --close-finished --dry-run` lists the safe ones, "
             "`mc-spawn --close-finished` closes them), then start the job again."]
    try:
        r = subprocess.run([deps.TABWATCH, "--list-closable", "--json"], capture_output=True, text=True, timeout=60)
        c = json.loads(r.stdout)
        for x in c.get("closable") or []:
            lines.append(f"  closes automatically (mc-tabwatch, finished + receipt): {x['tab']} {x['label']}")
        for x in c.get("look_finished") or []:
            lines.append(f"  looks finished, check then `herdr tab close {x['tab']}`: {x['label']} [{x['status']}]")
        if len(lines) == 2:
            lines.append("  no tab looks finished; ask Chief/the owner which tabs to close")
    except Exception as e:
        lines.append(f"  (could not list closable tabs: {e}; run mc-tabwatch --list-closable)")
    return "\n".join(lines)

@contextlib.contextmanager
def ws_lock(*, deps):
    """One placement at a time (pick a workspace + create the tab), so two starts never make the same overflow
    workspace or both take the last free tab."""
    os.makedirs(deps.STATE, exist_ok=True)
    with open(os.path.join(deps.STATE, "workspace.lock"), "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        yield

def _wall_alert_fallback_path(primary_path, *, deps):
    import hashlib
    rt = os.environ.get("XDG_RUNTIME_DIR") or f"/tmp/mc-spawn-{os.getuid()}"
    key = hashlib.sha256(os.path.dirname(os.path.realpath(primary_path)).encode("utf-8")).hexdigest()[:12]
    return os.path.join(rt, "mc-spawn", f"{key}-{os.path.basename(primary_path)}")

def _write_wall_alert_state(path, seen, *, deps):
    """Persist wall-alert cooldown state atomically; fall back to XDG_RUNTIME_DIR tmpfs on OSError.
    Returns the written path, or None if both primary and fallback fail (caller fails closed)."""
    for target in (path, _call(deps, "_wall_alert_fallback_path", _wall_alert_fallback_path, path)):
        tmp = f"{target}.tmp.{os.getpid()}"
        try:
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(seen, f)
            os.replace(tmp, target)
            return target
        except OSError:
            try:
                if os.path.exists(tmp):
                    os.unlink(tmp)
            except OSError:
                pass
    return None

def _load_wall_alert_state(path, *, deps):
    fb = _call(deps, "_wall_alert_fallback_path", _wall_alert_fallback_path, path)
    p_data = deps._json(path, None)
    f_data = deps._json(fb, None) if os.path.isfile(fb) else None
    if isinstance(p_data, dict) and isinstance(f_data, dict):
        try:
            return f_data if os.path.getmtime(fb) > os.path.getmtime(path) else p_data
        except OSError:
            return p_data
    if isinstance(p_data, dict):
        return p_data
    return f_data if isinstance(f_data, dict) else {}

def wall_alert(text, key, cards=(), dry=False, url=None, *, deps):
    """A start that cannot get a tab is never silent (owner 2026-11-20): one #omp-alerts line per `key` per
    WALL_ALERT_S (a failed post is tried again next time), and the reason in the note of each card in `cards` (once
    per card and key in the same window; cards in waiting/open/done keep their note). Never raises.
    Persists cooldown state (with XDG_RUNTIME_DIR tmpfs fallback) BEFORE posting so ENOSPC cannot spam #omp-alerts."""
    cards = [c for c in ([cards] if isinstance(cards, str) else cards) if c]
    if dry:
        return
    path = os.path.join(deps.STATE, "wall-alerts.json")
    fb_path = _call(deps, "_wall_alert_fallback_path", _wall_alert_fallback_path, path)
    lk = None
    try:
        for lk_path in (path + ".lock", fb_path + ".lock"):
            try:
                os.makedirs(os.path.dirname(lk_path), exist_ok=True)
                lk = open(lk_path, "w")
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
            deps.log(f"wall alert {key}: could not acquire primary or tmpfs lock (ENOSPC); failing closed")
            return
        now = deps._now_ms()
        seen = {k: v for k, v in _call(deps, "_load_wall_alert_state", _load_wall_alert_state, path).items()
                if isinstance(v, (int, float)) and now - v < deps.WALL_ALERT_S * 1000}
        if key not in seen:  # persist cooldown BEFORE posting so ENOSPC never spams #omp-alerts
            seen[key] = now
            if _call(deps, "_write_wall_alert_state", _write_wall_alert_state, path, seen) is None:
                deps.log(f"wall alert {key}: state write failed on primary and tmpfs; failing closed without posting")
                return
            tag = f" ⚓ item:{cards[0]}" if len(cards) == 1 else ""
            ok, detail = _call(deps, "post", post, "omp-alerts", f"⛔ {text[:600]}{tag}", url=url, timeout=5)
            deps.log(f"wall alert {key}: {'posted ' + detail if ok else 'FAILED ' + detail}")
            if not ok:
                seen.pop(key, None)
                _call(deps, "_write_wall_alert_state", _write_wall_alert_state, path, seen)
        for card in cards:
            if f"{key}|note|{card}" in seen:
                continue
            try:
                st = str((json.loads(deps.run([deps.MC, "get", card], check=False).stdout or "{}") or {}).get("s") or "")
                if st in ("planned", "backlog", "partial", "blocked", "running"):  # owner states need an action
                    r = deps.run([deps.MC, "set", card, st, f"⛔ mc-spawn could not start the job: {text[:300]}", "--from", st], check=False)
                    if r.returncode == 0:
                        seen[f"{key}|note|{card}"] = now
            except Exception as e:
                deps.log(f"wall alert {key}: note for {card} failed: {e!r}")
        _call(deps, "_write_wall_alert_state", _write_wall_alert_state, path, seen)
    except Exception as e:
        deps.log(f"wall alert {key} failed: {e!r}")
    finally:
        if lk is not None:
            try:
                lk.close()
            except OSError:
                pass

# Brief lint (pstack orchestrate brief template, 2026-10-25): a side session without a goal, a done check or a
# verify step drifts. Warn only (the owner's task files stay free-form); the gaps also go into the prompt.
BRIEF_PARTS = (
    ("goal", re.compile(r"(?im)^\s*(#+\s*)?(goal|target|task\b|objective|what to do)|^#\s+\S")),
    ("done check", re.compile(r"(?i)\b(acceptance|done check|definition of done|deliverables?|success|pass when|(stop|finish|done|complete)( only)? (when|if|after|condition))")),
    ("verify step", re.compile(r"(?i)\b(verify|verification|test(s|ed)?\b|prove|check that|evidence)")),
)

def brief_gaps(text, *, deps):
    """Missing brief parts (goal / done check / verify step) in a task file's text."""
    return [name for name, rx in BRIEF_PARTS if not rx.search(text or "")]

def pick_stack(args, create=True, *, deps):
    """resolve_stack over --stack, the card's area and title, and --label (owner 2026-10-28: never no stack)."""
    card = {}
    if args.card:
        r = deps.run([deps.MC, "get", args.card], check=False)
        try:
            card = json.loads(r.stdout) or {}
        except Exception:
            card = {}
    text = " ".join(x for x in (card.get("t"), getattr(args, "label", None)) if isinstance(x, str))
    return deps.resolve_stack(args.stack, card.get("area"), text, create=create)

def pane_channel(pane, *, deps):
    """Discord channel id the bot's mirror made for this pane (or tab) id (agents.json), or None."""
    try:
        entries = json.load(open(deps.AGENTS))
    except Exception:
        return None
    return next((e["channelId"] for e in entries
                 if pane in (e.get("paneId"), e.get("tabId")) and e.get("channelId") and not e.get("archived")
                 and e.get("machine", "rig") == "rig"), None)  # Herdr ids are per host; mc-spawn runs on the rig

def ensure_job_channel(pane, timeout=4, *, deps):
    """Best-effort bot /mirror/ensure so mc-spawn's JSON output includes the clickable job channel right away."""
    ch = _call(deps, "pane_channel", pane_channel, pane)
    if ch:
        return ch
    if deps.CHANNEL_WAIT_S <= 0 or os.environ.get("MC_SPAWN_NO_WAITER") == "1":
        return None
    import urllib.request
    req = urllib.request.Request(
        deps.MIRROR_ENSURE_URL,
        data=json.dumps({"pane": pane}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = json.loads(r.read() or b"{}")
            cid = str(data.get("channelId") or "").strip()
            if cid and cid.isdigit():
                return cid
    except Exception:
        pass
    return _call(deps, "pane_channel", pane_channel, pane)

def open_ask_channels(*, deps):
    """Channel ids with an unanswered, unclosed owner ask menu (asks.json), or None when the file is unreadable."""
    try:
        with open(deps.ASKS) as f:
            data = json.load(f)
    except FileNotFoundError:
        return set()
    except Exception:
        return None
    out = set()

    def walk(o):
        if isinstance(o, dict):
            if o.get("setId"):
                if o.get("channelId") and not o.get("answered") and not o.get("closedAt"):
                    out.add(o["channelId"])
                return
            for v in o.values():
                walk(v)
        elif isinstance(o, list):
            for v in o:
                walk(v)
    walk(data)
    return out

def post(channel, text, url=None, body=None, timeout=30, *, deps):
    """Bot loopback /post (or another loopback endpoint with its own body). Returns (ok, detail)."""
    import urllib.error, urllib.request
    req = urllib.request.Request(url or deps.POST_URL, data=json.dumps(body or {"channel": channel, "text": text}).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return True, json.loads(r.read() or b"{}").get("url", "")
    except urllib.error.HTTPError as e:
        return False, f"{e.code} {e.read().decode(errors='replace')[:200]}"
    except Exception as e:
        return False, str(e)[:200]

def omp_pane_of(ref, *, deps):
    """A Herdr pane id for a pane or tab id: the tab's OMP pane (Stop needs a pane id). None when not found."""
    if deps.PANE_ID.match(ref):
        return ref
    panes_ = (deps.herdr("pane", "list", check=False).get("result") or {}).get("panes") or []
    in_tab = [p for p in panes_ if p.get("tab_id") == ref and deps.PANE_ID.match(p.get("pane_id") or "")]
    omp = [p for p in in_tab if p.get("agent") == "omp"] or in_tab
    return omp[0]["pane_id"] if omp else None

def notify_owner(summary, action, *, deps):
    """Last resort when the bot cannot post: omp-notify (Discord via the bot first, then ntfy, which does not need the
    bot). Returns True when one transport accepted it."""
    for extra in ({}, {"OMP_NOTIFY_TRANSPORT": "ntfy"}):
        try:
            r = subprocess.run([deps.NOTIFY, "--kind", "error", "--summary", summary[:240], "--action", action[:240]],
                               capture_output=True, text=True, timeout=60, env={**os.environ, **extra})
            if r.returncode == 0:
                deps.log(f"channel: owner notified via {extra.get('OMP_NOTIFY_TRANSPORT', 'default')} transport")
                return True
            deps.log(f"channel: omp-notify ({extra or 'default'}) failed: {(r.stderr or r.stdout).strip()[:200]}")
        except (OSError, subprocess.SubprocessError) as e:
            deps.log(f"channel: omp-notify failed: {e}")
    return False

def stack_fallback(args, pane, *, deps):
    """Owner 2026-10-28 (card stack-catalog): no mirrored channel in time (category full, rate limit). Post the job
    in its stack thread with a ❌ Stop button for its OMP pane and alert Chief (bot /stack-job). Retries with
    backoff over ~15 min (a bot restart); if the bot never takes it, the owner gets omp-notify. Never silent."""
    stop_pane = _call(deps, "omp_pane_of", omp_pane_of, pane)
    rr = _call(deps, "_clean_rig_reason", _clean_rig_reason, getattr(args, "rig_reason", None))
    rig_line = f"🖥️ **Host: omarchy-rig** (why not Boat: {rr})\n" if rr else ""
    text = (f"📝 **Terminal job** (mc-spawn): {args.label}\nCard: `{args.card or '-'}` · stack: {args.stack} · pane `{stop_pane or pane}`\n"
            + rig_line
            + "It has no Discord channel yet."  # line start is matched by withoutWaitLine (src/mirror/stackjobs.ts)
            + (" The bot keeps trying and updates this message. ❌ Stop sends Esc to its OMP turn." if stop_pane else "")
            + (f"\nTask file: `{args.task}`" if args.task else ""))
    body = {"stack": args.stack, "text": text,
            "alert": f"Terminal job **{args.label}** got no Discord channel within {deps.CHANNEL_WAIT_S} s"
                     f" (card `{args.card or '-'}`, pane `{stop_pane or pane}`)."}
    if stop_pane:
        body["pane"] = stop_pane
    detail = ""
    for attempt, delay in enumerate([*deps.FALLBACK_DELAYS, None], 1):
        ok, detail = _call(deps, "post", post, None, None, url=deps.STACK_JOB_URL, body=body)
        if ok:
            return True, detail
        deps.log(f"channel: stack-job post for {pane} failed (attempt {attempt}): {detail}")
        if re.match(r"4\d\d ", detail):
            break  # the bot refused the body (e.g. unknown stack): a retry cannot succeed
        if delay is not None:
            time.sleep(delay)
    _call(deps, "notify_owner", notify_owner, f"Terminal job {args.label} (stack {args.stack}, pane {stop_pane or pane}) has no Discord channel"
                 f" and the bot did not take the stack post: {detail}",
                 f"Stop it in Herdr if needed: herdr agent send-keys {stop_pane or pane} esc")
    return False, detail

def _clean_rig_reason(rig_reason, *, deps):
    return " ".join(str(rig_reason or "").split())[:200]

def channel_text(label, card, stack, task, full=True, pane=None, rig_reason=None, *, deps):
    if not task:  # --adopt: a terminal job that started without mc-spawn
        return (f"📌 **Terminal job** (mc-spawn --adopt): {label}\nCard: `{card or '-'}` · stack: {stack}\n"
                f"This channel mirrors Herdr pane `{pane}`.")
    rr = _call(deps, "_clean_rig_reason", _clean_rig_reason, rig_reason)
    rig_line = f"🖥️ **Host: omarchy-rig** (why not Boat: {rr})\n" if rr else ""
    head = f"📝 **Task** (mc-spawn): {label}\nCard: `{card or '-'}` · stack: {stack}\n{rig_line}"
    if not full:
        return head + f"Task file: `{task}`"
    try:
        body = open(task).read().strip()
    except Exception:
        body = ""
    body = body.replace("```ask", "```text")  # the task text must not become an owner menu
    if len(body) > 1500:
        body = body[:1500].rstrip() + "\n…"
    return head + (f"\n{body}\n\n" if body else "") + f"Task file: `{task}`"

def gave_card_back(card, pane, *, deps):
    """True when the job's own worker already gave the card back and ended (card planned, or in backlog by now, and no
    longer linked to the pane, pane back at its plain shell): e.g. mc-boat-worker exits at once while the Claude token
    waits for a refresh.
    Such a job needs no channel and no alert. Any doubt is False, so the alert goes out."""
    if not card or not deps.PANE_ID.match(pane or ""):
        return False
    try:
        c = json.loads(deps.run([deps.MC, "get", card], check=False).stdout or "")
        return (c.get("s") in ("planned", "backlog") and pane not in str(c.get("job") or "")
                and deps.plain_shell(pane))
    except Exception:
        return False

def await_channel(args, *, deps):
    """Wait until the mirror lists the pane with a channel, then post the task text there."""
    pane, deadline = args.await_channel, time.time() + deps.CHANNEL_WAIT_S
    ch = _call(deps, "pane_channel", pane_channel, pane)
    while not ch and time.time() < deadline:
        time.sleep(5 * deps.PAUSE)
        ch = _call(deps, "pane_channel", pane_channel, pane)
    if not ch and args.task and _call(deps, "gave_card_back", gave_card_back, args.card, pane):
        deps.log(f"channel: {pane} ({args.label}) ended and gave card {args.card} back; no channel, no alert")
        return 0
    if not ch:
        ok, detail = _call(deps, "stack_fallback", stack_fallback, args, pane)
        deps.log(f"channel: no mirrored channel for {pane} ({args.label}) within {deps.CHANNEL_WAIT_S} s; "
            + (f"posted in the {args.stack} stack thread with Stop: {detail}" if ok else f"stack fallback FAILED: {detail}"))
        if ok and not args.task:
            _call(deps, "adopted_update", adopted_update, lambda d: d.__setitem__(pane, {"card": args.card, "stack": args.stack, "fallback": detail,
                                                          "tsMs": int(time.time() * 1000)}))
        return 0 if ok else 3
    rig_reason = getattr(args, "rig_reason", None)
    ok, detail = _call(deps, "post", post, ch, _call(deps, "channel_text", channel_text, args.label, args.card, args.stack, args.task, pane=pane, rig_reason=rig_reason))
    if not ok and args.task:  # e.g. the bot refused the text: post the short form
        deps.log(f"channel: full task post to {ch} failed ({detail}); posting the short form")
        ok, detail = _call(deps, "post", post, ch, _call(deps, "channel_text", channel_text, args.label, args.card, args.stack, args.task, full=False, rig_reason=rig_reason))
    deps.log(f"channel: {pane} ({args.label}) -> {ch}: {'posted ' + detail if ok else 'post failed: ' + detail}")
    if ok and not args.task:
        _call(deps, "adopted_update", adopted_update, lambda d: d.__setitem__(pane, {"card": args.card, "channel": ch, "tsMs": int(time.time() * 1000)}))
    return 0 if ok else 2

HERDR_ID = re.compile(r"^w[A-Za-z0-9]+:[pt][A-Za-z0-9]+$")

def adopted_update(fn, *, deps):
    os.makedirs(deps.STATE, exist_ok=True)
    with open(deps.ADOPTED + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        try:
            data = json.load(open(deps.ADOPTED))
        except Exception:
            data = {}
        fn(data)
        with open(deps.ADOPTED + ".tmp", "w") as f:
            json.dump(data, f, indent=1)
        os.replace(deps.ADOPTED + ".tmp", deps.ADOPTED)
        return data

_WAITER_UNIT_SEQ = itertools.count(1)

_WAITER_ENV_KEYS = (
    "HOME", "PATH",
    "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
    "HERDR_SOCKET_PATH", "HERDR_BIN",
    "OMP_BOT_HTTP_PORT", "OMP_BOT_STACKS", "OMP_BOT_STATE_DIR", "OMP_BOT_CONFIG",
    "OMP_NOTIFY_TRANSPORT", "OMP_NOTIFY_CHANNEL",
    "MC_SPAWN_STATE", "MC_SPAWN_AGENTS", "MC_SPAWN_POST_URL",
    "MC_SPAWN_STACKJOB_URL", "MC_SPAWN_CHANNEL_WAIT_S",
    "MC_SPAWN_FALLBACK_DELAYS", "MC_SPAWN_FAST",
    "MC_SPAWN_HERDR", "MC_SPAWN_MC", "MC_SPAWN_NOTIFY",
)

def _seccomp_mode(status_path="/proc/self/status", *, deps):
    """Read Linux /proc/self/status Seccomp mode (0=off, 1=strict, 2=filter). Returns 0 when unavailable."""
    try:
        with open(status_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                if line.startswith("Seccomp:"):
                    val = int(line.split(":", 1)[1].strip())
                    return val if val in (0, 1, 2) else 0
    except (OSError, ValueError):
        pass
    return 0

def _systemd_waiter_cmd(cmd, log_path, pane, *, env=None, deps):
    """Build a `systemd-run --user` command so `--await-channel` runs at Seccomp=0 under `systemd --user`.
    Returns None if `cmd` is empty or `log_path` is not a safe normalized file path."""
    if not cmd or not isinstance(log_path, str) or not log_path.strip():
        return None
    if any(c in log_path for c in ("\x00", "\n", "\r")):
        return None
    try:
        abs_log = re.sub(r"^/+", "/", os.path.normpath(os.path.abspath(log_path)))
    except OSError:
        return None
    if any(c in abs_log for c in ("\x00", "\n", "\r")) or os.path.isdir(abs_log):
        return None
    safe_pane = re.sub(r"[^A-Za-z0-9_-]+", "-", str(pane or "")).strip("-")[:48] or "pane"
    unit = f"mc-spawn-waiter-{safe_pane}-{os.getpid()}-{time.monotonic_ns()}-{next(_WAITER_UNIT_SEQ)}"
    desc = f"mc-spawn channel waiter ({safe_pane})"
    wait_s = getattr(deps, "CHANNEL_WAIT_S", 120) or 0
    fb_s = sum(getattr(deps, "FALLBACK_DELAYS", ()) or ())
    runtime_max = max(600, int(wait_s + fb_s + 600))
    sd_bin = getattr(deps, "SYSTEMD_RUN", None) or ("/usr/bin/systemd-run" if os.path.exists("/usr/bin/systemd-run") else "systemd-run")
    wd_args = []
    try:
        cwd = re.sub(r"^/+", "/", os.path.normpath(os.getcwd()))
        if cwd and not any(c in cwd for c in ("\x00", "\n", "\r")) and os.path.isdir(cwd):
            wd_args = [f"--working-directory={cwd}"]
    except OSError:
        pass
    src_env = os.environ if env is None else env
    env_args = ["--setenv=PYTHONUTF8=1"]
    for k in _WAITER_ENV_KEYS:
        v = src_env.get(k)
        if not v or any(c in v for c in ("\x00", "\n", "\r")):
            continue
        if k == "HERDR_SOCKET_PATH" and ("/mc-spawn/isolated/" in v or "/mc-isolate" in v):
            continue
        env_args.append(f"--setenv={k}={v}")
    return [
        sd_bin,
        "--user",
        "--quiet",
        "--collect",
        "--expand-environment=no",
        f"--unit={unit}",
        f"--description={desc}",
        "-p", "Type=exec",
        "-p", "KillMode=control-group",
        "-p", "StandardInput=null",
        "-p", f"RuntimeMaxSec={runtime_max}",
        "-p", f"StandardOutput=append:{abs_log}",
        "-p", f"StandardError=append:{abs_log}",
        *wd_args,
        *env_args,
        "--",
        *cmd,
    ]

def start_waiter(pane, label, stack, card=None, task=None, rig_reason=None, *, deps):
    # MC_SPAWN_NO_WAITER=1: tests (test_mc_boat, test_mc_isolate) set it, but it was never read, so every test start
    # left a detached 120 s --await-channel process behind (found by card lane-auto-group-switch).
    if deps.CHANNEL_WAIT_S <= 0 or os.environ.get("MC_SPAWN_NO_WAITER") == "1":
        return
    cmd = [sys.executable, deps.SELF, "--await-channel", pane, f"--label={label}", "--stack", stack]
    cmd += ([f"--card={card}"] if card else []) + ([f"--task={task}"] if task else [])
    rr = _call(deps, "_clean_rig_reason", _clean_rig_reason, rig_reason)
    cmd += ([f"--rig-reason={rr}"] if rr else [])
    try:
        os.makedirs(deps.STATE, exist_ok=True)
    except OSError:
        pass
    # Card fm-spawn-await-channel-seccomp-enosys: when mc-spawn runs inside OMP bash (Seccomp=2 USER_NOTIF),
    # a Popen child inherits the seccomp filter and hits ENOSYS once the parent OMP exits. Escape via systemd-run.
    seccomp = _call(deps, "_seccomp_mode", _seccomp_mode)
    if seccomp > 0:
        if os.environ.get("DBUS_SESSION_BUS_ADDRESS") == "disabled:":
            deps.log(f"channel: waiter systemd-run skipped for {pane} (seccomp={seccomp}): user bus disabled; falling back to Popen")
        else:
            sd_cmd = _call(deps, "_systemd_waiter_cmd", _systemd_waiter_cmd, cmd, deps.LOG, pane)
            if sd_cmd is None:
                deps.log(f"channel: waiter systemd-run skipped for {pane} (seccomp={seccomp}): unsafe log path; falling back to Popen")
            else:
                try:
                    log_dir = os.path.dirname(os.path.abspath(deps.LOG))
                    if log_dir:
                        os.makedirs(log_dir, exist_ok=True)
                except OSError:
                    pass
                try:
                    r = subprocess.run(sd_cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=15)
                    if r.returncode == 0:
                        return
                    detail = " ".join((r.stderr or r.stdout or "").split())[:200]
                    deps.log(f"channel: waiter systemd-run failed for {pane} (seccomp={seccomp}, rc={r.returncode}): {detail or 'no output'}; falling back to Popen")
                except subprocess.TimeoutExpired:
                    unit_arg = next((a.split("=", 1)[1] for a in sd_cmd if a.startswith("--unit=")), None)
                    if unit_arg:
                        sctl = getattr(deps, "SYSTEMCTL", None) or ("/usr/bin/systemctl" if os.path.exists("/usr/bin/systemctl") else "systemctl")
                        try:
                            subprocess.run([sctl, "--user", "stop", unit_arg], stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=3)
                        except (OSError, subprocess.SubprocessError):
                            pass
                    deps.log(f"channel: waiter systemd-run timed out for {pane} (seccomp={seccomp}) after 15s; falling back to Popen")
                except (OSError, subprocess.SubprocessError) as e:
                    deps.log(f"channel: waiter systemd-run failed for {pane} (seccomp={seccomp}): {e}; falling back to Popen")
    lf = None
    try:
        log_dir = os.path.dirname(os.path.abspath(deps.LOG))
        if log_dir:
            os.makedirs(log_dir, exist_ok=True)
        lf = open(deps.LOG, "a")
    except OSError as e:
        deps.log(f"channel: waiter log open failed for {pane}: {e}; starting detached without log redirect")
    if lf is not None:
        with lf:
            subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=lf, stderr=lf, start_new_session=True)
    else:
        subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

def adopt(pane, card, stack, label, dry_run=False, *, deps):
    """Give a live terminal job its stack (on the card) and post a note in its mirrored channel once it has one.
    The bot's mirror makes the channel for every live OMP pane by itself; this links card, stack and channel."""
    stack = (deps.ensure_stack(stack) if stack and not dry_run else stack) or \
        _call(deps, "pick_stack", pick_stack, argparse.Namespace(stack=None, card=card, label=label), create=not dry_run)
    label = label or card or pane
    out = {"pane": pane, "card": card, "stack": stack, "channel": _call(deps, "pane_channel", pane_channel, pane)}
    if dry_run:
        print(json.dumps({"dry_run": True, **out}, ensure_ascii=False))
        return 0
    if card:
        deps.run([deps.MC, "field", card, "job", pane], check=False)
        deps.run([deps.MC, "field", card, "stack", stack], check=False)
    _call(deps, "start_waiter", start_waiter, pane, label, stack, card)
    deps.log(f"adopt {pane} card {card or '-'} stack {stack} channel {out['channel'] or 'pending'}")
    print(json.dumps(out, ensure_ascii=False))
    return 0

def adopt_all(dry_run=False, *, deps):
    """Adopt every open card whose `job` is a live Herdr pane/tab: set a missing stack (area, else meta-dev) and
    post one note per pane in its channel. Repeatable: panes already noted (adopted.json) are skipped."""
    try:
        data = json.load(open(deps.ITEMS))
    except Exception as e:
        sys.exit(f"mc-spawn --adopt-all: cannot read {deps.ITEMS}: {e}")
    items = data if isinstance(data, list) else data.get("items", [])
    live = set()
    for p in deps.panes():
        live.update(x for x in (p.get("pane_id"), p.get("tab_id")) if x)
    try:
        done = json.load(open(deps.ADOPTED))
    except Exception:
        done = {}
    n, started, waits = 0, set(), []
    noted_channels = {v.get("channel") for v in done.values() if isinstance(v, dict)}
    for c in items:
        job = c.get("job")
        job = str((job[0] if job else "") if isinstance(job, list) else (job or "")).strip()
        if c.get("s") == "done" or not HERDR_ID.match(job) or job not in live:
            continue
        stack = deps.resolve_stack(c.get("stack"), c.get("area"), c.get("t"), create=not dry_run)
        ch = _call(deps, "pane_channel", pane_channel, job)
        # one note per pane/channel, even when several cards link it (or one links the pane, another its tab)
        posted = job in done or job in started or (ch and (ch in started or ch in noted_channels))
        print(f"{'DRY ' if dry_run else ''}adopt {job} card {c.get('id')} stack {stack}"
              f"{'' if c.get('stack') else ' (set)'} channel {ch or 'pending'}"
              f"{' (already noted)' if posted else ''}")
        n += 1
        if not posted:
            started.update(x for x in (job, ch) if x)
        if dry_run:
            continue
        if not c.get("stack"):
            deps.run([deps.MC, "field", c["id"], "stack", stack], check=False)
        if not posted:
            # Trading cards: no title in Discord (it can carry positions or account data), as on the master queue.
            # Any card on the trading stack counts ("Trading: ..." areas map there too), not only area == "trading".
            trading = stack == "trading" or str(c.get("area") or "").strip().lower().startswith("trading")
            label = c["id"] if trading and deps.FIN_RE.search(c.get("t") or "") else (c.get("t") or c["id"])  # owner 2026-10-30: subject, no "Trading card" prefix
            waits.append(argparse.Namespace(await_channel=job, label=label, stack=stack, card=c["id"], task=None))
    deps.log(f"adopt-all: {n} live terminal job(s){' (dry run)' if dry_run else ''}")
    # In-process waits, joined: a detached child would die with a systemd one-shot unit's cgroup.
    if waits and deps.CHANNEL_WAIT_S > 0:
        import threading
        ts = [threading.Thread(target=getattr(deps, "await_channel", lambda *_a, **_kw: await_channel(*_a, deps=deps, **_kw)), args=(w,)) for w in waits]
        for t in ts:
            t.start()
        for t in ts:
            t.join()
    if not n:
        print("mc-spawn --adopt-all: no open card links a live terminal pane")
    return 0

SPINNER = re.compile("[\u2801-\u28ff]")  # OMP's braille spinner in the terminal title while it works

OPEN_OK = {"done", "backlog"}  # card states that do not hold a tab

KEEP_LABELS = {"firstmate", "chief"}

def _norm(s, *, deps):
    return (s or "").strip().lower()

def _job_refs(it, *, deps):
    j = it.get("job")
    return {_call(deps, "_norm", _norm, x) for x in (j if isinstance(j, list) else str(j or "").split(",")) if _call(deps, "_norm", _norm, x)}

def _spawn_cards(*, deps):
    """tab id -> card from spawned.jsonl (the card mc-spawn started in that tab)."""
    out = {}
    try:
        for line in open(deps.SPAWNED):
            try:
                r = json.loads(line)
            except Exception:
                continue
            if r.get("tab") and r.get("card"):
                out[r["tab"]] = r["card"]
    except OSError:
        pass
    return out

def pane_idle(p, *, deps):
    return p.get("agent_status") in ("idle", "done") and not SPINNER.search(p.get("terminal_title") or "")

def plan_close(tabs, all_panes, items, spawn_cards, *, deps):
    """Return [(tab, close: bool, why)]. Rules: (a) every pane idle/done or a dead OMP pane; (b) no card outside
    done/backlog has job = a pane of the tab, the tab id or its label; (c) the tab's own mc-spawn card, if any, is
    done, or every agent pane of the tab is dead (dead_tab; card fm-dead-pane-slots).
    Dedupe: same label in several tabs where only one tab holds a live card job -> the others may close."""
    by_id = {i.get("id"): i for i in items}
    live = [i for i in items if _call(deps, "_norm", _norm, i.get("s")) not in OPEN_OK]
    tp = {}
    for p in all_panes:
        tp.setdefault(p.get("tab_id"), []).append(p)

    def holders(t):
        refs = {_call(deps, "_norm", _norm, t["tab_id"]), _call(deps, "_norm", _norm, t.get("label"))} | {_call(deps, "_norm", _norm, p.get("pane_id")) for p in tp.get(t["tab_id"], [])}
        refs.discard("")
        return [i["id"] for i in live if _call(deps, "_job_refs", _job_refs, i) & refs]

    def pane_holders(t):  # label match excluded: used to find which duplicate really holds the job
        refs = {_call(deps, "_norm", _norm, t["tab_id"])} | {_call(deps, "_norm", _norm, p.get("pane_id")) for p in tp.get(t["tab_id"], [])}
        return [i["id"] for i in live if _call(deps, "_job_refs", _job_refs, i) & refs]

    dead_by_tab = {t["tab_id"]: deps.dead_tab(t["tab_id"], all_panes) for t in tabs}

    def active_pane_holders(t):
        hs = pane_holders(t)
        if dead_by_tab.get(t["tab_id"]):  # a dead planned-only tab must never become dup_keeper for live siblings
            hs = [cid for cid in hs if _call(deps, "_norm", _norm, (by_id.get(cid) or {}).get("s")) != "planned"]
        return hs

    groups = {}
    for t in tabs:
        if _call(deps, "_norm", _norm, t.get("label")):
            groups.setdefault(_call(deps, "_norm", _norm, t.get("label")), []).append(t)
    dup_keeper = {}
    for lab, ts in groups.items():
        if len(ts) > 1:
            owners = [t["tab_id"] for t in ts if active_pane_holders(t)]
            if len(owners) == 1:
                dup_keeper[lab] = owners[0]

    out = []
    asks_open = _call(deps, "open_ask_channels", open_ask_channels)  # card ask-answer-wrong-session: a pane waiting on an owner menu is not finished
    for t in tabs:
        tid, lab = t["tab_id"], _call(deps, "_norm", _norm, t.get("label"))
        ps = tp.get(tid, [])
        if t.get("focused"):
            out.append((t, False, "focused tab"))
            continue
        if lab in KEEP_LABELS:
            out.append((t, False, "Chief tab"))
            continue
        tab_done = t.get("agent_status") == "done"  # the cap refusal's "[done]" test (mc-tabwatch looks_finished)
        dead = dead_by_tab[tid]  # every agent pane stopped for good (card fm-dead-pane-slots / fm-ratelimit-dead-panes)
        if not dead and lab not in dup_keeper:
            chans = {c for c in (_call(deps, "pane_channel", pane_channel, p.get("pane_id")) for p in ps) if c} | ({_call(deps, "pane_channel", pane_channel, tid)} - {None})
            if asks_open is None:
                out.append((t, False, "cannot read asks.json (an open owner question may wait here)"))
                continue
            if chans & asks_open:
                out.append((t, False, "open owner question in its job channel (the answer must reach this pane)"))
                continue
        # A done tab may hold non-agent panes (plain Terminal, status unknown); only a working/blocked status or a
        # spinner makes them busy (same test as mc-tabwatch, card fmspawn-close-finished 2026-11-03). A dead OMP pane
        # keeps Herdr's working/blocked status forever: it is not busy. In a dead tab a non-agent pane counts as idle
        # only when it runs its plain shell (a dev server or sign-in prompt keeps the tab).
        busy = [p.get("pane_id") for p in ps
                if not (_call(deps, "pane_idle", pane_idle, p) or deps.dead_pane(p)
                        or (tab_done and p.get("agent_status") not in ("working", "blocked")
                            and not SPINNER.search(p.get("terminal_title") or ""))
                        or (dead and not p.get("agent") and not deps.panes_mod().session_path(p)
                            and p.get("agent_status") not in ("working", "blocked") and deps.plain_shell(p.get("pane_id"))))]
        if busy or not ps:
            out.append((t, False, f"pane(s) not idle/done: {', '.join(busy) or 'no pane info'}"))
            continue
        h = pane_holders(t) if lab in dup_keeper else holders(t)
        if dead:  # card fm-ratelimit-dead-panes: a requeued planned card still naming a dead tab must not hold it open
            h = [cid for cid in h if _call(deps, "_norm", _norm, (by_id.get(cid) or {}).get("s")) != "planned"]
        if h:
            out.append((t, False, f"live card job: {', '.join(h)}" + (f"; {dead}: resume or unlink the card" if dead else "")))
            continue
        own = spawn_cards.get(tid)
        is_dup = lab in dup_keeper and dup_keeper[lab] != tid
        if own and not dead:  # a dead pane ends its job whatever the card says; a resume starts a new tab
            st = _call(deps, "_norm", _norm, (by_id.get(own) or {}).get("s"))
            rec = deps._receipt(own).get("result") in ("done", "failed")
            if st != "done" and not rec and not tab_done:
                out.append((t, False, f"own card {own} is {st or 'missing'}, no receipt, Herdr does not mark the tab done"))
                continue
            if st in ("running", "waiting", "open", "planned") and not rec:
                # A Herdr "done" status does not end a live job (e.g. a trading watch between checks).
                out.append((t, False, f"own card {own} is {st} (live job; no done/failed receipt)"))
                continue
        if not own and not is_dup and not tab_done:
            out.append((t, False, "no mc-spawn card and Herdr does not mark the tab done (may be an owner tab)"
                        + (f"; {dead}" if dead else "")))
            continue
        if is_dup:
            out.append((t, True, f"restore duplicate of '{t.get('label')}'; job lives in {dup_keeper[lab]}"))
        else:
            why = f"{dead}, no live card job" if dead else "all panes idle, no live card job"
            if own:
                st = _call(deps, "_norm", _norm, (by_id.get(own) or {}).get("s"))
                why += f", own card {own} " + ("done" if st == "done"
                                              else "receipted" if deps._receipt(own).get("result") in ("done", "failed")
                                              else f"{st or 'missing'} (job pane dead)" if dead
                                              else "not done but Herdr marks the tab done")
            out.append((t, True, why))
    return out

def close_finished(args, *, deps):
    all_panes = deps.panes()
    ws = deps.pick_workspace(all_panes, args.workspace)
    # Every workspace of ws's family (home + overflow, card fm-spawn-workspace-overflow); Herdr closes an overflow
    # workspace by itself when its last tab closes.
    wl = _call(deps, "workspaces", workspaces) if ws else None
    ids = _call(deps, "family", family, ws, wl)[1] if wl else [ws]
    tabs = list({t["tab_id"]: t for wid in ids for t in _call(deps, "ws_tabs", ws_tabs, wid) if t.get("tab_id")}.values())
    try:
        items = json.load(open(deps.ITEMS)).get("items") or []
    except Exception as e:
        print(f"mc-spawn --close-finished: cannot read cards ({e}); nothing closed", file=sys.stderr)
        return 2
    closed = 0
    for t, ok, why in _call(deps, "plan_close", plan_close, tabs, all_panes, items, _call(deps, "_spawn_cards", _spawn_cards)):
        if ok and not args.dry_run:
            r = deps.herdr("tab", "close", t["tab_id"], check=False)
            if "error" in r:
                ok, why = False, f"herdr tab close failed: {json.dumps(r)[:150]}"
            else:
                closed += 1
                sess = [s for p in all_panes if p.get("tab_id") == t["tab_id"] for s in [deps.panes_mod().session_path(p)] if s]
                deps.log(f"close-finished closed {t['tab_id']} ({t.get('label')}): {why}"
                    + (f"; session {', '.join(sess)}" if sess else ""))  # a closed job's context stays findable
        tag = ("DRY would close" if args.dry_run else "closed") if ok else "keep"
        print(f"{tag}: {t['tab_id']} {t.get('label') or ''} — {why}")
    print(f"tabs: {len(tabs)}; closed: {closed}{' (dry run)' if args.dry_run else ''}")
    return 0

_PURE_EXPORTS = ('BRIEF_PARTS', 'HERDR_ID', 'SPINNER', 'OPEN_OK', 'KEEP_LABELS', '_WAITER_ENV_KEYS')
_STATEFUL_EXPORTS = ('workspaces', 'ws_tabs', 'live_tab_count', 'has_room', 'family', 'fam_key', 'place', 'tab_cap', 'ws_lock', '_wall_alert_fallback_path', '_write_wall_alert_state', '_load_wall_alert_state', 'wall_alert', 'brief_gaps', 'pick_stack', 'pane_channel', 'ensure_job_channel', 'open_ask_channels', 'post', 'omp_pane_of', 'notify_owner', 'stack_fallback', '_clean_rig_reason', 'channel_text', 'gave_card_back', 'await_channel', 'adopted_update', '_seccomp_mode', '_systemd_waiter_cmd', 'start_waiter', 'adopt', 'adopt_all', '_norm', '_job_refs', '_spawn_cards', 'pane_idle', 'plan_close', 'close_finished')
