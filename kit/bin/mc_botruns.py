"""Discord bot runs that work on a tracker card now (card autogrind-dup-of-bot-run).

An owner answer or message can start a bot run (omp-discord-bot src/main.ts) that works on a card without a Herdr pane
of its own. mc-spawn, mc-autogrind, mc-autoclear and mc-stallheal looked only at panes: on 2026-12-31 mc-autoclear took
the job off gr-chat-answer-gaps and mc-autogrind started a second job while the bot run still edited.

The bot saves its runs in queue.json (src/board/queuestate.ts). A record names the run (`runId`, the run's
OMP_GATE_RUN), the cards that its owner message answers (`cards`), the job pane whose channel it runs in (`pane`) and
the start (`since`) and all runs (`runIds`) of that owner turn. `retries` has the failed runs that start again by themselves at `until`.
One copy, shared by the four tools. Read-only; a missing or bad file means no runs."""
import json
import os

# Longest time one record counts. A run ends after 4 h (RUN_TIMEOUT_MS); the rest is the reply. A record that is older
# belongs to a bot that is down, and must not hold a card for ever.
MAX_RUN_MS = 5 * 3600 * 1000


def queue_file():
    """The bot's queue.json: MC_BOT_QUEUE (tests), else in the bot's state folder."""
    return os.environ.get("MC_BOT_QUEUE") or os.path.join(
        os.environ.get("OMP_BOT_STATE_DIR") or os.path.expanduser("~/.local/share/omp-discord-bot"), "queue.json")


RETRY_LATE_MS = 5 * 60 * 1000  # a retry that did not start this long after its time does not come


def _ms(v):
    """Epoch ms as an int (the card field `receipt` is a string), 0 for anything else."""
    try:
        return max(0, int(v)) if isinstance(v, (int, float, str)) and not isinstance(v, bool) else 0
    except (ValueError, OverflowError):
        return 0


def active(now_ms, path=None):
    """The bot runs that are active: [{id, ids, channel, pane, cards, started, since}]. A job that waits for its first start
    is no run. A run that a bot restart cut off (`restarts`) or that failed and starts again by itself (`retries`) is one
    while it waits, also when that new start is in the bot's queue (`retry`): its work on the card is half done."""
    try:
        with open(path or queue_file(), encoding="utf-8") as f:
            d = json.load(f)
        jobs, retries = d.get("jobs"), d.get("retries")
    except (OSError, ValueError, AttributeError, RecursionError):
        return []
    rows = [j for j in (jobs if isinstance(jobs, list) else ())
            if isinstance(j, dict) and (j.get("running") or j.get("restarts") or j.get("retry"))]
    rows += [j for j in (retries if isinstance(retries, list) else ())
             if isinstance(j, dict) and now_ms <= _ms(j.get("until")) + RETRY_LATE_MS]
    out = []
    for j in rows:
        started = _ms(j.get("startedAt")) or _ms(j.get("enqueuedAt"))
        if not started or now_ms - started > MAX_RUN_MS:
            continue
        cards, ids, run = j.get("cards"), j.get("runIds"), str(j.get("runId") or "")
        out.append({"id": run, "ids": {run, *map(str, ids if isinstance(ids, list) else ())}, "channel": str(j.get("channelId") or ""),
                    "pane": str(j.get("pane") or ""), "started": started, "since": min(_ms(j.get("since")) or started, started),
                    "cards": {str(c) for c in cards} if isinstance(cards, list) else set()})
    return out


def _tags(v):
    return {t.strip() for x in (v if isinstance(v, list) else [v]) for t in str(x or "").split(",") if t.strip()}


def _last_writer(card):
    """`by` of the card's last change that is not from mc-autoclear."""
    hist = card.get("hist")
    for h in reversed(hist if isinstance(hist, list) else ()):
        if isinstance(h, dict) and h.get("by") != "autoclear":
            return str(h.get("by") or "")
    return ""


def run_of(cid, card, runs, spawned=(), own=None, writer=False):
    """The active run (of active()) that works on card `cid`, else None. A run works on the card when its owner message
    answers the card, or it runs in the channel of the card's job pane (the card's `job`, or a start in `spawned`, the
    rows of mc-spawn's spawned.jsonl). `writer`: also when the card is running and that run changed it last.
    Not when mc-spawn started a job for the card after the start of that owner turn: the run gave the card away, and that
    job is its job. Not when the card has a receipt (its `receipt` field) that is newer than the run. `own` = the caller's own run id: a run may start a job for the card it works on, and a
    retry of its message does not hold that start."""
    card = card if isinstance(card, dict) else {}
    rows = [r for r in spawned if isinstance(r, dict) and r.get("card") == cid]
    panes = _tags(card.get("job")) | {str(r.get("pane") or "") for r in rows}
    for run in runs:
        if own and own in run["ids"]:
            continue
        if not (cid in run["cards"] or (run["pane"] and run["pane"] in panes)
                or (writer and run["id"] and card.get("s") == "running" and _last_writer(card) == "run:" + run["id"])):
            continue
        if _ms(card.get("receipt")) >= run["started"] or any(_ms(r.get("tsMs")) >= run["since"] and not r.get("startFailed") for r in rows):
            continue
        return run
    return None


def starts(path):
    """Rows of mc-spawn's spawned.jsonl, kept while the file is the same: mc-autogrind and mc-unblock ask per card and
    rule, and the file has thousands of rows. Callers must not change them."""
    try:
        st = os.stat(path)
        key = (st.st_mtime_ns, st.st_size)
        if _STARTS.get(path, (None,))[0] != key:
            rows = []
            with open(path, encoding="utf-8", errors="replace") as f:
                for line in f:
                    try:
                        rows.append(json.loads(line))
                    except (ValueError, RecursionError):
                        continue
            _STARTS[path] = (key, rows)
        return _STARTS[path][1]
    except OSError:
        return []


_STARTS = {}


def watcher(now_ms, spawned_file):
    """The test (card) -> True while a run works on the card, for mc-autoclear and mc-stallheal: they judge a card by its
    job pane, and that pane can be the ended one whose session the run continues."""
    runs = active(now_ms)
    rows = starts(spawned_file) if runs else []
    return lambda card: run_of(card.get("id"), card, runs, rows, writer=True) is not None


LABEL = "Discord bot run"


def label(run):
    """How messages name the run."""
    return f"{LABEL} {run['id'] or '?'}" + (f" in <#{run['channel']}>" if run["channel"] else "")
