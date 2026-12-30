"""Retry cap -> blocker card, never a park (card autogrind-never-park).

Owner rule 2026-12-26 (https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001711276032): "never
park anything in the backlog unless I say so. Just add it to the blocked list so that it eventually gets picked up."

hold():   a card that failed at its retry cap (mc-autogrind maxTries, mc-audit F7) becomes `blocked` on a cause card
          `retry-cause-<card>`: a planned job that finds the reason and fixes it. Cards with the same failed receipt text
          share one cause card.
resume(): when the cause card is done, the card goes back to `planned` with a fresh retry count (field triesFrom).
No endless loop: nothing starts while the cause is open, and after MAX_ROUNDS fixed causes, or when a cause card itself
reaches the cap, hold() returns "ask" and the caller posts one menu (try once more / drop; it offers no park).
A backlog card the owner parked (mc_gates.owner_park) is never touched.

Ledger: <mc-spawn state>/retry-cause.json {"cards": {card: {cause, rounds, open, atMs, key}}}; mc-autogrind and mc-audit
write it in parallel ticks, so every change runs under retry-cause.lock.
"""
import contextlib
import fcntl
import json
import os
import re
import subprocess
import sys
import time

import mc_gates

sys.path.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "kit", "bin"))
import mc_links  # noqa: E402  the same links that mc checks before it writes one

PREFIX = "retry-cause-"
MAX_ROUNDS = 2
AREA = "meta-dev"
HARNESS_REPO = "~/Github/tools/omp-discord-bot"
RIG_NEED = "rig files: mc-spawn state, receipts and job transcripts"
MIN_KEY = 25  # a shorter failure text ("failed", "job stopped") is no shared cause
CAP_STATES = ("planned", "backlog", "partial", "blocked")
MARK = re.compile(r"\[retry cap: waits for the fix in [\w.-]+\]\s*")
PARK_NOTE = re.compile(r"(?i)\bpark(?:ed)?\b(?! blocker removed)")
_NAMES_OWNER = re.compile(r"(?i)https?://(?:www\.)?discord(?:app)?\.com/\S+|\b(?:owner|jeff)\b")


def unclear_park(c):
    """True for a backlog card whose note tells of a park and names the owner or a message, but not that he ordered it.
    The one-time move leaves it, and at the retry cap it gets a menu. Below the cap autogrind can start it."""
    n = str(c.get("n") or "")
    return c.get("s") == "backlog" and "🤖" not in n and bool(PARK_NOTE.search(n) and _NAMES_OWNER.search(n))


def released(c):
    """True when the card has `autostart` (field or tag): a release that is later than any park (mc removes it at a park)."""
    tags = c.get("tags")
    return str(c.get("autostart") or "").strip().lower() in ("1", "true", "yes", "on") \
        or "autostart" in (tags if isinstance(tags, list) else re.split(r"[\s,\[\]'\"]+", str(tags or "")))


def _his(c):
    """True for a backlog card that the owner parked or that is his, and that nobody released."""
    return c.get("s") == "backlog" and not released(c) and bool(mc_gates.owner_park(c))


def _norm(text):
    s = re.sub(r"\bbx_[a-z0-9]+\b", "bx_#", str(text or "").lower())
    return re.sub(r"\s+", " ", re.sub(r"[0-9a-f]{7,}|\d+", "#", s)).strip()[:120]


def fail_cause(r):
    """The cause key of a failed receipt (summary, lower case, digits/ids dropped), or None when not failed."""
    if not isinstance(r, dict) or r.get("result") != "failed":
        return None
    return _norm(r.get("summary"))


def _refs(v):
    """A blockedBy value as a list (one string can be a comma list; a ref can be a title with spaces)."""
    return [x for x in (str(y).strip() for y in (v if isinstance(v, list) else str(v or "").split(","))) if x]


