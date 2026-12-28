"""Retarget blockedBy from done blockers to active orphan-pr-* cards until unmerged PRs/MRs land.

Card autoclear-retarget-blockedby-to-orphan-pr (incident 2026-12-05: autogrind-route-ci-config-to-rig
went done after its Boat receipt while MR !257 stayed open under orphan-pr-omp-discord-bot-257;
safo-review-sha-ci-config-example-org-title-factory saw its blocker as done and launched prematurely
in Boat before MR !257 merged).

Shared by kit/bin/mc-autoclear, kit/bin/mc-orphanheal, kit/bin/mc-prwatch, kit/bin/mc-jobwatch,
scripts/mc-boat-worker, scripts/mc-autogrind, and scripts/mc-unblock. Deterministic, no network calls.
"""
from datetime import datetime
import math
import os
import re
import subprocess
import time
import mc_gates
import mc_links
import mc_orphans as O

ORPHAN_SOURCE_TITLE_RE = re.compile(r":\s*left open after card ([A-Za-z0-9][A-Za-z0-9_.-]*) ended\b")
BLOCKED_BY_RE = re.compile(r"\s*\[blocked by [^\]]*\]")
BLOCKER_DONE = "blocker done; needs check"
BLOCKER_DONE_RE = re.compile(r"\s*\[blocker done; needs check\]")
DEFAULT_BOAT_MR_HOLD_S = 900  # 15 min: > 10-min mc-orphanheal interval, bounded so a crashed worker never deadlocks
MC_BOAT_BRANCH_RE = re.compile(r"\b(?:fm|mc)-boat/([A-Za-z0-9][A-Za-z0-9_.-]*)/")

def parse_blocked_by(raw, resolver=None, by_id=None):
    """Normalize a card's blockedBy field (list, comma-list, or single id/title) to a list of strings."""
    if not raw:
        return []
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    s = str(raw).strip()
    if not s:
        return []
    if "," in s:
        return [x.strip() for x in s.split(",") if x.strip()]
    if resolver and by_id and resolver(s) in by_id:
        return [s]
    if any(ch.isspace() for ch in s):
        toks = [x for x in s.split() if x]
        if by_id and all((resolver(t) if resolver else t) in by_id for t in toks):
            return toks
    return [s]


