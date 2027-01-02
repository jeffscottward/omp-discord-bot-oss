#!/usr/bin/env python3
"""Channel cleanup = delete (owner 2026-10-23): "archive" a Discord channel means DELETE it once the learners
have scanned its OMP sessions. The OMP chat logs stay on disk as the record (like the TUI).

Candidates: channels of closed mirrored panes (agents.json entry archived=true) and every channel still in a
legacy 📦 Archive category (config mirror.categories.archive / mirror.archives, if any are left).
Rule (owner 2026-11-05, msg 1450000000499122176, supersedes the 2026-11-01 40-channel gate, which is gone):
a channel with no message for 7 days whose job is done and that holds no open work is deleted, in any category.
A candidate is deleted only when ALL of these hold:
  (a) idle: no Discord message and no OMP log write for IDLE_DAYS days (7 unless --idle-days N says otherwise; config
      mirror.stackIdleDays {stack: days} gives the channels in one stack's categories a shorter time);
  (b) the learners are done with it. Learners that read per-session OMP logs:
        daily-skill-bot (nightly 04:00 aar-loop over ~/.omp/agent/sessions + the bot's sessions folder, rig+Mac).
      It collects metrics over EVERY session of its window but sends only the 40 most informative of ~180 per day
      to the model (DSB_MAX_SESSIONS cost cap), so most sessions never get a per-session marker
      (runs/<day>/batch-NN.json + batch-NN.aar.json). Waiting for a marker held ~300 channels forever (card
      channel-purge-stuck, 2026-11-07). Decision: a log with a marker newer than the channel's last activity is
      "learned"; a log without one is deletable once a completed daily run ended after the channel's last activity
      (the learner is alive and had its chance), because the OMP log stays on disk and the learners can still read it.
      No completed daily run since the last activity = HOLD (the learner is down).
      No OMP session log on disk at all = nothing for the learners to process: deletable by (a) and (c) alone
      (a live pane never is). --empty-dupes: an empty closed pane channel in a pane mirror category goes without
      the idle wait (nothing to learn, nothing to copy; re-read at delete time).
      Other scanners (failure-digest, mc-sweep, card sweep, mc-autoclear) read logs/journal or tracker
      cards, not channels; open cards are protected below.
  (c) a JSON safety copy of the Discord messages, including every thread (active, archived public and private), is written first (a thread listing error holds the channel);
  and the channel is not protected: keepChannelIds or any configured *ChannelId(s) (Chief, needs-you, alerts), linked by an open
  Chief card (q/src/l), has an open ask menu (asks.json), or a queued bot job.
  (d) it has no open item (owner 2026-12-26, card idle-ask-skip-open-items: never archive an idle channel with an open
      item): the sweep's own card match (scripts/open-item-match.ts: channel and thread ids, channel name, pane, tab, card
      ids in the messages) finds no not-done card. In every mode. A failed match holds the channel. The scan matches
      without messages; the full match runs on the safety copy right before each delete, and in a dry run too.
--drop-categories: afterwards, delete empty legacy archive categories and every stack category (mirror.stackCategories)
  that has had 0 channels for an hour (EMPTY_CAT_GRACE_MS, seen empty on two runs; state in empty-stack-cats.json); its id
  leaves config.json and the mirror makes the stack's category again on demand (owner 2026-11-07, card channel-purge-stuck).
Usage: purge-archive.py [--dry-run] [--json] [--drop-categories] [--ignore-learned] [--empty-dupes] [--idle-days N] [--drop-oldest N] [--relink-saved]
--idle-days N: idle days before a delete (default 7, the owner rule; the daily run passes 7 explicitly).
Every run deletes at most DROP_MAX (10) channels, empty duplicates first, then oldest activity; the hourly timer takes the rest (card
  discord-categories-merge-1230). A dry run shows the same cap.
--drop-oldest N (owner 2026-11-07, server at the 500-channel limit): delete only the N (1..10) unprotected candidates with the
  oldest last activity, in any category, without waiting for the learners; each gets a JSON + HTML copy first. The bot runs it
  with --hold id,id,... (channels it uses right now; always held).
--ignore-learned: owner override (2026-10-24): delete idle channels without waiting for the learners; protected holds (open card, ask menu, queued job, keep list) still apply; OMP logs stay on disk.
--empty-dupes (owner 2026-10-25, hourly timer): also delete a closed pane channel (agents.json entry archived, no live
  pane uses it) in a pane mirror category (mirror.categories.local/peer, mirror.overflow/overflowMac, mirror.stackCategories) that has NO OMP session log
  and NO message or thread (nothing to learn, nothing to copy). Without it such a channel is held forever: after the
  2026-10-24 reboots the P6 resume opened duplicate tabs, the mirror made 20 empty duplicate channels for them, and the
  full 🖥️ Rig category (50/50) then blocked every new pane channel. The delete step re-reads the messages and threads
  and holds the channel if any exist. The JSON record is written to deleted-archive/ like every other delete.
Saved-copy links (card ux-stable-threads-links, owner 2026-11-12): after the deletes, every card whose l/src/q links a
  deleted channel or one of its threads (a JSON copy in deleted-archive/ and no longer in the guild) points at its saved
  copy: an HTML page under reports/web/discord-archive/ (rendered when missing), written via `mc relink`. Each run also
  repairs earlier deletes. --relink-saved: only this step (one channel-list read, no delete); --dry-run writes nothing."""
import glob, json, os, re, shutil, subprocess, sys, time, urllib.parse, urllib.request, urllib.error
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)
from discord_net import NetRetry  # noqa: E402

HOME = os.path.expanduser("~")
args = sys.argv[1:]
DRY = "--dry-run" in args
AS_JSON = "--json" in args
DROP_CATS = "--drop-categories" in args
IGNORE_LEARNED = "--ignore-learned" in args
EMPTY_DUPES = "--empty-dupes" in args
# Owner 2026-11-05 (msg 1450000000499122176, cards channel-cleanup-week, channel-purge-stuck): every eligible channel idle
# >= IDLE_DAYS (no message, no log write) is deleted, in any category; the 40-channel gate of 2026-11-01 is superseded.
IDLE_DAYS = 7.0
if "--idle-days" in args:
    i = args.index("--idle-days")
    try: IDLE_DAYS = float(args[i + 1]); args = args[:i] + args[i + 2:]
    except (IndexError, ValueError): IDLE_DAYS = -1; args = args[:i] + args[i + 1:]