def _waits_on(ref, cid, by_id):
    """True when card `ref` waits (through any blockedBy or `blocks`) for card `cid`: then `cid` cannot wait for `ref`, mc
    refuses it."""
    items = [{**c, "blockedBy": _refs(c.get("blockedBy")), "blocks": _refs(c.get("blocks"))} for c in by_id.values()]
    res, _by = mc_links.resolver(items)
    return bool(mc_links.path(mc_links.edges(items, res), res(ref), cid))


class _Mc:
    def __init__(self, mc_bin):
        self.bin = mc_bin
        self.env = {**{k: v for k, v in os.environ.items() if k not in ("HERDR_PANE_ID", "MC_AUTO")}, "MC_BY": "mc-retry-cause"}

    def _call(self, args):
        try:
            r = subprocess.run([self.bin, *args], env=self.env, capture_output=True, text=True, timeout=30)
            return r.returncode == 0, r.stdout if r.returncode == 0 else (r.stderr or r.stdout).strip()[:200]
        except (OSError, subprocess.TimeoutExpired) as e:
            return False, f"{type(e).__name__}: {str(e)[:160]}"

    def run(self, *args):
        return self._call(args)

    def unchanged(self, c):
        """The card as it is now, or None when it moved, its note changed or the owner answered or parked it since `c` was
        read: a write from the old copy would lose that."""
        ok, out = self._call(("get", str(c.get("id"))))
        try:
            now = json.loads(out) if ok else None
        except ValueError:
            now = None
        return now if isinstance(now, dict) and not now.get("queued") and not _his(now) and (now.get("s"), now.get("n") or "") == (c.get("s"), c.get("n") or "") else None


def _unanswered():
    """mc set arguments: write nothing when the owner answered or parked the card (checked under the lock of mc)."""
    return "--unless-parked", "--not-reopened-after", str(int(time.time() * 1000))


def load(state_dir):
    try:
        with open(os.path.join(state_dir, "retry-cause.json"), encoding="utf-8") as f:
            led = json.load(f)
    except (OSError, ValueError):
        led = {}
    led = led if isinstance(led, dict) else {}
    return led if isinstance(led.get("cards"), dict) else {**led, "cards": {}}


@contextlib.contextmanager
def ledger(state_dir, dry=False):
    """The ledger under its lock; saved when the block ends (also after an error: a blocked card must stay known). A dry run
    only reads it."""
    if dry:
        yield load(state_dir)
        return
    os.makedirs(state_dir, exist_ok=True)
    path = os.path.join(state_dir, "retry-cause.json")
    with open(os.path.join(state_dir, "retry-cause.lock"), "a+") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        led = load(state_dir)
        before = json.dumps(led, sort_keys=True)
        try:
            yield led
        finally:
            if json.dumps(led, sort_keys=True) != before:
                with open(path + ".tmp", "w", encoding="utf-8") as f:
                    json.dump(led, f, ensure_ascii=False, indent=1)
                os.replace(path + ".tmp", path)


# The title, note and task of a cause card name no card id and quote no error text: the risk rules read words such as "arm",
# "live" or "exec-node" in them as an order, and would hold the cause card. Its own id names the card.
TITLE = "Find and fix why a card keeps failing (which card: see this card's id)"
NOTE = "Automatic starts reached the retry cap. The cards that wait for this fix are in ~/.local/state/mc-spawn/retry-cause.json."
TASK = f"""# Task: find why a card keeps failing and fix the cause

Flow: full
Host: rig ({RIG_NEED})
Repo: {HARNESS_REPO}
Tags: meta-dev, harness, retry-cause

## Goal
Automatic starts of one or more cards ended without a result until the retry cap. Those cards are blocked on this card and
start again by themselves when this card is done. Do not do their work here: remove the reason why they fail.

## Steps
1. Find the cards: the entries of ~/.local/state/mc-spawn/retry-cause.json whose `cause` is this card's id. The id of
   this card without `{PREFIX}` is the first one.
2. Read the evidence of each: `mc get <card>`, ~/Documents/reports/web/chief/receipts/<card>.json, its rows in
   ~/.local/state/mc-spawn/autogrind.jsonl and autogrind.log, and the transcripts of its last jobs.
3. Name the real cause: the harness, the host, the repo, a missing input, or the task text itself.
4. Fix it. A cause in another repo is fixed in a worktree of that repo. A wrong or unclear task file is rewritten.
5. When another open card already fixes this cause, or the fix needs the owner: `mc receipt <this card> blocked` with
   `--blocked-by <card>` or `--q <menu link>`. Do not close this card before the cause is gone.

## Acceptance check
- The receipt names the cause with evidence, and a test or a dry run shows that the same failure no longer happens.
"""


