"""Confirmed-start and actionable-skip Discord stack-thread notifications for unblocked follow-ups.

Card autogrind-unblocked-card-stall (2026-12-21):
- Pure + DI stdlib module (zero imports of fm-autogrind/fm-spawn -> zero import cycles).
- Resolves stack thread IDs lazily once per run via bot loopback GET /health (ProxyHandler({})).
- Posts plain status updates via POST /post with `skipLinkCheck: True` and NO `card` field so bot
  job-post gates (askgate, picturegate, false-interaction, linkvalidate) never drop or mutate status lines.
- Deduplicates confirmed starts and actionable holds using canonical gate rule IDs (immune to live
  minute/hour counters in cooldown/refused/recent) with 6h postFailedMs backoff and <= 5 posts/run cap.
"""
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

UNBLOCKED_MARK_RE = re.compile(r"\[unblocked:\s*([^\]]+?)\s+done\]", re.I)
_EXT_TIME_RE = re.compile(r"^(?:ext|time):", re.I)
_URL_RE = re.compile(r"https?://\S+", re.I)
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]+")

BOT_FAILED_BACKOFF_MS = 6 * 3600 * 1000
TRANSIENT_FAILED_BACKOFF_MS = 5 * 60 * 1000
RECENT_DONE_MS = 24 * 3600 * 1000
START_NOTIFY_WINDOW_MS = 2 * 3600 * 1000
STARTED_KEEP_MS = START_NOTIFY_WINDOW_MS + 30 * 60 * 1000
MAX_HOLD_POSTS_PER_RUN = 5


def _as_list(val):
    if isinstance(val, list):
        return [str(x).strip() for x in val if str(x).strip()]
    if val is None:
        return []
    return [x.strip() for x in str(val).split(",") if x.strip()]


def expect_field_str(raw):
    """Serialize a field value to match `kit/bin/fm` `--expect` comparison semantics."""
    if isinstance(raw, list):
        return ",".join(str(x).strip() for x in raw if str(x).strip())
    if raw is None:
        return ""
    return str(raw).strip()


def bot_base_url(post_url):
    """Extract `scheme://netloc` from a loopback `/post` URL without trailing slash bugs."""
    u = urllib.parse.urlsplit(str(post_url or "").strip())
    if u.scheme and u.netloc:
        return f"{u.scheme}://{u.netloc}"
    return "http://127.0.0.1:47821"


