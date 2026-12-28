"""Retry cap and parked backlog cards for mc-autogrind (card autogrind-never-park, owner 2026-12-26: "never park anything in
the backlog unless I say so"). Extracted like the other mc_autogrind_* modules: `deps` = mc-autogrind's live namespace."""
import contextlib
import os
import subprocess
import time

import mc_gates
import mc_retry_cause


def owner_holds(cards, *, deps):
    """hold.json plus the backlog cards the owner parked: autogrind starts none of them. `autostart` (field or tag) is a
    later release. `mc set <id> backlog` writes parkedBy and removes autostart when he parks a card."""
    released = mc_retry_cause.released
    blind = mc_gates.asks_unreadable()  # his park answer can be on a menu that cannot be read now
    return set(deps.holds()) | {c.get("id") for c in cards if c.get("s") == "backlog" and not released(c) and (
        mc_gates.owner_parked(c) or blind and (c.get("asked") or c.get("askedQ")))}


def forget_old_cap_asks(skipped, heal_led, *, deps):
    """Card autogrind-never-park: a retry-cap menu from before the cause cards (one choice was "Park it in backlog") no
    longer holds its card; block_retry_caps takes the card. A menu posted after the cause work keeps its hold."""
    known = mc_retry_cause.load(deps.STATE)["cards"]
    for cid, why in skipped:
        if deps.retry_cap(why) and deps.retry_cap((heal_led.get(cid) or {}).get("reason")) and deps._skipheal_latched(heal_led.get(cid)) \
                and cid not in known and not cid.startswith(mc_retry_cause.PREFIX):
            heal_led.pop(cid)


def block_retry_caps(due, by_id, receipts, recent, dry_run, *, deps):
    """Card autogrind-never-park (owner 2026-12-26): each due card at the retry cap waits, blocked, for the card that fixes
    its cause. Returns the rest of `due`: the cards that still need a menu."""
    rest = []
    for c, why, hit in due:
        if not deps.retry_cap(why):
            rest.append((c, why, hit))
            continue
        last = recent.get(c["id"]) or (0, "", "")
        try:
            r = mc_retry_cause.hold(c, by_id, receipts.get(c["id"]), mc_bin=deps.SP.MC, state_dir=deps.STATE, mcdir=deps.MCDIR, log=deps.log,
                                    detail=last[2] if last[1] == "failed" else "", dry=dry_run)
        except Exception as e:  # noqa: BLE001
            r = "failed"
            deps.log(f"retry cap {c['id']}: {type(e).__name__}: {str(e)[:200]}")
        if r == "ask":
            rest.append((c, why, hit))
        else:
            print(f"autogrind: {c['id']} at the retry cap: {r}" + (" (dry-run)" if dry_run else ""))
    return rest


PARK_NOTE = mc_retry_cause.PARK_NOTE

def parked_cards(cards, skips, *, deps):
    """[(card, kind, why)] for every backlog card: "owner" (he parked it, or it is his), "held" (another rule holds it, also
    an owner gate that counts only in backlog), "software" (parked without his word), "queue" (never parked: autogrind
    starts it after the planned cards). `skips` = {card: skip reason} of an autogrind run."""
    out = []
    for c in cards:
        if c.get("s") != "backlog":
            continue
        why, skip = mc_gates.owner_park(c), str(skips.get(c["id"]) or "")
        if why:
            out.append((c, "owner", why))
        elif skip and not deps.retry_cap(skip):
            out.append((c, "held", skip))
        elif mc_retry_cause.unclear_park(c):
            out.append((c, "held", "a park note that names the owner or a message: Chief checks who parked it"))
        elif skip:
            out.append((c, "software", skip))
        elif PARK_NOTE.search(str(c.get("n") or "")):
            out.append((c, "software", "park note without the owner's word"))
        else:
            out.append((c, "queue", "waits behind the planned cards"))
    return out

def unpark_stamp(*, deps):
    return os.path.join(deps.STATE, "unpark-once.done")

def unpark_once(cards, by_id, starts, skipped, receipts, *, deps):
    """The first real run after this rule moves the cards that software parked before it: to blocked on a cause card at the
    retry cap, else to planned. A park of the owner that only a menu tells is saved on the card (parkedBy), because the bot
    drops old menus. The stamp file makes it one time. Returns the ids it moved."""
    if os.path.exists(deps.unpark_stamp()) or mc_gates.asks_unreadable():
        return []
    moved, going = [], {c["id"] for c, _stack in starts}
    for c, kind, why in deps.parked_cards(cards, dict(skipped)):
        if not c.get("parkedBy") and mc_gates.owner_parked(c):  # mc writes parkedBy
            p = subprocess.run([deps.SP.MC, "set", c["id"], "backlog", "--from", "backlog"], capture_output=True, text=True, timeout=30)
            deps.log(f"unpark {c['id']}: the owner parked it; " + ("saved" if p.returncode == 0 else f"not saved: {(p.stderr or p.stdout).strip()[:120]}"))
        if kind == "software" and c["id"] not in going:
            if deps.retry_cap(why):
                state = mc_retry_cause.hold(c, by_id, receipts.get(c["id"]), mc_bin=deps.SP.MC, state_dir=deps.STATE, mcdir=deps.MCDIR, log=deps.log)
            else:
                p = subprocess.run([deps.SP.MC, "set", c["id"], "planned", "--from", "backlog", "--unless-parked"], capture_output=True, text=True, timeout=30)
                state = "planned" if p.returncode == 0 else f"not moved: {(p.stderr or p.stdout).strip()[:120]}"
                c["s"] = "planned" if p.returncode == 0 else "backlog"
            if c["s"] != "backlog":
                moved.append(c["id"])
            deps.log(f"unpark {c['id']}: {why} -> {state}")
    with open(deps.unpark_stamp(), "w", encoding="utf-8") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M\n"))
    return moved

def parked_cli(again, *, deps):
    """--parked: list every backlog card and who parked it. The hold reasons are those of the last run. `again` (--apply):
    the next run moves the cards that software parked once more; it knows the current holds."""
    st = deps.SP._json(deps.STATUS, {}) or {}
    if not st.get("skipped"):
        print(f"no hold reasons from the last run ({st.get('note') or 'no run yet'}): a held card can show as software")
    for c, kind, why in deps.parked_cards(deps.SP.card_list(), {x.get("card"): x.get("reason") for x in st.get("skipped") or []}):
        print(f"{c['id']} | {kind} | {why}")
    if again:
        with contextlib.suppress(FileNotFoundError):
            os.remove(deps.unpark_stamp())
        print("the next autogrind run moves the software cards")
    return 0


_PURE_EXPORTS = ('PARK_NOTE',)
_STATEFUL_EXPORTS = ('owner_holds', 'forget_old_cap_asks', 'block_retry_caps', 'parked_cards', 'unpark_stamp', 'unpark_once', 'parked_cli')