def _new_cause(cid, by_id, mc, mcdir, log):
    """File the cause card; returns its id, or "" when that failed."""
    base = PREFIX + re.sub(r"[^A-Za-z0-9_-]", "-", cid)[:56]
    for cause in [base, *(f"{base}-{n}" for n in range(2, 10))]:
        if cause in by_id:
            continue
        path = os.path.join(mcdir, "tasks", f"{cause}-task.md")
        try:
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "w", encoding="utf-8") as f:  # before the card: autogrind must never see it without its task
                f.write(TASK)
        except OSError as e:
            log(f"retry cap {cid}: cause task not written: {str(e)[:160]}")
            return ""
        ok, err = mc.run("add", cause, "planned", AREA, TITLE, "--risk", "code", "--tag", "harness,retry-cause",
                         "--host", "rig", "--rig-need", RIG_NEED, "--", NOTE)
        if ok:
            mc.run("field", cause, "priority", "p1")
            by_id[cause] = {"id": cause, "s": "planned"}
            return cause
        log(f"retry cap {cid}: cause card {cause} not filed: {err}")
        if "id exists" not in err:  # an archived card can have this id: then take the next number
            return ""
    return ""


def hold(c, by_id, receipt, *, mc_bin, state_dir, mcdir, log, detail="", now_ms=None, dry=False):
    """Block card `c` (at its retry cap) on its cause card. `detail` = why the last start failed, when no receipt tells it.
    Returns "blocked", "ask" (the caller posts the menu), "owner" (the owner parked or answered it: leave it) or
    "failed" (nothing changed; the next tick tries again)."""
    cid, state = str(c.get("id") or ""), c.get("s")
    if c.get("queued") or _his(c):
        return "owner"
    if state not in CAP_STATES:
        return "failed"
    if cid.startswith(PREFIX) or c.get("q") or c.get("action") or unclear_park(c):
        return "ask"
    key = fail_cause(receipt) or _norm(detail)
    key = key if len(key) >= MIN_KEY else ""
    mc = _Mc(mc_bin)
    with ledger(state_dir, dry) as led:
        old, is_open = led["cards"].get(cid) or {}, lambda x: (by_id.get(x) or {}).get("s") not in (None, "done")
        # Still open: an earlier write failed half way, or someone started the card by hand. Same cause card, same round. A
        # cause card that waits for this card itself cannot fix it: the next round.
        again = bool(old.get("open") and is_open(old.get("cause")) and not _waits_on(old["cause"], cid, by_id))
        rounds = int(old.get("rounds") or 0) - again
        if rounds >= MAX_ROUNDS:
            return "ask"
        if dry:
            return "blocked"
        now = mc.unchanged(c)
        if now is None:
            log(f"retry cap {cid}: the card changed since it was read; next run")
            return "failed"
        # The same failure of another card is being fixed already: wait for that cause card.
        cause = old["cause"] if again else next((e["cause"] for k, e in led["cards"].items() if key and k != cid
                                                 and e.get("key") == key and e.get("open") and is_open(e.get("cause"))
                                                 and not _waits_on(e["cause"], cid, by_id)), "")
        cause = cause or _new_cause(cid, by_id, mc, mcdir, log)
        if not cause:
            return "failed"
        led["cards"][cid] = {"cause": cause, "rounds": rounds + 1, "open": True, "key": key,
                             "atMs": now_ms or int(time.time() * 1000)}
        now = mc.unchanged(c)  # again: filing the cause card took time, and an owner answer goes first
        if now is None:
            log(f"retry cap {cid}: the card changed while its cause card was filed; next run")
            return "failed"
        refs = [r for r in _refs(now.get("blockedBy")) if (by_id.get(r) or {}).get("s") != "done" and r != cause]
        ok, err = mc.run("field", cid, "blockedBy", ",".join([*refs, cause]), "--from", state)
        if ok:
            # The whole note: a cut one can lose the words that name an owner gate, and resume() writes it back.
            note = f"[retry cap: waits for the fix in {cause}] {MARK.sub('', str(now.get('n') or ''))}".strip()
            ok, err = mc.run("set", cid, "blocked", note, "--from", state, *_unanswered())
            if not ok:  # moved or answered in between: take back only this link (an answer can also move the state)
                mc.run("field", cid, "blockedBy", ",".join(_refs(now.get("blockedBy"))) or "-", "--expect", ",".join([*refs, cause]))
        if not ok:
            log(f"retry cap {cid}: not blocked on {cause}: {err}")
            return "failed"
        log(f"retry cap {cid}: blocked on {cause} (round {rounds + 1} of {MAX_ROUNDS})")
        c.update(s="blocked", blockedBy=[*refs, cause], n=note)
        return "blocked"


