"""Says when no job can start on omarchy-mac for hours (card mac-tmp-inode-block).

From 2026-12-30 13:16 on, each job skipped the Mac because its /tmp had room for 199,662 more files and a start needs
200,000. The reason was only in a log, and a day passed before the owner asked about it.

mc-autogrind calls `step` in each run (every 2 minutes), also while it starts nothing. mc_mac.check_mac_reachable keeps
the last answer of the Mac. After a "no" (no answer, no room, no broker) the watch asks again by itself until a "yes".
DOWN_ALERT_MS without a "yes" and without a started job: one line in #omp-alerts with the reason, and one line when jobs
can start again. The kill switch and the pause of the Mac models are decisions, so the watch does not ask then.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Callable

import mc_mac

STATE_NAME = "mac-lane.json"  # next to mc_mac.MAC_HEALTH_STATE: {"sinceMs", "lookMs", "why", "alertedMs"}
DOWN_ALERT_MS = 4 * 3600_000  # the time limit of a job: a Mac that is only full of live jobs takes a new one before that
LOOK_GAP_MS = 15 * 60_000  # no look for so long (kill switch, pause, rig off): nobody knows what was between


def last_start_ms(ledger: str | None = None) -> int:
    """When the last job started on the Mac. It had a "yes", which the watch can miss between two runs."""
    last = 0
    try:
        with open(ledger or mc_mac.MAC_LEDGER, encoding="utf-8", errors="replace") as f:
            for ln in f:
                if '"started"' not in ln:
                    continue
                try:
                    r = json.loads(ln)
                    if r.get("event") == "started":
                        last = max(last, int(r["tsMs"]))
                except (ValueError, TypeError, KeyError, AttributeError, OverflowError):  # a damaged row
                    continue
    except OSError:
        pass
    return last


def _clock(ms: int) -> str:
    return time.strftime("%m-%d %H:%M", time.localtime(ms / 1000))


def step(post: Callable[[str], bool], log: Callable[[str], None], now_ms: int | None = None, conf: dict | None = None) -> None:
    """One look at the Mac lane. `post`: sends one line to #omp-alerts, True when it arrived; else the next run sends it."""
    if not mc_mac.mac_overflow_enabled()[0] or mc_mac.mac_overflow_cap(conf) <= 0:
        return
    now = int(time.time() * 1000) if now_ms is None else now_ms
    path = os.path.join(os.path.dirname(mc_mac.MAC_HEALTH_STATE), STATE_NAME)
    old = mc_mac._read_health_cache(path)
    since, look = (old.get(k) if isinstance(old.get(k), int) else None for k in ("sinceMs", "lookMs"))
    if not old.get("alertedMs") and (look is None or now - look > LOOK_GAP_MS):
        since = None
    seen = mc_mac._read_health_cache(mc_mac.MAC_HEALTH_STATE)
    if since is None and seen.get("ok") is not False:  # the last answer is a "yes", or nobody asked yet
        return
    ok, why = mc_mac.check_mac_reachable(now_ms=now)
    fresh = mc_mac._read_health_cache(mc_mac.MAC_HEALTH_STATE)
    why = fresh.get("why") or why  # without the note about a sweep

    def save(state: dict) -> bool:
        """False: not saved. Then nothing is posted, because each run would post it again."""
        mc_mac._write_health_cache(path, state)
        return mc_mac._read_health_cache(path) == state

    def tell(text: str, state: dict) -> None:
        if not save(state):
            log(f"mac lane: {path} cannot be written, not posted: {text}")
        elif not post(text):
            save({**old, "lookMs": now})
            log(f"mac lane: not posted, the next run tries again: {text}")

    host = mc_mac.mac_host()
    if since is not None and (ok or last_start_ms() > since):
        if old.get("alertedMs"):
            tell(f"✅ Jobs can start on {host} again. They could not since {_clock(since)}: {old.get('why')}.", {})
        else:
            save({})
        return  # a "no" that is newer than the started job begins a new count in the next run
    if ok:
        return
    if since is None:
        at = seen.get("checkedMs")
        since = at if isinstance(at, int) and now - LOOK_GAP_MS <= at <= now else now
    new = {"sinceMs": since, "lookMs": now, "why": why}
    if now - since >= DOWN_ALERT_MS and not old.get("alertedMs"):
        sweep = f" What stays in /tmp there and why: `journalctl --user -u {mc_mac.SWEEP_UNIT}` on the rig." if fresh.get("space") else ""
        tell(f"⛔ No job could start on {host} since {_clock(since)} ({(now - since) // 3600_000} h): {why}. Jobs go to Boat "
             f"or the rig.{sweep}",
             {**new, "alertedMs": now})
    elif not old.get("alertedMs"):
        save(new)