# Owner 2026-11-07 (card server-full-auto-drop): "if the server is full, run a sweep and drop the 10 oldest channels".
# --drop-oldest N (1..10) deletes the N eligible candidates with the oldest last activity, in any category, without
# waiting for the learners; protected holds (keep list, open card, ask menu, queued job, live pane) still apply and
# each channel gets a JSON + HTML copy first. The bot runs it when Discord refuses a create at the 500-channel limit.
DROP_OLDEST = None
DROP_MAX = 10
DROP_MIN_IDLE_MS = 3600_000
if "--drop-oldest" in args:
    i = args.index("--drop-oldest")
    try: DROP_OLDEST = int(args[i + 1]); args = args[:i] + args[i + 2:]
    except (IndexError, ValueError): DROP_OLDEST = -1; args = args[:i] + args[i + 1:]
# --hold id,id,... (review 2026-11-07): channel ids the bot uses right now (live panes, panes matched again in its
# current pass, before agents.json is saved); always held.
HOLD = set()
if "--hold" in args:
    i = args.index("--hold")
    v = args[i + 1] if i + 1 < len(args) else ""
    if re.fullmatch(r"\d+(,\d+)*", v): HOLD = set(v.split(",")); args = args[:i] + args[i + 2:]
    else: HOLD = None; args = args[:i] + args[i + 1:]
RELINK_ONLY = "--relink-saved" in args
UNKNOWN = [a for a in args if a not in ("--dry-run", "--json", "--drop-categories", "--ignore-learned", "--empty-dupes", "--relink-saved")]
if IDLE_DAYS is not None and IDLE_DAYS <= 0: UNKNOWN.append("--idle-days needs a positive number")
if DROP_OLDEST is not None and not 1 <= DROP_OLDEST <= DROP_MAX: UNKNOWN.append(f"--drop-oldest needs a number from 1 to {DROP_MAX}")
if HOLD is None: UNKNOWN.append("--hold needs comma-separated channel ids")
if UNKNOWN:
    sys.exit("unknown option(s): " + " ".join(UNKNOWN) + " (a typo must never run a real purge)")
BOT = f"{HOME}/.local/share/omp-discord-bot"
DSB_RUNS = f"{HOME}/.local/state/daily-skill-bot/runs"
SAVED_ROOT = f"{HOME}/.local/state/omp-discord/deleted-archive"
OUT = f"{SAVED_ROOT}/{time.strftime('%Y%m%dT%H%M%S')}"
HTML_DIR = f"{HOME}/Documents/reports/web/discord-archive"
ITEMS = f"{HOME}/Documents/reports/web/chief/items.json"
DEFAULT_AUTH_DROPS_CHANNEL_ID = "1450000001090519040"
DISCORD_EPOCH = 1420070400000
CAT_IDLE_DAYS = {}  # category id -> idle days of its stack (filled in main from config mirror.stackIdleDays)
PANE_CATS = set()  # pane mirror categories (filled in main from config); empty = no channel is an empty duplicate


def snowflake_ms(i):
    return (int(i) >> 22) + DISCORD_EPOCH if i else 0


EMPTY_CAT_GRACE_MS = 3600_000
EMPTY_CATS_STATE = f"{HOME}/.local/state/omp-discord/empty-stack-cats.json"
LEARNER_WINDOWS = []  # [(start, end)] epoch ms of completed daily daily-skill-bot runs; filled in main


def learner_windows():
    """[(start, end)] epoch ms of every completed daily daily-skill-bot run (runs/<YYYY-MM-DD>/ with report.md and
    aggregate-input.json). Its collector reads every session with activity in the window (metrics); only the cost cap
    keeps most of them from the model. Dry runs and DSB_RUN_TAG backfills (runs/<day>-<tag>) read only some sessions."""
    out = []
    for f in glob.glob(f"{DSB_RUNS}/*/aggregate-input.json"):
        d = os.path.dirname(f)
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", os.path.basename(d)) or not os.path.exists(os.path.join(d, "report.md")):
            continue
        try:
            a, b = (time.mktime(time.strptime(x.strip(), "%Y-%m-%d %H:%M")) * 1000 for x in json.load(open(f))["window"].split(" to "))
            out.append((a, b))
        except Exception:
            continue
    return sorted(out)


def covered(t_ms, windows):
    """True when a completed daily learner run's window contains t_ms (minute-rounded window strings: 1 min slack)."""
    return any(a - 60_000 <= t_ms < b + 60_000 for a, b in windows)


def empty_stack_cats(chans, stack_ids, seen, now_ms):
    """Owner 2026-11-07 (card channel-purge-stuck): stack categories with 0 channels go after EMPTY_CAT_GRACE_MS.
    chans: the guild channel list; stack_ids: ids in mirror.stackCategories; seen: {id: epoch ms first seen empty}
    (from the previous run). Returns (ids to delete, new seen map). A category is deleted only when it exists, has no
    child channel, was created over an hour ago and was already empty on a run at least an hour ago (so a category
    the mirror just made for a channel it is about to create, or one that was just emptied, stays)."""
    cats = {c["id"] for c in chans if c.get("type") == 4}
    used = {c.get("parent_id") for c in chans if c.get("type") != 4}
    empty = [i for i in stack_ids if i in cats and i not in used]
    new_seen = {i: seen.get(i, now_ms) for i in empty}
    drop = [i for i in empty if now_ms - snowflake_ms(i) >= EMPTY_CAT_GRACE_MS and now_ms - new_seen[i] >= EMPTY_CAT_GRACE_MS]
    return drop, new_seen