def active_orphan_map(items, receipt_fn=None, extra_links=None, candidates=None, include_sources=None):
    """Map {blocker_id: [active_orphan_pr_id, ...]} for done (or `include_sources`) cards whose PR/MR is owned by an active orphan-pr-* card.

    Matching signals (all local, no network calls):
      1. `extra_links`: explicit (source_id, orphan_cid) pairs (e.g. newly created by mc-orphanheal in this run).
      2. PR/MR URL match between the done card's `l` and an active orphan-pr-* card's `l` (or canonical card_id when the
         orphan card has no PR URL in `l`).
      3. Active orphan-pr-* card title `: left open after card <source_id> ended`.
      4. Done receipt (`receipt_fn(bid)`) `followup` orphan-pr-* ids and `promised_prs` matching active orphan-pr-* cards.
         `receipt_fn` is only invoked for done cards referenced in non-done cards' blockedBy (or `candidates`), keeping
         1-minute mc-autoclear runs O(referenced blockers) instead of reading every historical done receipt.
    """
    res, by_id = mc_links.resolver(items)
    active_ids = set()
    by_pr_key = {}
    by_cid_no_url = {}
    by_source_title = {}

    for it in items:
        oid = str(it.get("id") or "").strip()
        if not oid.startswith("orphan-pr-") or it.get("s") == "done":
            continue
        active_ids.add(oid)
        pr_matches = list(O.PR_URL.finditer(str(it.get("l") or "")))
        if pr_matches:
            for m in pr_matches:
                key = (O._repo_key(m.group(1), m.group(2)).lower(), m.group(4))
                lst = by_pr_key.setdefault(key, [])
                if oid not in lst:
                    lst.append(oid)
        else:
            by_cid_no_url[oid] = oid
        tm = ORPHAN_SOURCE_TITLE_RE.search(str(it.get("t") or ""))
        if tm:
            src_id = tm.group(1)
            lst = by_source_title.setdefault(src_id, [])
            if oid not in lst:
                lst.append(oid)

    extra_by_src = {}
    for pair in extra_links or ():
        if not isinstance(pair, (list, tuple)) or len(pair) != 2:
            continue
        src_id, oid = str(pair[0] or "").strip(), str(pair[1] or "").strip()
        if not src_id or not oid or not oid.startswith("orphan-pr-"):
            continue
        if (by_id.get(oid) or {}).get("s") == "done":
            continue
        active_ids.add(oid)
        lst = extra_by_src.setdefault(src_id, [])
        if oid not in lst:
            lst.append(oid)

    if not active_ids:
        return {}

    ref_set = set()
    if receipt_fn is not None and candidates != "all":
        for it in items:
            if it.get("s") == "done" or not it.get("blockedBy"):
                continue
            for raw_b in parse_blocked_by(it.get("blockedBy"), res, by_id):
                ref_set.add(res(raw_b))
        if candidates is not None:
            for raw_b in candidates:
                s = str(raw_b or "").strip()
                if s:
                    ref_set.add(res(s))

    def _match_pr(rk, num):
        hits = list(by_pr_key.get((rk.lower(), str(num)), ()))
        if not hits:
            cid = O.card_id(rk, str(num))
            if cid in by_cid_no_url:
                hits.append(cid)
        return hits

    inc_set = {str(x).strip() for x in (include_sources or ()) if str(x).strip()}
    out = {}
    for it in items:
        bid = str(it.get("id") or "").strip()
        if not bid or (it.get("s") != "done" and bid not in inc_set):
            continue
        found = []

        def _add(oid):
            if oid and oid != bid and oid in active_ids and oid not in found:
                found.append(oid)

        for oid in extra_by_src.get(bid, ()):
            _add(oid)
        for m in O.PR_URL.finditer(str(it.get("l") or "")):
            rk = O._repo_key(m.group(1), m.group(2))
            for oid in _match_pr(rk, m.group(4)):
                _add(oid)
        for oid in by_source_title.get(bid, ()):
            _add(oid)
        if receipt_fn is not None and (candidates == "all" or bid in ref_set):
            try:
                rc = receipt_fn(bid)
            except Exception:
                rc = None
            if isinstance(rc, dict) and rc.get("result") == "done":
                fu = rc.get("followup")
                fu_list = fu if isinstance(fu, list) else ([fu] if fu else [])
                for f in fu_list:
                    fid = str(f or "").strip()
                    if fid.startswith("orphan-pr-"):
                        _add(fid)
                for rk, num in O.promised_prs(rc.get("summary"), rc.get("evidence")):
                    for oid in _match_pr(rk, num):
                        _add(oid)
        if found:
            out[bid] = found
    return out


def retarget_list(items, card_id, bb, orphan_map):
    """Retarget a card's blockedBy list using `orphan_map`.

    Returns (new_bb, replacements, need_force):
      - new_bb: deduplicated list of blocker refs in order
      - replacements: list of (done_blocker_id, orphan_pr_id) pairs applied (empty if unchanged)
      - need_force: True only when `new_bb` retains pre-existing non-card refs so `mc field --force` is required;
                    never permits self-links or cycles (fails closed to original list on any hard link error).
    """
    if not bb or not orphan_map:
        return list(bb), [], False
    res, by_id = mc_links.resolver(items)
    new_bb = []
    replacements = []
    for raw_b in bb:
        resolved = res(raw_b)
        targets = orphan_map.get(resolved)
        if not targets:
            if raw_b not in new_bb:
                new_bb.append(raw_b)
            continue
        valid = []
        for oid in targets:
            if oid == card_id or oid not in by_id:
                continue
            hard, _missing = mc_links.check(items, card_id, "blockedBy", [oid])
            if not hard:
                valid.append(oid)
        if valid:
            for oid in valid:
                if oid not in new_bb:
                    new_bb.append(oid)
                if (resolved, oid) not in replacements:
                    replacements.append((resolved, oid))
        else:
            if raw_b not in new_bb:
                new_bb.append(raw_b)
    if not replacements:
        return list(bb), [], False
    hard, missing = mc_links.check(items, card_id, "blockedBy", new_bb)
    if hard:
        return list(bb), [], False
    return new_bb, replacements, bool(missing)


