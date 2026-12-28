#!/usr/bin/env python3
"""Archive old flat *-task.md (and optionally receipts/*) out of ~/Documents/reports/web/chief/ (P2-2).

Default is dry-run; pass --apply to move files.
Only moves `<card-id>-task.md` whose `<card-id>` resolves to a `done` card older than `--days` (default 30)
in `items.json` or `items-archive-*.json`. Skips `sweep-task.md`, unknown IDs, active cards, recent done cards,
and never overwrites an existing destination file.

Receipts (`receipts/<card-id>.json`) stay in place unless `--include-receipts` is explicitly passed so TrailBase
`fmdb-sync.py` never deletes receipt rows before it learns to read `archive/*/receipts/*.json`.
"""
import calendar
import glob
import json
import os
import sys
import time
sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)


SKIP_FILES = {"sweep-task.md"}


def _card_ts_ms(it):
    for key in ("doneAt", "cts"):
        v = it.get(key)
        if isinstance(v, bool):
            continue
        try:
            iv = int(v)
            if iv > 0:
                return iv
        except (TypeError, ValueError):
            pass
    ch = str(it.get("changed") or "").strip()[:16]
    if ch:
        try:
            return int(calendar.timegm(time.strptime(ch, "%Y-%m-%d %H:%M")) * 1000)
        except ValueError:
            pass
    return None


def _load_cards(mc_dir):
    by_id = {}
    paths = sorted(glob.glob(os.path.join(mc_dir, "items-archive-*.json"))) + [os.path.join(mc_dir, "items.json")]
    for p in paths:
        if not os.path.isfile(p):
            continue
        try:
            with open(p, encoding="utf-8") as fh:
                raw = json.load(fh)
        except (OSError, ValueError):
            continue
        items = raw.get("items") if isinstance(raw, dict) else None
        if not isinstance(items, list):
            continue
        for it in items:
            if isinstance(it, dict) and isinstance(it.get("id"), str) and it["id"].strip():
                # Active items.json runs last and wins on duplicate IDs
                by_id[it["id"].strip()] = it
    return by_id


def archive_sprawl(mc_dir, *, days=30, apply=False, include_receipts=False, now_ms=None):
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    cutoff = now - int(days) * 86_400_000
    cards = _load_cards(mc_dir)

    moved_tasks = []
    skipped_tasks = []
    for name in sorted(os.listdir(mc_dir)):
        if not name.endswith("-task.md") or name in SKIP_FILES:
            continue
        src = os.path.join(mc_dir, name)
        if not os.path.isfile(src) or os.path.islink(src):
            continue
        cid = name[: -len("-task.md")]
        card = cards.get(cid)
        if not card or card.get("s") != "done":
            skipped_tasks.append((name, "not-done-or-unknown"))
            continue
        ts = _card_ts_ms(card)
        if ts is None or ts > cutoff:
            skipped_tasks.append((name, "recent-or-unknown-age"))
            continue
        ym = time.strftime("%Y-%m", time.gmtime(ts / 1000.0))
        dst_dir = os.path.join(mc_dir, "archive", ym, "tasks")
        dst = os.path.join(dst_dir, name)
        if os.path.exists(dst):
            skipped_tasks.append((name, "dst-exists"))
            continue
        if apply:
            os.makedirs(dst_dir, exist_ok=True)
            os.rename(src, dst)
        moved_tasks.append((name, os.path.relpath(dst, mc_dir)))

    moved_receipts = []
    skipped_receipts = []
    if include_receipts:
        rdir = os.path.join(mc_dir, "receipts")
        if os.path.isdir(rdir):
            for name in sorted(os.listdir(rdir)):
                if not name.endswith(".json"):
                    continue
                src = os.path.join(rdir, name)
                if not os.path.isfile(src) or os.path.islink(src):
                    continue
                cid = name[: -len(".json")]
                card = cards.get(cid)
                if not card or card.get("s") != "done":
                    skipped_receipts.append((name, "not-done-or-unknown"))
                    continue
                ts = _card_ts_ms(card)
                if ts is None or ts > cutoff:
                    skipped_receipts.append((name, "recent-or-unknown-age"))
                    continue
                ym = time.strftime("%Y-%m", time.gmtime(ts / 1000.0))
                dst_dir = os.path.join(mc_dir, "archive", ym, "receipts")
                dst = os.path.join(dst_dir, name)
                if os.path.exists(dst):
                    skipped_receipts.append((name, "dst-exists"))
                    continue
                if apply:
                    os.makedirs(dst_dir, exist_ok=True)
                    os.rename(src, dst)
                moved_receipts.append((name, os.path.relpath(dst, mc_dir)))

    return {
        "apply": apply,
        "days": days,
        "includeReceipts": include_receipts,
        "movedTasks": moved_tasks,
        "skippedTasks": skipped_tasks,
        "movedReceipts": moved_receipts,
        "skippedReceipts": skipped_receipts,
    }


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    mc_dir = os.environ.get("MC_DIR") or os.path.expanduser("~/Documents/reports/web/chief")
    days = 30
    apply = False
    dry = False
    include_receipts = False
    i = 0
    while i < len(args):
        tok = args[i]
        if tok == "--apply":
            apply = True
            i += 1
        elif tok == "--dry-run":
            dry = True
            i += 1
        elif tok == "--include-receipts":
            include_receipts = True
            i += 1
        elif tok == "--dir":
            if i + 1 >= len(args):
                sys.exit("--dir requires a directory")
            mc_dir = os.path.expanduser(args[i + 1])
            i += 2
        elif tok == "--days":
            if i + 1 >= len(args):
                sys.exit("--days requires an integer")
            try:
                days = int(args[i + 1])
                if days < 0:
                    raise ValueError()
            except ValueError:
                sys.exit("--days must be a non-negative integer")
            i += 2
        else:
            sys.exit(f"chief-archive-sprawl: unknown argument: {tok}")
    if dry and apply:
        sys.exit("chief-archive-sprawl: choose either --dry-run or --apply")
    if not os.path.isdir(mc_dir):
        sys.exit(f"chief-archive-sprawl: directory not found: {mc_dir}")

    res = archive_sprawl(mc_dir, days=days, apply=apply, include_receipts=include_receipts)
    prefix = "" if apply else "(dry run) "
    print(
        f"{prefix}chief-archive-sprawl: tasks={len(res['movedTasks'])} moved "
        f"({len(res['skippedTasks'])} skipped), receipts={len(res['movedReceipts'])} moved "
        f"({len(res['skippedReceipts'])} skipped) [days={days}]"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