def plan_overflow_consolidation(chans, mcfg, limit=50, now_ms=None):
    """Plan packing channels from numbered overflow categories into earlier categories in the same group when
    capacity (< limit) permits. Covers mirror.stackCategories[stack][1:] -> earlier and mirror.overflow/overflowMac
    -> local/peer (and earlier overflow). Returns (moves, empty_overflow_ids) where moves is
    [(channel_id, channel_name, from_cat_id, to_cat_id)]. An already-empty overflow category is only included in
    empty_overflow_ids when it is at least EMPTY_CAT_GRACE_MS old (avoiding races with Mirror.addStackCategory)."""
    cats = {c["id"] for c in chans if c.get("type") == 4}
    by_parent = {}
    for c in chans:
        if c.get("type") != 4:
            by_parent.setdefault(c.get("parent_id"), []).append(c)
    groups = []
    sc = (mcfg or {}).get("stackCategories") or {}
    if isinstance(sc, dict):
        for ids in sc.values():
            if isinstance(ids, list):
                existing = [x for x in ids if isinstance(x, str) and x in cats]
                if len(existing) >= 2:
                    groups.append(existing)
    base_cats = (mcfg or {}).get("categories") or {}
    for base_key, ov_key in (("local", "overflow"), ("peer", "overflowMac")):
        primary = base_cats.get(base_key)
        ov_list = (mcfg or {}).get(ov_key) or []
        if isinstance(primary, str) and primary in cats and isinstance(ov_list, list):
            existing_ov = [x for x in ov_list if isinstance(x, str) and x in cats and x != primary]
            if existing_ov:
                groups.append([primary] + existing_ov)
    moves, empty_ov = [], []
    for group in groups:
        counts = {cid: len(by_parent.get(cid, [])) for cid in group}
        # Pack from the last overflow category toward earlier categories so tail overflows empty first.
        for idx in range(len(group) - 1, 0, -1):
            ov = group[idx]
            kids = list(by_parent.get(ov, []))
            moved_from_ov = 0
            for ch in kids:
                dst = next((c for c in group[:idx] if counts[c] < limit), None)
                if dst is None:
                    break
                moves.append((ch["id"], ch.get("name", ""), ov, dst))
                counts[dst] += 1
                counts[ov] -= 1
                moved_from_ov += 1
            if counts[ov] == 0:
                if moved_from_ov > 0 or now_ms is None or (now_ms - snowflake_ms(ov) >= EMPTY_CAT_GRACE_MS):
                    empty_ov.append(ov)
    return moves, empty_ov


def drop_stack_ids(cfg_file, ids):
    """Remove category ids from config.json mirror.stackCategories, mirror.overflow, and mirror.overflowMac
    (a stack with no id left is removed): backup copy, then an atomic rename (0600) of a temp file of our own
    (the bot's saveMirrorValue uses config.json.tmp). When the file changed while we worked (the bot saved), nothing
    is written; the bot then drops deleted ids itself on its next rig sync. Returns True when the file changed."""
    raw = open(cfg_file).read()
    cfg = json.loads(raw)
    mirror = cfg.get("mirror") or {}
    changed = False
    sc = mirror.get("stackCategories")
    if isinstance(sc, dict):
        out = {}
        for s, lst in sc.items():
            keep = [x for x in lst if x not in ids] if isinstance(lst, list) else lst
            if keep != []: out[s] = keep
        if out != sc:
            mirror["stackCategories"] = out
            changed = True
    for ov_key in ("overflow", "overflowMac"):
        ov_list = mirror.get(ov_key)
        if isinstance(ov_list, list):
            keep = [x for x in ov_list if x not in ids]
            if keep != ov_list:
                mirror[ov_key] = keep
                changed = True
    if not changed: return False
    cfg["mirror"] = mirror
    tmp = f"{cfg_file}.purge-archive-{os.getpid()}.tmp"
    write_private(f"{cfg_file}.before-stackcat-drop-{int(time.time() * 1000)}", raw)
    write_private(tmp, json.dumps(cfg, indent=2, ensure_ascii=False) + "\n")
    if open(cfg_file).read() != raw:
        os.unlink(tmp)
        raise RuntimeError("config.json changed while dropping stack category ids; left to the bot")
    os.replace(tmp, cfg_file)
    return True


def write_private(path, text):
    """Write text to a new 0600 file (never readable by others, not even for a moment)."""
    if os.path.exists(path): os.unlink(path)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as f: f.write(text)


def learner_markers():
    """Per-session markers: {session file path or id: newest window end (epoch ms) of a completed daily-skill-bot run
    that sent this session to the model (runs/<day>/batch-*.json; only the sampled sessions, max 40 per run)."""
    marks = {}
    for f in glob.glob(f"{DSB_RUNS}/*/aggregate-input.json"):
        d = os.path.dirname(f)
        if d.endswith("-dry") or not os.path.exists(os.path.join(d, "report.md")):
            continue
        try:
            w = json.load(open(f))["window"]
            end = time.mktime(time.strptime(w.split(" to ")[1].strip(), "%Y-%m-%d %H:%M")) * 1000
        except Exception:
            continue
        for bf in glob.glob(f"{d}/batch-[0-9][0-9].json"):
            if not os.path.exists(bf[:-5] + ".aar.json"):
                continue  # batch not finished by the model
            try: batch = json.load(open(bf))
            except Exception: continue
            for x in batch:
                for k in (os.path.expanduser(x.get("file", "")) if x.get("file") else None, x.get("id")):
                    if k: marks[k] = max(marks.get(k, 0), end)
    return marks


class MacUnreachable(Exception):
    """The Mac did not answer, so whether its OMP session log exists is unknown (the channel is held)."""


def session_logs(cid, entry):
    """[(path, host, mtime_ms)] of existing OMP logs for a channel."""
    out = []
    for p in glob.glob(f"{BOT}/sessions/{cid}/**/*.jsonl", recursive=True) + glob.glob(f"{BOT}/sessions/side-{cid}/**/*.jsonl", recursive=True):
        # The learners never read __*.jsonl (__advisor.jsonl repeats the main session; daily-skill-bot collect.py), so a
        # marker for it can never exist; requiring one held such channels forever (card channel-cleanup-week, 2026-11-05).
        if os.path.basename(p).startswith("__"): continue
        out.append((p, "rig", os.stat(p).st_mtime * 1000))
    sf = (entry or {}).get("sessionFile")
    if sf:
        if (entry or {}).get("machine") == "mac":
            r = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "omarchy-mac", "stat", "-c", "%Y", sf],
                               capture_output=True, text=True)
            if r.returncode == 0 and r.stdout.strip().isdigit():
                out.append((sf, "mac", int(r.stdout.strip()) * 1000))
            elif not (r.returncode == 1 and re.search(r"^stat: cannot stat(x)? .*: No such file or directory$", r.stderr.strip(), re.M)):
                # ssh itself failed (255: Mac asleep/offline) or stat broke: never read that as "no log on disk" (that
                # would allow a delete). Only stat's own "No such file" with exit 1 counts as absent (review 2026-11-07).
                raise MacUnreachable(sf)
        elif os.path.exists(sf):
            out.append((sf, "rig", os.stat(sf).st_mtime * 1000))
    return out


def sid(path):
    m = re.search(r"_([0-9a-f-]{36})\.jsonl$", path)
    return m.group(1) if m else None