def retarget_note(note, new_bb):
    """Update a partial card's `[blocked by ...]` or `[blocker done; needs check]` marker to `new_bb` (<= 600 chars).

    Notes that carry neither marker are returned unchanged.
    """
    note = str(note or "")
    if not new_bb:
        return note
    if not (BLOCKED_BY_RE.search(note) or BLOCKER_DONE_RE.search(note)):
        return note
    cleaned = BLOCKER_DONE_RE.sub("", BLOCKED_BY_RE.sub("", note)).strip()
    inner = ", ".join(new_bb)
    if len(inner) > 180:
        inner = inner[:177] + "..."
    tag = f"[blocked by {inner}]"
    max_prefix = 600 - len(tag) - 1
    if cleaned:
        return f"{cleaned[:max_prefix].rstrip()} {tag}"
    return tag


def default_boat_mr_hold_s():
    """Hold window (seconds) for Boat-run done blockers awaiting MR open / orphan-pr-* creation.

    Override with MC_BOAT_MR_HOLD_S (0 disables the hold). Defaults to 900 s (15 min).
    """
    raw = str(os.environ.get("MC_BOAT_MR_HOLD_S") or "").strip()
    if not raw:
        return DEFAULT_BOAT_MR_HOLD_S
    try:
        val = float(raw)
        if not math.isfinite(val):
            return DEFAULT_BOAT_MR_HOLD_S
        return max(0.0, val)
    except ValueError:
        return DEFAULT_BOAT_MR_HOLD_S