def sanitize_fragment(text, max_len=90):
    """Strip URLs, backticks, and control chars; truncate cleanly at a word boundary."""
    s = _URL_RE.sub("", str(text or ""))
    s = s.replace("`", "'")
    s = _CTRL_RE.sub(" ", s)
    s = re.sub(r"\s+", " ", s).strip()
    if len(s) <= max_len:
        return s
    cut = s[:max_len].rstrip()
    sp = cut.rfind(" ")
    if sp >= max(12, max_len // 2):
        cut = cut[:sp].rstrip(" ,;:-")
    return cut + "…"


def _canonical_blocker_key(blockers):
    """Stable dedup key invariant to >4 blocker truncation (`+N` overflow in `[unblocked: ...]`)."""
    uniq = sorted({str(b).strip() for b in (blockers or ()) if str(b).strip()})
    return ",".join(uniq[:4])


def _parse_unblocked_mark(note):
    """Extract blocker IDs from `[unblocked: a, b done]` (ignoring `+N` overflow suffix)."""
    m = UNBLOCKED_MARK_RE.search(str(note or ""))
    if not m:
        return []
    raw = m.group(1)
    # Strip trailing "+N" count token before splitting on commas.
    raw = re.sub(r"\s*\+\d+\s*$", "", raw)
    out = []
    for part in raw.split(","):
        tok = part.strip()
        if tok and not re.match(r"^\+\d+$", tok) and not _EXT_TIME_RE.match(tok):
            out.append(tok)
    return list(dict.fromkeys(out))


def _resolve_id(ref, by_id):
    if ref in by_id:
        return ref
    low = ref.lower()
    for cid, card in by_id.items():
        if str(card.get("t") or "").strip().lower() == low:
            return cid
    return ref


def _has_open_blockers(card, by_id, receipts=None, pending_done_fn=None):
    """True if card currently has any open forward, reverse, or active-receipt blocker."""
    cid = card.get("id") or ""
    by_id = by_id or {}
    # 1. Forward blockedBy
    fwd_raw = _as_list(card.get("blockedBy"))
    done_refs = []
    for tok in fwd_raw:
        if _EXT_TIME_RE.match(tok):
            return True
        rid = _resolve_id(tok, by_id)
        if (by_id.get(rid) or {}).get("s") != "done":
            return True
        done_refs.append(rid)
    # 2. Reverse `blocks` edges on unfinished cards
    for xid, xcard in by_id.items():
        if not xid or xid == cid or xcard.get("s") == "done":
            continue
        for target in _as_list(xcard.get("blocks")):
            if _resolve_id(target, by_id) == cid:
                return True
    # 3. Active blocked receipt blockers (for partial/blocked states)
    if card.get("s") in ("partial", "blocked") and isinstance(receipts, dict):
        rec = receipts.get(cid)
        if isinstance(rec, dict) and rec.get("result") == "blocked":
            for tok in _as_list(rec.get("blockedBy")):
                if _EXT_TIME_RE.match(tok):
                    return True
                rid = _resolve_id(tok, by_id)
                if (by_id.get(rid) or {}).get("s") != "done":
                    return True
                if rid not in done_refs:
                    done_refs.append(rid)
    # 3b. Include finished blocker IDs from `[unblocked: ... done]` note marker so pending_done_fn still checks them.
    for tok in _parse_unblocked_mark(card.get("n")):
        rid = _resolve_id(tok, by_id)
        if rid not in done_refs:
            done_refs.append(rid)
    # 4. Pending done blockers (Boat MR pending / active orphan-pr-*)
    if done_refs and callable(pending_done_fn):
        try:
            if pending_done_fn(done_refs, by_id):
                return True
        except Exception:
            return True
    return False


def _blocker_is_recent(blocker_card, now_ms, window_ms=RECENT_DONE_MS):
    if not isinstance(blocker_card, dict) or now_ms is None:
        return True
    ts = blocker_card.get("doneAt") or blocker_card.get("cts")
    try:
        ts_val = int(ts)
    except (TypeError, ValueError):
        return False
    return (int(now_ms) - ts_val) <= window_ms


def extract_unblocked_blockers(
    card,
    *,
    by_id=None,
    receipts=None,
    pick_why=None,
    pending_done_fn=None,
    now_ms=None,
    require_recent=False,
):
    """Return deduplicated list of finished blocker IDs for an unblocked dependent card, else [].

    Fail-closed: returns [] immediately if the card currently has any open forward, reverse,
    active-receipt, or pending-retarget blocker (prevents false alerts on re-blocked cards).
    """
    if not isinstance(card, dict):
        return []
    by_id = by_id or {}
    if _has_open_blockers(card, by_id, receipts=receipts, pending_done_fn=pending_done_fn):
        return []

    from_mark = []
    for tok in _parse_unblocked_mark(card.get("n")):
        rid = _resolve_id(tok, by_id)
        bc = by_id.get(rid)
        if bc is None or bc.get("s") == "done":
            from_mark.append(rid)
    from_bb = []
    for tok in _as_list(card.get("blockedBy")):
        if _EXT_TIME_RE.match(tok):
            continue
        rid = _resolve_id(tok, by_id)
        if (by_id.get(rid) or {}).get("s") == "done":
            from_bb.append(rid)
    if require_recent and not from_mark and from_bb:
        if not any(_blocker_is_recent(by_id.get(b), now_ms) for b in from_bb):
            from_bb = []

    from_rec = []
    if pick_why == "blockers done" and isinstance(receipts, dict):
        rec = receipts.get(card.get("id") or "")
        if isinstance(rec, dict):
            for tok in _as_list(rec.get("blockedBy")):
                if _EXT_TIME_RE.match(tok):
                    continue
                rid = _resolve_id(tok, by_id)
                if (by_id.get(rid) or {}).get("s") == "done":
                    from_rec.append(rid)

    merged = list(dict.fromkeys(from_mark + from_bb + from_rec))
    return merged


def load_ledger(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_ledger(path, data):
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1, sort_keys=True)
    os.replace(tmp, path)


def _default_http(method, url, body=None, timeout=10):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    headers = {"Accept": "application/json"}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw.strip() else {}
            except ValueError:
                parsed = {"raw": raw[:200]}
            return int(resp.status), parsed
    except urllib.error.HTTPError as e:
        raw = ""
        try:
            raw = e.read().decode("utf-8", errors="replace")[:200]
        except Exception:
            pass
        return int(e.code), {"error": raw or str(e)}
    except Exception as e:
        return 0, {"error": f"{type(e).__name__}: {str(e)[:160]}"}


def resolve_stack_thread(stack, *, post_url, cache, http_fn=None, timeout=5):
    """Lazily fetch GET /health once per run and return the stack's Discord threadId or None."""
    if not stack:
        return None
    if "stacks" not in cache:
        fn = http_fn or _default_http
        base = bot_base_url(post_url)
        code, data = fn("GET", f"{base}/health", None, timeout)
        cache["healthFailedTransient"] = (code == 0 or code >= 500)
        mapping = {}
        if 200 <= code < 300 and isinstance(data, dict):
            stacks_val = data.get("stacks")
            for st in (stacks_val if isinstance(stacks_val, list) else ()):
                if isinstance(st, dict) and isinstance(st.get("stack"), str) and isinstance(st.get("threadId"), str):
                    tid = st["threadId"].strip()
                    if tid:
                        mapping[st["stack"]] = tid
        cache["stacks"] = mapping
    return cache["stacks"].get(stack)


def post_stack_message(thread_id, text, *, post_url, http_fn=None, timeout=10):
    """Post a plain status update via POST /post (omits `card`, sets `skipLinkCheck: True`)."""
    fn = http_fn or _default_http
    payload = {"channel": str(thread_id), "text": text, "skipLinkCheck": True, "status": True}
    code, data = fn("POST", post_url, payload, timeout)
    if 200 <= code < 300:
        if isinstance(data, dict) and data.get("held"):
            return False, "held"
        return True, "ok"
    err = data.get("error") if isinstance(data, dict) else str(data)
    return False, f"http {code}: {str(err)[:160]}"


def _is_transient_failure(detail):
    s = str(detail or "").strip().lower()
    if s == "held" or s.startswith("http 0:") or s.startswith("http 5"):
        return True
    return False


def _in_fail_backoff(entry, sig, now_ms):
    if not isinstance(entry, dict):
        return False
    fail_ms = entry.get("postFailedMs")
    fail_sig = entry.get("postFailedSig")
    if not fail_ms or (fail_sig and fail_sig != sig):
        return False
    backoff = TRANSIENT_FAILED_BACKOFF_MS if entry.get("postFailedTransient") else BOT_FAILED_BACKOFF_MS
    try:
        return (int(now_ms) - int(fail_ms)) < backoff
    except (TypeError, ValueError):
        return False


def _format_blockers(blockers):
    shown = [sanitize_fragment(b, 60) for b in blockers[:3] if str(b).strip()]
    extra = f" (+{len(blockers) - 3})" if len(blockers) > 3 else ""
    return ", ".join(shown) + extra


def _sub_entry(entry, kind):
    """Read independent `started` or `skipped` sub-state (with legacy flat-entry fallback)."""
    if not isinstance(entry, dict):
        return {}
    sub = entry.get(kind)
    if isinstance(sub, dict):
        return sub
    if entry.get("event") == kind:
        return entry
    fail_sig = str(entry.get("postFailedSig") or "")
    if fail_sig.startswith(f"{kind}:"):
        return entry
    return {}


def _record_success(ledger, cid, kind, payload):
    """Store independent per-kind success state while keeping flat top-level fields coherent."""
    prev = ledger.get(cid) if isinstance(ledger.get(cid), dict) else {}
    other_kind = "skipped" if kind == "started" else "started"
    other = prev.get(other_kind)
    if not isinstance(other, dict):
        other = _sub_entry(prev, other_kind)
    out = {
        "event": kind,
        **payload,
        kind: dict(payload),
    }
    if other:
        out[other_kind] = {k: v for k, v in other.items() if k not in ("started", "skipped")}
    ledger[cid] = out


def _record_failure(ledger, cid, kind, *, sig, now_ms, transient):
    """Store independent per-kind failure backoff without clobbering the other kind's latch."""
    prev = ledger.get(cid) if isinstance(ledger.get(cid), dict) else {}
    cur_sub = dict(_sub_entry(prev, kind))
    cur_sub = {k: v for k, v in cur_sub.items() if k not in ("started", "skipped")}
    cur_sub.update(
        postFailedMs=int(now_ms),
        postFailedSig=sig,
        postFailedTransient=bool(transient),
    )
    out = {
        **prev,
        "postFailedMs": int(now_ms),
        "postFailedSig": sig,
        "postFailedTransient": bool(transient),
        kind: cur_sub,
    }
    ledger[cid] = out


def notify_confirmed_starts(
    confirmed_rows,
    cards_by_id,
    *,
    post_url,
    cache,
    ledger,
    now_ms,
    dry_run=False,
    http_fn=None,
    log_fn=None,
    window_ms=START_NOTIFY_WINDOW_MS,
):
    """Post one stack-thread notice for each confirmed `started` unblocked follow-up row within `window_ms`.

    Uses a bounded lookback window (default 2h) with independent `started` ledger state so transient
    failures (`held: true`, HTTP 5xx, network/health errors) and `--dry-run`/pause ticks never drop
    notifications and requeued cards never ping-pong with `notify_unblocked_holds`.
    """
    results = []
    for row in confirmed_rows or ():
        if not isinstance(row, dict) or row.get("result") != "started":
            continue
        cid = str(row.get("card") or "").strip()
        blockers = [str(b).strip() for b in (row.get("unblockedFrom") or ()) if str(b).strip()]
        if not cid or not blockers:
            continue
        row_ts = row.get("tsMs")
        if row_ts is not None and window_ms is not None:
            try:
                if (int(now_ms) - int(row_ts)) > int(window_ms):
                    continue
            except (TypeError, ValueError):
                pass
        sig = f"started:{_canonical_blocker_key(blockers)}"
        st_prev = _sub_entry(ledger.get(cid), "started")
        if st_prev.get("sig") == sig:
            continue
        if _in_fail_backoff(st_prev, sig, now_ms):
            continue
        card = (cards_by_id or {}).get(cid)
        if not card or card.get("s") == "done":
            continue
        stack = str(row.get("stack") or card.get("stack") or "").strip()
        title = sanitize_fragment(card.get("t") or cid, 80)
        lane = sanitize_fragment(row.get("lane") or "claude", 24)
        btxt = _format_blockers(blockers)
        ch = str(row.get("channel") or "").strip()
        ch_part = f" → <#{ch}>" if ch and ch.isdigit() else ""
        msg = f"🚀 Unblocked follow-up `{cid}` ({title}) started after `{btxt}` finished{ch_part} (stack `{stack}`, lane `{lane}`)."
        if dry_run:
            results.append({"card": cid, "event": "started", "stack": stack, "text": msg, "dryRun": True})
            continue
        tid = resolve_stack_thread(stack, post_url=post_url, cache=cache, http_fn=http_fn)
        if not tid:
            _record_failure(
                ledger, cid, "started", sig=sig, now_ms=now_ms,
                transient=bool(cache.get("healthFailedTransient")),
            )
            if callable(log_fn):
                log_fn(f"unblock-notify start {cid}: no stack thread for stack={stack!r}")
            continue
        ok, detail = post_stack_message(tid, msg, post_url=post_url, http_fn=http_fn)
        if ok:
            _record_success(
                ledger, cid, "started",
                {"sig": sig, "blockers": blockers[:4], "tsMs": int(now_ms)},
            )
            results.append({"card": cid, "event": "started", "stack": stack, "threadId": tid, "text": msg})
            if callable(log_fn):
                log_fn(f"unblock-notify start {cid} -> thread {tid}")
        else:
            _record_failure(
                ledger, cid, "started", sig=sig, now_ms=now_ms,
                transient=_is_transient_failure(detail),
            )
            if callable(log_fn):
                log_fn(f"unblock-notify start {cid} failed ({detail})")
    return results


def _canonical_skip_rule(cid, why, gates_out):
    glist = ((gates_out or {}).get(cid) or {}).get("gates") or []
    if glist and isinstance(glist[0], dict) and glist[0].get("rule"):
        return str(glist[0]["rule"]).strip()
    w = str(why or "").strip().lower()
    if w.startswith("no repo"):
        return "no-repo"
    if w.startswith("host "):
        return "other-host"
    return "skip"


def notify_unblocked_holds(
    cards,
    launched_ids,
    skipped,
    gates_out,
    ctx,
    *,
    stack_of_fn,
    post_url,
    cache,
    ledger,
    now_ms,
    exclude_ids=(),
    dry_run=False,
    http_fn=None,
    log_fn=None,
    pending_done_fn=None,
    limit=MAX_HOLD_POSTS_PER_RUN,
):
    """Post deduped stack-thread notices for unblocked follow-up cards skipped by autogrind."""
    by_id = (ctx or {}).get("byId") or {c.get("id"): c for c in cards if isinstance(c, dict) and c.get("id")}
    receipts = (ctx or {}).get("receipts") or {}
    launched_set = set(launched_ids or ())
    excl_set = set(exclude_ids or ())
    skip_map = {cid: why for cid, why in (skipped or ()) if cid}

    # Prune ledger for completed/running/removed cards; on running cards retain fresh `started` latches
    # (for STARTED_KEEP_MS > START_NOTIFY_WINDOW_MS) AND active `started` failure backoffs so same-tick
    # pruning never erases confirmed-start retries/backoffs.
    if not dry_run:
        for cid in list(ledger.keys()):
            c = by_id.get(cid)
            ent = ledger.get(cid)
            if not c or c.get("s") == "done":
                ledger.pop(cid, None)
            elif c.get("s") == "running":
                st = _sub_entry(ent, "started")
                has_fresh_start = bool(
                    st.get("sig") and (int(now_ms) - int(st.get("tsMs") or 0)) < STARTED_KEEP_MS
                )
                has_active_backoff = _in_fail_backoff(st, st.get("postFailedSig"), now_ms)
                if not has_fresh_start and not has_active_backoff:
                    ledger.pop(cid, None)
                elif isinstance(ent, dict) and "skipped" in ent:
                    ent.pop("skipped", None)

    results = []
    posted = 0
    for c in cards or ():
        if posted >= limit:
            break
        if not isinstance(c, dict):
            continue
        cid = c.get("id") or ""
        if not cid or cid in launched_set or cid in excl_set:
            continue
        if c.get("s") in ("done", "running") or c.get("q") or str(c.get("action") or "").strip():
            continue
        if cid not in skip_map:
            continue
        why = skip_map[cid]
        rule = _canonical_skip_rule(cid, why, gates_out)
        if rule == "blocked-by":
            continue
        blockers = extract_unblocked_blockers(
            c,
            by_id=by_id,
            receipts=receipts,
            pending_done_fn=pending_done_fn,
            now_ms=now_ms,
            require_recent=True,
        )
        if not blockers:
            continue
        sig = f"skipped:{_canonical_blocker_key(blockers)}:{rule}"
        sk_prev = _sub_entry(ledger.get(cid), "skipped")
        if sk_prev.get("sig") == sig:
            continue
        if _in_fail_backoff(sk_prev, sig, now_ms):
            continue
        stack = str(stack_of_fn(c) if callable(stack_of_fn) else (c.get("stack") or "")).strip()
        title = sanitize_fragment(c.get("t") or cid, 80)
        clean_why = sanitize_fragment(why, 140)
        btxt = _format_blockers(blockers)
        msg = f"⏸️ Queued follow-up `{cid}` ({title}) unblocked after `{btxt}` finished, but autogrind skipped it (`{rule}`): {clean_why}."
        if dry_run:
            results.append({"card": cid, "event": "skipped", "rule": rule, "stack": stack, "text": msg, "dryRun": True})
            posted += 1
            continue
        tid = resolve_stack_thread(stack, post_url=post_url, cache=cache, http_fn=http_fn)
        if not tid:
            _record_failure(
                ledger, cid, "skipped", sig=sig, now_ms=now_ms,
                transient=bool(cache.get("healthFailedTransient")),
            )
            if callable(log_fn):
                log_fn(f"unblock-notify skip {cid}: no stack thread for stack={stack!r}")
            continue
        ok, detail = post_stack_message(tid, msg, post_url=post_url, http_fn=http_fn)
        if ok:
            _record_success(
                ledger, cid, "skipped",
                {"rule": rule, "sig": sig, "blockers": blockers[:4], "tsMs": int(now_ms)},
            )
            results.append({"card": cid, "event": "skipped", "rule": rule, "stack": stack, "threadId": tid, "text": msg})
            posted += 1
            if callable(log_fn):
                log_fn(f"unblock-notify skip {cid} [{rule}] -> thread {tid}")
        else:
            _record_failure(
                ledger, cid, "skipped", sig=sig, now_ms=now_ms,
                transient=_is_transient_failure(detail),
            )
            if callable(log_fn):
                log_fn(f"unblock-notify skip {cid} [{rule}] failed ({detail})")
    return results