def live_again(cid, path=None):
    """True when the mirror revived the channel's entry (archived=false) since the run started, or agents.json is
    unreadable. The mirror matches archived entries by pane, tab and name; deleting a revived channel would make the
    bot close that live pane's tab (closeDeleted)."""
    try: entries = json.load(open(path or f"{BOT}/agents.json"))
    except Exception: return True
    return any(e.get("channelId") == cid and not e.get("archived") for e in entries)


def open_items(rows):
    """{channel id: hold reason or None} from scripts/open-item-match.ts, the card match of the daily sweep. rows:
    [{id, name, paneId, tabId, threadIds, texts}]. A failed run or a missing answer holds the channel."""
    if not rows: return {}
    try:
        shim = f"{HOME}/.local/share/mise/shims/bun"  # the timers have no mise on PATH
        r = subprocess.run([shim if os.path.exists(shim) else shutil.which("bun") or "bun",
                            os.path.join(os.path.dirname(os.path.abspath(__file__)), "open-item-match.ts")],
                           input=json.dumps({"tracker": ITEMS, "channels": rows}), capture_output=True, text=True, timeout=60)
        if r.returncode != 0: raise RuntimeError((r.stderr or r.stdout).strip()[-200:])
        got = json.loads(r.stdout)
        return {x["id"]: ("kept: open item " + got[x["id"]]) if got[x["id"]] else None for x in rows}
    except Exception as e:
        print(f"open-item match failed: {e}", file=sys.stderr)
        return {x["id"]: "kept: open items could not be checked" for x in rows}


def match_row(c, entry, copy=None):
    """One open_items row. With a safety copy: its threads, and the newest 100 and oldest 10 messages (the sweep's
    range) of the channel and of each thread."""
    ends = lambda ms: [m["content"] + "\n" + m.get("embedText", "") for m in (ms if len(ms) <= 110 else ms[:10] + ms[-100:])]
    row = {"id": c["id"], "name": c["name"], **{k: entry[k] for k in ("paneId", "tabId") if (entry or {}).get(k)}}
    if copy:
        row["threadIds"] = [t["id"] for t in copy["threads"]]
        row["texts"] = ends(copy["messages"]) + [x for t in copy["threads"] for x in ends(t["messages"])]
    return row


EMPTY_REASON = "empty channel of a closed pane, no OMP session log (nothing to learn)"
DROP_REASON = "server full: one of the oldest idle closed-job channels (owner 2026-11-07); JSON + HTML copy kept"


def stack_idle_days(mcfg):
    """Owner 2026-11-15 (card vertex-discord-consolidate, msg 1450000000880803840): finished channels of one stack may
    go after fewer idle days, so the stack fits in one category. config mirror.stackIdleDays {stack: days} ->
    {category id: days} over mirror.stackCategories. Invalid values (not a number, <= 0) are ignored."""
    out = {}
    days = mcfg.get("stackIdleDays") if isinstance(mcfg, dict) else None
    cats = mcfg.get("stackCategories") if isinstance(mcfg, dict) else None
    if not isinstance(days, dict) or not isinstance(cats, dict): return out
    for stack, d in days.items():
        if isinstance(d, bool) or not isinstance(d, (int, float)) or d <= 0: continue
        try: d = float(d)
        except OverflowError: continue
        ids = cats.get(stack)
        for cid in ids if isinstance(ids, list) else []:
            if isinstance(cid, str) and cid: out[cid] = min(out.get(cid, d), d)  # a shared category: the shorter rule
    return out


def idle_days_for(cat):
    """Idle days for a channel in category `cat`: the shorter of IDLE_DAYS and its stack's own rule."""
    return min(IDLE_DAYS, CAT_IDLE_DAYS.get(cat or "", IDLE_DAYS))


def idle_reason(last_ms, now_ms, cat=None):
    """Hold reason when the channel was active within its idle days (idle_days_for), else None."""
    days = idle_days_for(cat)
    if now_ms - last_ms >= days * 86400000: return None
    return (f"active {(now_ms - last_ms) / 86400000:.1f} days ago (" + time.strftime("%m-%d %H:%M", time.localtime(last_ms / 1000))
            + f"); deleted after {days:g} idle days")


def decide(c, entry, marks, protected_reason, windows=None, now_ms=None):
    """Return (delete: bool, reason). Owner rule 2026-11-05: idle IDLE_DAYS, job done, no open work, learners done.
    Learners done = for EVERY log of the channel a per-session daily-skill-bot marker from a run whose window ended after
    the channel's last activity, or (card channel-purge-stuck, 2026-11-07) a completed daily run whose window holds the
    log's last write: its collector read the log and the cost cap left it unsampled; the log stays on disk for the
    learners. A log write in a learner gap (no completed run over it) holds the channel. windows: [(start, end)] ms."""
    now_ms = time.time() * 1000 if now_ms is None else now_ms
    windows = LEARNER_WINDOWS if windows is None else windows
    if protected_reason:
        return False, protected_reason
    if DROP_OLDEST:
        # Review 2026-11-07: never a channel with a message in the last hour (the owner may still read it).
        if now_ms - snowflake_ms(c.get("last_message_id") or c["id"]) < DROP_MIN_IDLE_MS:
            return False, "server-full sweep: active in the last hour"
        return True, DROP_REASON
    closed = not entry or bool(entry.get("archived"))  # no entry = a legacy 📦 Archive channel of a long-closed job
    msg_ms = snowflake_ms(c.get("last_message_id") or c["id"])
    try: logs = session_logs(c["id"], entry)
    except MacUnreachable: return False, "Mac unreachable: cannot check its OMP session log"
    if not logs:
        if EMPTY_DUPES and entry and entry.get("archived") and c.get("parent_id") in PANE_CATS and not c.get("last_message_id"):
            return True, EMPTY_REASON
        if not closed: return False, "no OMP session log on disk (pane is live)"
        why = idle_reason(msg_ms, now_ms, c.get("parent_id"))
        if why: return False, "no OMP session log on disk; " + why
        # Card channel-purge-stuck: nothing on disk for the learners to process, so only the idle rule and the holds apply.
        return True, f"idle {(now_ms - msg_ms) / 86400000:.1f} days, no OMP session log on disk (nothing for the learners)"
    last = max([msg_ms] + [m for _, _, m in logs])
    why = idle_reason(last, now_ms, c.get("parent_id"))
    if why: return False, why
    if IGNORE_LEARNED:
        return True, f"owner override: deleted before the learners ({len(logs)} log(s) kept on disk)"
    unsampled = [(p, m) for p, _, m in logs if max(marks.get(p, 0), marks.get(sid(p) or "", 0)) <= last]
    if not unsampled:
        return True, f"learned (daily-skill-bot marker for {len(logs)} log(s)); logs kept"
    if not closed:
        return False, "pane is live and daily-skill-bot did not sample " + os.path.basename(unsampled[0][0])[:40]
    gap = [m for _, m in unsampled if not covered(m, windows)]
    if gap:
        return False, ("no completed daily-skill-bot run covers its last log write (" + time.strftime("%m-%d %H:%M", time.localtime(max(gap) / 1000))
                       + "); the learner never read it")
    return True, (f"idle {(now_ms - last) / 86400000:.1f} days; daily-skill-bot read its log(s) in its daily run but its cost cap "
                  + f"left {len(unsampled)} of {len(logs)} unsampled for the model; logs kept on disk for the learners")