def resume(cards, *, mc_bin, state_dir, log, pending=None, now_ms=None, dry=False):
    """Cards whose cause card is done go back to planned with a fresh retry count. `pending(refs, by_id)` names done cards
    whose PR is not merged yet: those still hold. Changes `cards` in place; returns the ids that start again."""
    if not cards or not os.path.exists(os.path.join(state_dir, "retry-cause.json")):  # no cards = the tracker was unreadable
        return []
    mc, now_ms, out = _Mc(mc_bin), now_ms or int(time.time() * 1000), []
    by_id = {c.get("id"): c for c in cards}
    with ledger(state_dir, dry) as led:
        for cid, e in list(led["cards"].items()):
            c = by_id.get(cid)
            if c is None or c.get("s") == "done":
                led["cards"].pop(cid)
                continue
            cause = e.get("cause")
            # A cause card that is gone (archived) counts as done. A parked one fixes nothing any more: the card tries again.
            if not e.get("open") or (by_id.get(cause) or {}).get("s", "done") not in ("done", "backlog") or (pending and pending([cause], by_id)):
                continue
            # An owner answer or an open question on the card goes first; a card he parked stays parked.
            if c.get("queued") or c.get("q") or c.get("s") not in CAP_STATES or _his(c):
                continue
            if dry:
                out.append(cid)
                continue
            now = mc.unchanged(c)
            if now is None:
                continue
            if cause not in _refs(now.get("blockedBy")) and not MARK.search(str(now.get("n") or "")):
                # Someone took it out of the wait, for example with a start by hand: only its retry count starts again.
                ok, err = mc.run("field", cid, "triesFrom", str(now_ms), "--from", c["s"])
                e["open"] = not ok
                if ok:
                    c["triesFrom"] = str(now_ms)  # the caller counts the tries from this list
                log(f"retry cap {cid}: {cause} is done -> fresh retry count" + ("" if ok else f" not written: {err}"))
                continue
            rest = [r for r in _refs(now.get("blockedBy")) if r != cause]
            note = MARK.sub("", str(now.get("n") or "")).strip() or "[retry cap: the cause is fixed]"  # no id: the risk rules read it
            state = "blocked" if any((by_id.get(r) or {}).get("s") not in (None, "done") for r in rest) else "planned"
            ok, err = mc.run("field", cid, "triesFrom", str(now_ms), "--from", c["s"])
            if ok:
                ok, err = mc.run("field", cid, "blockedBy", ",".join(rest) or "-", "--from", c["s"])
            if ok:
                ok, err = mc.run("set", cid, state, note, "--from", c["s"], *_unanswered())
            if not ok:
                log(f"retry cap {cid}: {cause} is done, but the card did not move: {err}")
                continue
            e["open"] = False
            c.update(s=state, n=note, triesFrom=str(now_ms), blockedBy=rest)
            out.append(cid)
            log(f"retry cap {cid}: {cause} is done -> {state}")
    return out