def _parse_ms(val):
    """Parse epoch ms, epoch seconds (>= 1e9), or ISO timestamp into epoch ms; 0 when invalid/sentinel."""
    if val is None or val == "" or isinstance(val, bool):
        return 0
    if isinstance(val, int):
        if val >= 1_000_000_000_000:
            return val
        if val >= 1_000_000_000:
            return val * 1000
        return 0
    if isinstance(val, float):
        if not math.isfinite(val):
            return 0
        if val >= 1_000_000_000_000:
            return int(val)
        if val >= 1_000_000_000:
            return int(val * 1000)
        return 0
    s = str(val).strip()
    if not s:
        return 0
    if s.isdigit():
        v = int(s)
        if v >= 1_000_000_000_000:
            return v
        if v >= 1_000_000_000:
            return v * 1000
        return 0
    try:
        return int(datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
    except (ValueError, OverflowError, OSError):
        return 0


def _as_list(raw):
    if not raw:
        return []
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    return [x.strip() for x in re.split(r"[,\n]", str(raw)) if x.strip()]


def _has_boat_branch_ref(bid, it, rec=None):
    """True when `it.n` or the done receipt explicitly cites `mc-boat/<bid>/`."""
    parts = [str(it.get("n") or "")]
    if isinstance(rec, dict) and rec.get("result") == "done":
        parts.append(str(rec.get("summary") or ""))
        ev = rec.get("evidence")
        if isinstance(ev, list):
            parts.extend(str(x or "") for x in ev)
        elif ev:
            parts.append(str(ev))
    blob = "\n".join(parts)
    return any(m.group(1) == bid for m in MC_BOAT_BRANCH_RE.finditer(blob))


def _is_boat_done_card(it, rec=None, pending_ms=0):
    """True when a done card's completed run came from Boat (explicit marker, receipt host, branch, or beatNote).

    A done receipt explicitly tagged `host: "rig"` returns False when it is at least as new as any stale
    `boatMrPending` left behind by an earlier crashed Boat worker, so a rig fallback that merged locally is never held.
    """
    if isinstance(rec, dict) and rec.get("result") == "done":
        rhost = str(rec.get("host") or "").strip().lower()
        if rhost == "boat":
            return True
        if rhost == "rig":
            rec_ms = max(_parse_ms(rec.get("tsMs")), _parse_ms(rec.get("ts")))
            if pending_ms <= 0 or (rec_ms > 0 and pending_ms <= rec_ms):
                return False
    if pending_ms > 0:
        return True
    bid = str(it.get("id") or "").strip()
    if bid and _has_boat_branch_ref(bid, it, rec):
        return True
    return str(it.get("beatNote") or "").strip().startswith("Boat ")


def _orphan_done_ms(it):
    return max(_parse_ms(it.get("doneAt")), _parse_ms(it.get("receipt")), _parse_ms(it.get("cts")))


def _orphan_index(items):
    """Return active and done orphan-pr-* indices with done completion timestamps."""
    active_pr_keys = set()
    active_cids = set()
    done_pr_ts = {}
    done_cid_ts = {}
    done_source_ts = {}
    for it in items:
        oid = str(it.get("id") or "").strip()
        if not oid.startswith("orphan-pr-"):
            continue
        is_done = it.get("s") == "done"
        if not is_done:
            active_cids.add(oid)
            for m in O.PR_URL.finditer(str(it.get("l") or "")):
                active_pr_keys.add((O._repo_key(m.group(1), m.group(2)).lower(), m.group(4)))
        else:
            dts = _orphan_done_ms(it)
            if oid not in done_cid_ts or dts > done_cid_ts[oid]:
                done_cid_ts[oid] = dts
            for m in O.PR_URL.finditer(str(it.get("l") or "")):
                key = (O._repo_key(m.group(1), m.group(2)).lower(), m.group(4))
                if key not in done_pr_ts or dts > done_pr_ts[key]:
                    done_pr_ts[key] = dts
            tm = ORPHAN_SOURCE_TITLE_RE.search(str(it.get("t") or ""))
            if tm:
                src_id = tm.group(1)
                if src_id not in done_source_ts or dts > done_source_ts[src_id]:
                    done_source_ts[src_id] = dts
    return active_pr_keys, active_cids, done_pr_ts, done_cid_ts, done_source_ts
def _live_job_keys(running_jobs):
    keys = set()
    for j in running_jobs or ():
        if not isinstance(j, dict) or j.get("status") != "working":
            continue
        for k in ("id", "tab", "tabLabel", "code"):
            v = str(j.get(k) or "").strip().lower()
            if v:
                keys.add(v)
    return keys


def _has_live_job(it, live_keys):
    if not live_keys:
        return False
    return any(t.lower() in live_keys for t in _as_list(it.get("job")))


def boat_mr_pending_blockers(
    items,
    receipt_fn=None,
    now_ms=None,
    hold_s=None,
    candidates=None,
    orphan_map=None,
    running_jobs=None,
):
    """Map {done_blocker_id: reason} for Boat-run done blockers still awaiting MR open and/or orphan-pr-* creation.

    Card autoclear-boat-mr-retarget-race (incident 2026-12-06: autogrind-route-legacy-sync-to-rig went done at 01:58
    before mc-boat-worker opened MR #263 at 02:01 and before orphan-pr-omp-discord-bot-263 was created at 02:06,
    prematurely unblocking firstmate-dashboard-sync-force-start).

    Bounded by `hold_s` (default MC_BOAT_MR_HOLD_S = 900 s) so a crashed worker never holds dependents forever.
    Deterministic, zero network calls.
    """
    hold_sec = default_boat_mr_hold_s() if hold_s is None else float(hold_s)
    if not math.isfinite(hold_sec):
        hold_sec = DEFAULT_BOAT_MR_HOLD_S
    hold_ms = int(hold_sec * 1000)
    if hold_ms <= 0 or not items:
        return {}
    now_i = int(time.time() * 1000) if now_ms is None else int(now_ms)
    res, by_id = mc_links.resolver(items)

    ref_set = set()
    if candidates != "all":
        for it in items:
            if it.get("s") == "done" or not it.get("blockedBy"):
                continue
            for raw_b in parse_blocked_by(it.get("blockedBy"), res, by_id):
                ref_set.add(res(raw_b))
        if candidates is not None:
            for raw_b in candidates:
                s = str(raw_b or "").strip()
                if s:
                    ref_set.add(res(s))
        if not ref_set:
            return {}

    omap = orphan_map if orphan_map is not None else active_orphan_map(items, receipt_fn=receipt_fn, candidates=candidates)
    active_pr_keys, active_cids, done_pr_ts, done_cid_ts, done_source_ts = _orphan_index(items)
    live_keys = _live_job_keys(running_jobs)

    def _done_ts_covers(dts, run_ms, has_pending):
        if dts is None:
            return False
        if dts <= 0:
            return not has_pending
        return dts >= run_ms

    out = {}
    for it in items:
        bid = str(it.get("id") or "").strip()
        if not bid or it.get("s") != "done" or (bid.startswith("orphan-pr-") and not it.get("boatMrPending")):
            continue
        if candidates != "all" and bid not in ref_set:
            continue
        if omap.get(bid):
            continue  # active orphan-pr-* already exists; active_orphan_map handles it

        rec = None
        if receipt_fn is not None:
            try:
                rec = receipt_fn(bid)
            except Exception:
                rec = None

        pending_raw = str(it.get("boatMrPending") or "").strip()
        raw_pending_ms = _parse_ms(pending_raw)
        # Cap future pending timestamps (+60 s clock-skew tolerance) so a bogus/skewed stamp never deadlocks.
        pending_ms = raw_pending_ms if (0 < raw_pending_ms <= now_i + 60_000) else 0
        has_pending = pending_ms > 0

        if not _is_boat_done_card(it, rec, pending_ms=pending_ms):
            continue

        done_rec = rec if (isinstance(rec, dict) and rec.get("result") == "done") else None
        done_ms = max(
            _parse_ms(it.get("doneAt")),
            _parse_ms(it.get("receipt")),
            _parse_ms(done_rec.get("tsMs")) if done_rec else 0,
            _parse_ms(done_rec.get("ts")) if done_rec else 0,
        )
        if done_ms <= 0:
            done_ms = _parse_ms(it.get("cts"))
        anchor_ms = max(pending_ms, done_ms) if has_pending else done_ms
        if anchor_ms <= 0 or (now_i - anchor_ms) > hold_ms:
            continue

        run_ms = pending_ms if has_pending else done_ms
        l_prs = [(O._repo_key(m.group(1), m.group(2)), m.group(4)) for m in O.PR_URL.finditer(str(it.get("l") or ""))]

        def _pr_has_covering_orphan(rk, num):
            key = (rk.lower(), str(num))
            cid = O.card_id(rk, str(num))
            if key in active_pr_keys or cid in active_cids:
                return True
            return _done_ts_covers(done_pr_ts.get(key), run_ms, has_pending) or _done_ts_covers(done_cid_ts.get(cid), run_ms, has_pending)

        unorphaned_l_prs = [(rk, num) for rk, num in l_prs if not _pr_has_covering_orphan(rk, num)]
        unorphaned_gitlab_mrs = [(rk, num) for rk, num in unorphaned_l_prs if rk.startswith("gitlab:")]

        source_covered = _done_ts_covers(done_source_ts.get(bid), run_ms, has_pending)
        rec_done_orphan = False
        if isinstance(rec, dict) and rec.get("result") == "done":
            fu = rec.get("followup")
            fu_list = fu if isinstance(fu, list) else ([fu] if fu else [])
            for f in fu_list:
                fid = str(f or "").strip()
                fc = by_id.get(fid)
                if fid.startswith("orphan-pr-") and isinstance(fc, dict) and fc.get("s") == "done":
                    if _done_ts_covers(_orphan_done_ms(fc), run_ms, has_pending):
                        rec_done_orphan = True
                        break

        if has_pending:
            if l_prs and not unorphaned_l_prs:
                continue  # every PR/MR on card.l already has a covering orphan-pr-* card for this run
            if not l_prs and (source_covered or rec_done_orphan):
                continue
            out[bid] = "awaiting Boat MR open and orphan-pr creation"
            continue

        if unorphaned_gitlab_mrs:
            out[bid] = f"awaiting orphan-pr creation for {O.pr_url(*unorphaned_gitlab_mrs[0])}"
            continue

        if not l_prs and not source_covered and not rec_done_orphan:
            if _has_boat_branch_ref(bid, it, rec) or _has_live_job(it, live_keys):
                out[bid] = "awaiting Boat MR open and orphan-pr creation"

    return out

def retarget_dependents(
    mc_bin,
    items,
    *,
    extra_links=(),
    include_sources=None,
    receipt_fn=None,
    holds=(),
    skip_areas=(),
    mc_by="mc-orphanheal",
    dry=False,
    log=print,
    moved_rc=3,
):
    """Retarget blockedBy on non-done cards from done (or `include_sources`) blockers to active orphan-pr-* cards.

    Shared by kit/bin/mc-orphanheal and scripts/mc-boat-worker.
    """
    omap = active_orphan_map(
        items,
        receipt_fn=receipt_fn,
        extra_links=extra_links,
        include_sources=include_sources,
    )
    if not omap:
        return 0
    holds_set = set(holds or ())
    skip_set = {str(a).strip().lower() for a in (skip_areas or ()) if str(a).strip()}
    res, by_id = mc_links.resolver(items)
    count = 0
    for it in items:
        iid, s = it.get("id"), it.get("s")
        if (
            not iid
            or not s
            or s == "done"
            or not it.get("blockedBy")
            or iid in holds_set
            or str(it.get("area", "")).lower() in skip_set
            or mc_gates.is_undated_gate(it)
            or mc_gates.until_active(it)
            or it.get("bootGate")
        ):
            continue
        bb = parse_blocked_by(it.get("blockedBy"), res, by_id)
        new_bb, reps, need_force = retarget_list(items, iid, bb, omap)
        if not reps:
            continue
        summary = ", ".join(f"{src}->{dst}" for src, dst in reps)
        if dry:
            it["blockedBy"] = new_bb if len(new_bb) > 1 else new_bb[0]
            log(f"[dry] {iid}: would retarget blockedBy -> {','.join(new_bb)} ({summary})")
            count += 1
            continue
        env = {k: v for k, v in os.environ.items() if k != "PI_SESSION_FILE"}
        env["MC_BY"] = mc_by
        env["MC_AUTO"] = f"{mc_by} retarget blockedBy ({summary[:80]})"
        fcmd = [mc_bin, "field", iid, "blockedBy", ",".join(new_bb)] + (["--force"] if need_force else []) + ["--from", s]
        try:
            r = subprocess.run(fcmd, env=env, capture_output=True, text=True, timeout=30)
        except (subprocess.TimeoutExpired, OSError) as e:
            log(f"{iid}: retarget blockedBy FAILED: {e}")
            continue
        if r.returncode == moved_rc:
            log(f"{iid}: retarget blockedBy skipped (card moved from {s})")
            continue
        if r.returncode != 0:
            log(f"{iid}: retarget blockedBy FAILED rc {r.returncode}: {(r.stderr or r.stdout).strip()[:200]}")
            continue
        it["blockedBy"] = new_bb if len(new_bb) > 1 else new_bb[0]
        if s == "partial":
            note = str(it.get("n") or "")
            new_note = retarget_note(note, new_bb)
            if new_note != note:
                try:
                    r2 = subprocess.run(
                        [mc_bin, "set", iid, "partial", new_note, "--from", "partial"],
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=30,
                    )
                    if r2.returncode == 0:
                        it["n"] = new_note
                    elif r2.returncode != moved_rc:
                        log(f"{iid}: retarget note update FAILED rc {r2.returncode}: {(r2.stderr or r2.stdout).strip()[:200]}")
                except (subprocess.TimeoutExpired, OSError) as e:
                    log(f"{iid}: retarget note update FAILED: {e}")
        count += 1
        log(f"{iid}: retargeted blockedBy -> {','.join(new_bb)} ({summary})")
    return count