def drop_category(api, cat):
    """delete_gone_ok for a category; None when Discord refuses (HTTP 403: the bot may not delete this category).
    Card vertex-discord-consolidate (2026-11-15): one refused 📦 category stopped the run before the stack categories."""
    try: return delete_gone_ok(api, f"/channels/{cat}")
    except urllib.error.HTTPError as e:
        if e.code != 403: raise
        print(f"skip category {cat}: Discord refused the delete (403); it stays", file=sys.stderr); return None


def delete_gone_ok(api, path):
    """DELETE path; a 404 means it is already gone (for example a category deleted earlier). Returns True if deleted now."""
    try:
        api(path, "DELETE"); return True
    except urllib.error.HTTPError as e:
        if e.code == 404:
            print(f"skip {path}: already gone (404)"); return False
        raise

def fetch_messages(api, cid):
    """All messages of one channel or thread, oldest first. None when it is already gone (404)."""
    msgs, before = [], None
    while True:
        try: page = api(f"/channels/{cid}/messages?limit=100" + (f"&before={before}" if before else ""))
        except urllib.error.HTTPError as e:
            if e.code != 404: raise
            return None
        if not page: break
        msgs += [{"id": m["id"], "ts": m["timestamp"], "author": m["author"]["username"], "content": m["content"],
                  "attachments": [a.get("url") for a in m.get("attachments", [])],
                  # Only for the open-item match (bot posts carry card ids in embeds); absent when there is no embed.
                  **({"embedText": "\n".join(f"{x.get('title') or ''} {x.get('description') or ''}" for x in m["embeds"])} if m.get("embeds") else {})} for m in page]
        before = page[-1]["id"]
        if len(page) < 100: break
    return msgs[::-1]


def channel_threads(api, cid, active):
    """Every thread of a channel: active ones (from the guild list) plus archived public and private ones.
    Threads are deleted with their channel, so the safety copy needs them (pstack audit 2026-10-25).
    A listing error (for example 403 on private threads) raises: the caller then holds the channel."""
    found = {t["id"]: t for t in active if t.get("parent_id") == cid}
    for kind in ("public", "private"):
        before = None
        while True:
            try: page = api(f"/channels/{cid}/threads/archived/{kind}?limit=100" + (f"&before={before}" if before else ""))
            except urllib.error.HTTPError as e:
                if e.code == 404: return None  # the channel itself is gone
                raise
            ts = page.get("threads", [])
            for t in ts: found.setdefault(t["id"], t)
            if not page.get("has_more") or not ts: break
            before = ts[-1].get("thread_metadata", {}).get("archive_timestamp")
            if not before: break
    return list(found.values())


def safety_copy(api, cid, name, active):
    """The JSON copy written before a delete: the channel's messages plus each thread's messages.
    None when the channel is already gone (404)."""
    msgs = fetch_messages(api, cid)
    if msgs is None: return None
    threads = channel_threads(api, cid, active)
    if threads is None: return None
    out = []
    for t in threads:
        tm = fetch_messages(api, t["id"])
        out.append({"id": t["id"], "name": t.get("name", ""), "messages": tm or []})
    return {"channel": name, "id": cid, "messages": msgs, "threads": out}


def newest_ms(copy):
    """Newest activity in a safety copy (epoch ms): the newest message or thread snowflake of the channel and its threads."""
    ids = [m.get("id") for m in copy["messages"]] + [t["id"] for t in copy["threads"]] + [m.get("id") for t in copy["threads"] for m in t["messages"]]
    return max([snowflake_ms(i) for i in ids if i] + [0])


def html_copy(path, cid):
    """Render the JSON safety copy at path as ~/Documents/reports/web/discord-archive/<cid>.html (archive-to-html.py).
    Returns the page path, or None when rendering failed (the caller then holds the channel)."""
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ops", "archive-to-html.py")
    out = f"{HTML_DIR}/{cid}.html"
    try: r = subprocess.run([sys.executable, script, path], capture_output=True, text=True, timeout=120)
    except (OSError, subprocess.SubprocessError): return None
    return out if r.returncode == 0 and os.path.exists(out) and os.path.getsize(out) > 0 else None


def saved_url(dash, cid):
    """The link a card gets for a deleted channel: its HTML copy on the reports site (the origin of config dashboardUrl,
    else a /reports/ path that the dashboard maps to its host). Never the JSON copy: that is a private local file."""
    u = urllib.parse.urlsplit(dash or "")
    return (f"{u.scheme}://{u.netloc}" if u.scheme in ("http", "https") and u.netloc else "") + f"/reports/discord-archive/{cid}.html"


def deleted_copies(live):
    """(channel id -> newest JSON safety copy, thread id -> channel id) for deleted channels. Deleted = a copy in
    deleted-archive/<run>/<id>-<name>.json (run dirs sort by time) AND the id is not in `live` (the guild's channel ids
    now): the copy is written before the delete, and a channel can still be held after it. Threads go with their channel."""
    copies = {}
    for p in sorted(glob.glob(f"{SAVED_ROOT}/*/*.json")):
        m = re.match(r"(\d{15,21})-", os.path.basename(p))
        if m and m.group(1) not in live: copies[m.group(1)] = p
    threads = {}
    for c, p in copies.items():
        try: ts = json.load(open(p)).get("threads") or []
        except (OSError, ValueError, AttributeError): continue  # an unreadable copy: its channel id still counts
        threads.update({str(t["id"]): c for t in ts if isinstance(t, dict) and t.get("id")})
    return copies, threads


def relink_pass(items, dash, live, dry=False):
    """Card ux-stable-threads-links: point every card that links a deleted channel (or a thread of it, or an older
    saved-copy link of it) at its saved copy. The links found here are a superset; `mc relink` (MC_BIN overrides the
    repo's kit/bin/mc) decides what changes, in ONE call for all channels (one read, at most one write), so the rule
    lives in one place and settled cards change nothing. A channel whose HTML copy does not render is skipped and
    tried again on the next run. Returns mc's change lines and one "... failed: ..." line per problem."""
    if not live:  # a wrong guild or a permission error: every copy would look deleted, held channels too
        return ["saved-copy relink failed: the guild channel list is empty"]
    copies, threads = deleted_copies(live)
    owner = {**threads, **{c: c for c in copies}}
    ids = {}
    for it in items:
        found = [ch for f in ("l", "src", "q") if isinstance(it.get(f), str) for ch in re.findall(r"discord\.com/channels/(?:\d+|@me)/(\d+)", it[f])]
        found += re.findall(r"/reports/discord-archive/(\d+)\.html", str(it.get("l") or ""))
        for ch in found:
            if ch in owner: ids.setdefault(owner[ch], {owner[ch]}).add(ch)
    out, pairs = [], []
    for cid in sorted(ids):
        # A dry run renders nothing: it shows the link the page would get.
        if not (os.path.exists(f"{HTML_DIR}/{cid}.html") or dry or html_copy(copies[cid], cid)):
            out.append(f"relink {cid} failed: HTML copy did not render (the next run tries again)"); continue
        pairs += [",".join(sorted(ids[cid])), saved_url(dash, cid)]
    if not pairs: return out
    mc = os.environ.get("MC_BIN") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kit", "bin", "mc")
    try: r = subprocess.run([sys.executable, mc, "relink", *pairs] + (["--dry-run"] if dry else []), capture_output=True, text=True,
                            timeout=300, env={**os.environ, "MC_ITEMS": ITEMS, "MC_BY": "purge-archive"})
    except (OSError, subprocess.SubprocessError) as e: return out + [f"mc relink failed: {e}"]
    if r.returncode != 0: return out + [f"mc relink failed: {(r.stderr or r.stdout).strip()[-300:]}"]
    return out + [x for x in r.stdout.strip().splitlines() if x != "nothing to relink"]


def main():
    env = open(f"{HOME}/.config/omp-discord/bot.env").read()
    token = re.search(r'^(?:export\s+)?DISCORD_(?:BOT_)?TOKEN=["\']?([^"\'\n]+)', env, re.M).group(1)
    cfg = json.load(open(f"{HOME}/.config/omp-discord/config.json"))
    guild = cfg["guildId"]
    arch = [x for x in [cfg.get("mirror", {}).get("categories", {}).get("archive")] + cfg.get("mirror", {}).get("archives", []) if x]
    mcfg = cfg.get("mirror", {})
    PANE_CATS.update(x for x in [(mcfg.get("categories") or {}).get("local"), (mcfg.get("categories") or {}).get("peer")] + (mcfg.get("overflow") or []) + (mcfg.get("overflowMac") or []) if x)
    # Owner 2026-10-30 (card bot-upgrades-1030): rig pane channels also live in one category per stack.
    PANE_CATS.update(x for ids in (mcfg.get("stackCategories") or {}).values() if isinstance(ids, list) for x in ids if isinstance(x, str) and x)
    CAT_IDLE_DAYS.update(stack_idle_days(mcfg))
    # Standing channels: keepChannelIds plus every configured channel id (Chief, needs-you, alerts, voice, ...).
    # Names are not used: closed pane channels named like "...-mc-sweep" are ordinary side channels.
    keep = set(cfg.get("keepChannelIds", [])) | {DEFAULT_AUTH_DROPS_CHANNEL_ID}
    for k, v in cfg.items():
        if k.endswith("ChannelId") and isinstance(v, str): keep.add(v)
        if k.endswith("ChannelIds") and isinstance(v, list): keep.update(x for x in v if isinstance(x, str))

    net = NetRetry()

    def api(path, method="GET", body=None):
        for _ in range(6):
            req = urllib.request.Request("https://discord.com/api/v10" + path, method=method,
                                         data=json.dumps(body).encode() if body is not None else None,
                                         headers={"Authorization": "Bot " + token, "User-Agent": "DiscordBot (omp, 1)", "Content-Type": "application/json"})
            try:
                def send(): return urllib.request.urlopen(req, timeout=30).read()
                # Only reads wait for the network. A late DELETE or move would act on old safety checks (live pane, new
                # message not in the saved copy, channel moved into the category); the next hourly run checks again.
                b = net.call(send) if method == "GET" else send()
                return json.loads(b) if b else {}
            except urllib.error.HTTPError as e:
                if e.code == 429:
                    time.sleep(float(json.loads(e.read() or b"{}").get("retry_after", 2)) + 0.2)
                    continue
                raise
        raise RuntimeError("rate limited: " + path)

    try:
        items = json.load(open(ITEMS))
        items = items.get("items", []) if isinstance(items, dict) else items
        linked = {m for it in items if it.get("s") != "done" for f in ("q", "src", "l") if isinstance(it.get(f), str)
                  for m in re.findall(r"discord\.com/channels/\d+/(\d+)", it[f])}
    except Exception:
        print("tracker unreadable; deleting nothing"); return 0
    if RELINK_ONLY:
        # Card ux-stable-threads-links: the saved-copy links only (one channel list read, no delete).
        try: lines = relink_pass(items, cfg.get("dashboardUrl"), {c["id"] for c in api(f"/guilds/{guild}/channels")}, dry=DRY)
        except Exception as e: lines = [f"saved-copy relink failed: {e}"]
        if AS_JSON: print(json.dumps({"relinked": lines}, indent=1))
        else: print("\n".join(lines) or "every card that links a deleted channel names its saved copy")
        return 1 if any(" failed: " in x for x in lines) else 0
    try: asks = {s.get("channelId") for s in json.load(open(f"{BOT}/asks.json")).get("sets", [])}
    except Exception: asks = None
    try: queued = json.dumps(json.load(open(f"{BOT}/queue.json")).get("jobs", []))
    except Exception: queued = None
    if asks is None or queued is None:
        print("asks.json/queue.json unreadable; deleting nothing"); return 0
    try: entries = json.load(open(f"{BOT}/agents.json"))
    except Exception: print("agents.json unreadable; deleting nothing"); return 0
    by_ch = {}
    for e in entries:  # a live entry wins over an old archived one for the same channel
        if e.get("channelId") and (e["channelId"] not in by_ch or not e.get("archived")):
            by_ch[e["channelId"]] = e

    chans = api(f"/guilds/{guild}/channels")
    cands = [c for c in chans if c.get("type") != 4 and (c.get("parent_id") in arch or (by_ch.get(c["id"]) or {}).get("archived"))]
    marks = learner_markers()
    global LEARNER_WINDOWS
    LEARNER_WINDOWS = learner_windows()
    results = []
    for c in cands:
        e = by_ch.get(c["id"])
        # Server-full sweep (review 2026-11-07): a live pane's channel is held in every category, a legacy 📦 one too.
        prot = ("standing channel (config)" if c["id"] in keep else "linked by an open Chief card" if c["id"] in linked else "open ask menu" if c["id"] in asks
                else "queued bot job" if c["id"] in queued else "pane is live again" if e and not e.get("archived") and (DROP_OLDEST or c.get("parent_id") not in arch)
                else "in use by the bot (--hold)" if c["id"] in HOLD else "")
        ok, why = decide(c, e, marks, prot)
        results.append({"id": c["id"], "name": c["name"], "delete": ok, "reason": why, "category": c.get("parent_id") or "",
                        "idleDays": round((time.time() * 1000 - snowflake_ms(c.get("last_message_id") or c["id"])) / 86400000, 1)})

    by_id = {c["id"]: c for c in cands}
    # Owner 2026-12-26 (card idle-ask-skip-open-items): first pass on tracker data alone, one call for all channels.
    held = open_items([match_row(by_id[r["id"]], by_ch.get(r["id"])) for r in results if r["delete"]])
    for r in results:
        if held.get(r["id"]): r["delete"], r["reason"] = False, held[r["id"]]

    # Owner 2026-11-05 (msg 1450000000499122176): the 2026-11-01 40-channel gate is superseded; every eligible candidate
    # goes, at most DROP_MAX per run (decide() already applied the idle rule and the holds). Empty duplicates of closed
    # panes first (they need no wait and fill a category), then the oldest.
    eligible = sorted((r for r in results if r["delete"]), key=lambda r: (r["reason"] != EMPTY_REASON, int(by_id[r["id"]].get("last_message_id") or r["id"])))
    not_oldest = f"not among the {DROP_OLDEST} oldest (server-full sweep)"

    deleted, deleted_ids, pages = [], [], []
    if any(r["delete"] for r in results):
        if not DRY: os.makedirs(OUT, mode=0o700, exist_ok=True)
        passed = 0  # dry run: channels that would go (a dry run takes the same holds from the same copies)
        active = api(f"/guilds/{guild}/threads/active").get("threads", [])
        fails = 0  # server-full sweep: give up after 2 x N failed channels or one rate limit (review 2026-11-07)
        for r in eligible:
            cat = by_id[r["id"]].get("parent_id") or ""
            if max(len(deleted), passed) >= (DROP_OLDEST or DROP_MAX):
                r["delete"], r["reason"] = False, not_oldest if DROP_OLDEST else f"next run: this one already took {DROP_MAX} channels (never more per sweep)"; continue
            if DROP_OLDEST and fails >= 2 * DROP_OLDEST:
                r["delete"], r["reason"] = False, "server-full sweep stopped after repeated failures"; continue
            net_left = net.left
            try: copy = safety_copy(api, r["id"], r["name"], active)
            except urllib.error.HTTPError as e:
                fails += 1
                r["delete"], r["reason"] = False, f"safety copy failed (HTTP {e.code} reading messages or threads)"; continue
            except Exception as e:  # server-full sweep: one bad channel never stops the sweep (review 2026-11-07)
                if not DROP_OLDEST: raise
                fails += 2 * DROP_OLDEST if str(e).startswith("rate limited") else 1
                r["delete"], r["reason"] = False, f"safety copy failed ({e})"; continue
            if copy is None:
                print(f"skip #{r['name']}: already gone (404)"); r["delete"], r["reason"] = False, "already gone (404)"; continue
            if net.left < net_left:  # only a network fault lowers it
                r["delete"], r["reason"] = False, "network fault during the safety copy: a message posted in the wait could be missing; next run"; continue
            if r["reason"] == EMPTY_REASON and (copy["messages"] or copy["threads"]):
                r["delete"], r["reason"] = False, "no OMP session log on disk (channel has messages)"; continue
            # Review 2026-11-07: open work may point at a THREAD of the channel (card link, ask menu, queued job, keep list,
            # --hold); the thread goes with its channel, so it holds the channel too (every mode).
            tids = [t["id"] for t in copy["threads"]]
            if any(t in keep or t in linked or t in asks or t in HOLD or t in queued for t in tids):
                r["delete"], r["reason"] = False, "a thread of it has open work (card, ask menu, queued job, keep list or --hold)"; continue
            if not DROP_OLDEST and r["reason"] != EMPTY_REASON:
                why = idle_reason(newest_ms(copy), time.time() * 1000, cat)
                if why:  # a thread (or a message since the scan) is newer than the channel's last message (card channel-purge-stuck)
                    r["delete"], r["reason"] = False, "channel or thread " + why; continue
            if live_again(r["id"]):
                r["delete"], r["reason"] = False, "pane is live again (agents.json re-read at delete time)"; continue
            # Last check before the delete: the tracker as it is now, with the channel's messages and threads.
            why = open_items([match_row(by_id[r["id"]], by_ch.get(r["id"]), copy)])[r["id"]]
            if why: r["delete"], r["reason"] = False, why; continue
            if DRY: passed += 1; continue
            path = f"{OUT}/{r['id']}-{re.sub(r'[^a-z0-9-]+', '', r['name'].lower())[:60]}.json"
            with open(path, "w") as f:
                json.dump(copy, f)
            if os.path.getsize(path) < 10: r["delete"], r["reason"] = False, "safety copy failed"; continue
            page = None
            if DROP_OLDEST:
                # Owner 2026-11-07: a JSON + HTML copy of each dropped channel (served under reports/web/discord-archive).
                page = html_copy(path, r["id"])
                if not page: fails += 1; r["delete"], r["reason"] = False, "HTML copy failed"; continue
            try: gone = delete_gone_ok(api, f"/channels/{r['id']}")
            except Exception as e:
                if not DROP_OLDEST: raise
                fails += 2 * DROP_OLDEST if str(e).startswith("rate limited") else 1
                r["delete"], r["reason"] = False, f"delete failed ({e})"; continue
            if gone:
                deleted.append(r["name"]); deleted_ids.append(r["id"])
                if page: pages.append(page)
                # One stderr line per delete, so the bot can name what went even if this run dies before the JSON.
                if DROP_OLDEST: print(f"dropped {r['id']} {r['name']}", file=sys.stderr, flush=True)
            elif DROP_OLDEST:
                r["delete"], r["reason"] = False, "already gone (404)"
    dropped, would_drop = [], []
    if DROP_CATS and not DRY:
        all_ch = api(f"/guilds/{guild}/channels")
        exists = {c["id"] for c in all_ch}
        left = {c.get("parent_id") for c in all_ch if c.get("type") != 4}
        for cat in arch:
            if cat in exists and cat not in left and drop_category(api, cat):
                dropped.append(cat)
    if DROP_CATS:
        # Owner 2026-11-23 (card discord-category-consolidate): consolidate numbered overflow categories back into their
        # primary category when capacity (< 50) permits, then delete the emptied overflow categories immediately.
        all_ch = chans if DRY else api(f"/guilds/{guild}/channels")
        ov_moves, ov_empty = plan_overflow_consolidation(all_ch, mcfg, now_ms=time.time() * 1000)
        if DRY:
            would_drop.extend(c for c in ov_empty if c not in would_drop)
        elif ov_moves or ov_empty:
            for cid, _cname, _src, dst in ov_moves:
                try: api(f"/channels/{cid}", method="PATCH", body={"parent_id": dst})
                except Exception as e: print(f"consolidating channel {cid} -> {dst} failed: {e}")
            gone_ov = []
            if ov_empty:
                fresh_ch = api(f"/guilds/{guild}/channels")
                fresh_used = {c.get("parent_id") for c in fresh_ch if c.get("type") != 4}
                fresh_cats = {c["id"] for c in fresh_ch if c.get("type") == 4}
                for cat in ov_empty:
                    if cat not in fresh_cats or cat in fresh_used: continue
                    gone = drop_category(api, cat)
                    if gone is None: continue
                    if gone: dropped.append(cat)
                    gone_ov.append(cat)
            if gone_ov:
                try: drop_stack_ids(f"{HOME}/.config/omp-discord/config.json", set(gone_ov))
                except Exception as e: print(f"dropping overflow {gone_ov} from config.json failed: {e}")
        # Owner 2026-11-07 (card channel-purge-stuck): a stack category with 0 channels for an hour is deleted and leaves
        # mirror.stackCategories; the mirror makes it again when the stack has a channel (addStackCategory). The base pane
        # categories (local, peer, overflow) and legacy archives are never in this list.
        base = set(arch) | {x for x in [(mcfg.get("categories") or {}).get("local"), (mcfg.get("categories") or {}).get("peer")] if x} \
            | set(mcfg.get("overflow") or []) | set(mcfg.get("overflowMac") or [])
        stack_ids = [x for ids in (mcfg.get("stackCategories") or {}).values() if isinstance(ids, list)
                     for x in ids if isinstance(x, str) and x and x not in base]
        try: seen = json.load(open(EMPTY_CATS_STATE))
        except Exception: seen = {}
        now_ms = time.time() * 1000
        all_ch = chans if DRY else api(f"/guilds/{guild}/channels")
        drop, new_seen = empty_stack_cats(all_ch, stack_ids, seen if isinstance(seen, dict) else {}, now_ms)
        if DRY:
            would_drop.extend(c for c in drop if c not in would_drop)
        else:
            gone_cats = []
            for cat in drop:
                # Re-read right before the delete: the mirror may have moved a channel in since the list above.
                if cat not in empty_stack_cats(api(f"/guilds/{guild}/channels"), [cat], {cat: 0}, now_ms)[0]: continue
                gone = drop_category(api, cat)
                if gone is None: continue  # refused (403): the category exists, so its id stays in the config
                if gone: dropped.append(cat)
                gone_cats.append(cat)  # deleted now or already gone (404): either way its id leaves the config
            if gone_cats:
                try: drop_stack_ids(f"{HOME}/.config/omp-discord/config.json", set(gone_cats))
                except Exception as e: print(f"dropping {gone_cats} from config.json mirror.stackCategories failed: {e} (the mirror drops deleted ids itself)")
            try:
                os.makedirs(os.path.dirname(EMPTY_CATS_STATE), exist_ok=True)
                write_private(EMPTY_CATS_STATE + ".tmp", json.dumps({k: v for k, v in new_seen.items() if k not in gone_cats}))
                os.replace(EMPTY_CATS_STATE + ".tmp", EMPTY_CATS_STATE)
            except Exception as e: print(f"saving {EMPTY_CATS_STATE} failed: {e}")
    # Card ux-stable-threads-links: cards that link a deleted channel point at its saved copy (a dry run previews the
    # relinks of earlier deletes; the channels it would delete still exist).
    # Not in the bot's server-full sweep (it waits for this run); the next hourly or daily run relinks those channels.
    relinked = []
    if not DROP_OLDEST:
        try: relinked = relink_pass(items, cfg.get("dashboardUrl"), {c["id"] for c in chans} - set(deleted_ids), dry=DRY)
        except Exception as e: relinked = [f"saved-copy relink failed: {e}"]
    summary = {"candidates": len(results), "deleted": len(deleted) if not DRY else sum(r["delete"] for r in results),
               "held": [r for r in results if not r["delete"]], "dryRun": DRY, "droppedCategories": dropped, "wouldDropCategories": would_drop,
               "copies": OUT if deleted else None,
               "deletedIds": deleted_ids if not DRY else [r["id"] for r in results if r["delete"]],
               "deletedNames": deleted if not DRY else [r["name"] for r in results if r["delete"]], "pages": pages, "relinked": relinked}
    if AS_JSON:
        print(json.dumps({**summary, "results": results}, indent=1))
    else:
        for r in results: print(("DELETE " if r["delete"] else "hold   ") + f"#{r['name']} ({r['id']}): {r['reason']}")
        print(f"candidates={summary['candidates']} {'would delete' if DRY else 'deleted'}={summary['deleted']} held={len(summary['held'])}"
              + (f"; copies in {OUT}" if deleted else "") + (f"; dropped categories {dropped}" if dropped else "")
              + (f"; would drop empty stack categories {would_drop}" if would_drop else ""))
        for x in relinked: print("relink " + x)
    return 0


if __name__ == "__main__":
    sys.exit(main())
