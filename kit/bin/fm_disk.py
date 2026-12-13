#!/usr/bin/env python3
"""Root disk headroom & btrfs unallocated guard (card job-stall-sigbus-zombie-pane-audit).

Prevents local rig jobs from launching or auto-resuming onto an almost-full `/` or btrfs
chunk-starved root filesystem (2026-12-12 incident: 2 MiB btrfs unallocated -> 59 coredumps,
52 SIGBUS).

Three threshold tiers (all configurable via environment variables):
  - warn:       freeGib < 25.0 or btrfsUnallocGib < 6.0  (warn only; spawns proceed)
  - critical:   freeGib < 12.0 or btrfsUnallocGib < 3.0  (blocks local rig starts; remote Boat/Mac allowed)
  - hard_floor: freeGib < 2.0  or btrfsUnallocGib < 1.0  (blocks ALL starts including remote to protect local state writes)

Escape hatches (`allow_low_disk`):
  - explicit `--allow-low-disk` flag
  - card id starting with `rig-disk-`
  - card tag in `{"disk-cleanup", "enospc-rescue", "disk-rescue"}`
  - task header `Allow-Low-Disk: true|yes|1` within first 25 lines
  - kill switch `FM_DISK_GUARD=0`
"""
from __future__ import annotations

import os
import re
import subprocess
from typing import Any

EXIT_DISK_LOW = 12
GIB = 1024 ** 3

DEFAULT_WARN_FREE_GIB = 25.0
DEFAULT_WARN_BTRFS_GIB = 6.0
DEFAULT_MIN_FREE_GIB = 12.0
DEFAULT_MIN_BTRFS_GIB = 3.0
DEFAULT_HARD_FLOOR_GIB = 2.0
DEFAULT_BTRFS_HARD_FLOOR_GIB = 1.0
DISK_WARN_FREE_GIB = DEFAULT_WARN_FREE_GIB
BTRFS_WARN_UNALLOC_GIB = DEFAULT_WARN_BTRFS_GIB
DISK_MIN_FREE_GIB = DEFAULT_MIN_FREE_GIB
BTRFS_MIN_UNALLOC_GIB = DEFAULT_MIN_BTRFS_GIB
DISK_HARD_FLOOR_GIB = DEFAULT_HARD_FLOOR_GIB
BTRFS_HARD_FLOOR_GIB = DEFAULT_BTRFS_HARD_FLOOR_GIB

ALLOW_LOW_DISK_TAGS = frozenset({"disk-cleanup", "enospc-rescue", "disk-rescue"})
ALLOW_LOW_DISK_HEADER_RE = re.compile(r"(?im)^\s*Allow-Low-Disk\s*:\s*(1|true|yes|on)\b")

_UUID_CACHE: dict[int, str | None] = {}


def _env_float(env: dict[str, str], key: str, default: float) -> float:
    raw = env.get(key)
    if raw is None or not str(raw).strip():
        return default
    try:
        val = float(raw)
        return val if val >= 0 else default
    except (TypeError, ValueError):
        return default


def _guard_disabled(env: dict[str, str]) -> bool:
    return str(env.get("FM_DISK_GUARD") or "").strip().lower() in ("0", "false", "off", "no")


def _default_run(cmd: list[str], timeout: float = 5.0) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return subprocess.CompletedProcess(cmd, 124, "", str(exc))


def _resolve_btrfs_uuid(path: str, *, findmnt_bin: str = "findmnt", run_fn=None) -> str | None:
    use_cache = run_fn is None and findmnt_bin == "findmnt"
    dev_id: int | None = None
    if use_cache:
        try:
            dev_id = os.stat(path).st_dev
            if dev_id in _UUID_CACHE:
                return _UUID_CACHE[dev_id]
        except OSError:
            dev_id = None
    runner = run_fn or _default_run
    res = runner([findmnt_bin, "-no", "UUID,FSTYPE", "-T", path])
    uuid: str | None = None
    if res.returncode == 0 and res.stdout:
        for line in res.stdout.splitlines():
            parts = line.strip().split()
            if len(parts) >= 2:
                if parts[1].lower() == "btrfs" and parts[0]:
                    uuid = parts[0]
                break
    if use_cache and dev_id is not None:
        _UUID_CACHE[dev_id] = uuid
    return uuid


def btrfs_unallocated_bytes(
    path: str = "/",
    *,
    findmnt_bin: str = "findmnt",
    btrfs_root: str = "/sys/fs/btrfs",
    run_fn=None,
) -> int | None:
    """Return unallocated raw bytes on a btrfs mount (no sudo), or None if not btrfs / unreadable."""
    uuid = _resolve_btrfs_uuid(path, findmnt_bin=findmnt_bin, run_fn=run_fn)
    if not uuid:
        return None
    base = os.path.join(btrfs_root, uuid)
    dev_dir = os.path.join(base, "devices")
    try:
        dev_names = sorted(os.listdir(dev_dir))
    except OSError:
        return None
    if not dev_names:
        return None
    raw_total = 0
    dev_count = 0
    for name in dev_names:
        size_path = os.path.join(dev_dir, name, "size")
        try:
            with open(size_path, encoding="utf-8") as fh:
                sectors = int(fh.read().strip())
        except (OSError, ValueError):
            return None
        if sectors <= 0:
            return None
        raw_total += sectors * 512
        dev_count += 1
    if dev_count == 0:
        return None
    alloc_total = 0
    for kind in ("data", "metadata", "system"):
        tot_path = os.path.join(base, "allocation", kind, "disk_total")
        try:
            with open(tot_path, encoding="utf-8") as fh:
                val = int(fh.read().strip())
        except (OSError, ValueError):
            return None
        if val < 0:
            return None
        alloc_total += val
    return max(0, raw_total - alloc_total)


def check_disk_headroom(
    path: str | None = None,
    *,
    statvfs_fn=None,
    btrfs_fn=None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Check free space and btrfs unallocated headroom on `path` (default FM_DISK_PATH or '/').

    Returns camelCase schema:
      {level, ok, warn, freeGib, totalGib, usedPct, btrfsUnallocGib, reason, guardDisabled}
    """
    e = os.environ if env is None else env
    target = path or e.get("FM_DISK_PATH") or "/"
    disabled = _guard_disabled(e)

    warn_free = _env_float(e, "FM_DISK_WARN_FREE_GIB", DEFAULT_WARN_FREE_GIB)
    warn_btrfs = _env_float(e, "FM_BTRFS_WARN_UNALLOC_GIB", DEFAULT_WARN_BTRFS_GIB)
    min_free = _env_float(e, "FM_DISK_MIN_FREE_GIB", DEFAULT_MIN_FREE_GIB)
    min_btrfs = _env_float(e, "FM_BTRFS_MIN_UNALLOC_GIB", DEFAULT_MIN_BTRFS_GIB)
    hard_free = _env_float(e, "FM_DISK_HARD_FLOOR_GIB", DEFAULT_HARD_FLOOR_GIB)
    hard_btrfs = _env_float(e, "FM_BTRFS_HARD_FLOOR_GIB", DEFAULT_BTRFS_HARD_FLOOR_GIB)

    svfs = statvfs_fn or os.statvfs
    try:
        st = svfs(target)
        bsize = int(getattr(st, "f_frsize", 0) or getattr(st, "f_bsize", 0))
        free_bytes = int(st.f_bavail) * bsize
        total_bytes = int(st.f_blocks) * bsize
    except (OSError, ValueError, AttributeError) as exc:
        return {
            "level": "warn",
            "ok": True,
            "warn": True,
            "freeGib": None,
            "totalGib": None,
            "usedPct": None,
            "btrfsUnallocGib": None,
            "reason": f"disk headroom unreadable on {target} ({type(exc).__name__})",
            "guardDisabled": disabled,
        }

    free_gib = round(free_bytes / GIB, 2)
    total_gib = round(total_bytes / GIB, 2)
    used_pct = round((1.0 - (free_bytes / total_bytes)) * 100.0, 1) if total_bytes > 0 else 100.0

    b_reader = btrfs_fn if btrfs_fn is not None else btrfs_unallocated_bytes
    try:
        b_bytes = b_reader(target)
    except Exception:
        b_bytes = None
    btrfs_gib = round(b_bytes / GIB, 2) if isinstance(b_bytes, (int, float)) and b_bytes >= 0 else None

    def _fmt(parts: list[str]) -> str:
        tail = f" ({target}: {free_gib:.1f}/{total_gib:.1f} GiB free, {used_pct:.1f}% used"
        if btrfs_gib is not None:
            tail += f", btrfs unallocated {btrfs_gib:.2f} GiB"
        tail += ")"
        return "; ".join(parts) + tail

    # Tier 1: hard_floor (blocks even remote Boat/Mac spawns to protect local state JSON writes)
    hf_parts: list[str] = []
    if free_gib < hard_free:
        hf_parts.append(f"free {free_gib:.1f} GiB < {hard_free:.1f} GiB hard floor")
    if btrfs_gib is not None and btrfs_gib < hard_btrfs:
        hf_parts.append(f"btrfs unallocated {btrfs_gib:.2f} GiB < {hard_btrfs:.1f} GiB hard floor")
    if hf_parts:
        return {
            "level": "hard_floor",
            "ok": False,
            "warn": True,
            "freeGib": free_gib,
            "totalGib": total_gib,
            "usedPct": used_pct,
            "btrfsUnallocGib": btrfs_gib,
            "reason": _fmt(hf_parts),
            "guardDisabled": disabled,
        }

    # Tier 2: critical (blocks local rig spawns & resumes; remote Boat/Mac still run)
    crit_parts: list[str] = []
    if free_gib < min_free:
        crit_parts.append(f"free {free_gib:.1f} GiB < {min_free:.1f} GiB min")
    if btrfs_gib is not None and btrfs_gib < min_btrfs:
        crit_parts.append(f"btrfs unallocated {btrfs_gib:.2f} GiB < {min_btrfs:.1f} GiB min")
    if crit_parts:
        return {
            "level": "critical",
            "ok": False,
            "warn": True,
            "freeGib": free_gib,
            "totalGib": total_gib,
            "usedPct": used_pct,
            "btrfsUnallocGib": btrfs_gib,
            "reason": _fmt(crit_parts),
            "guardDisabled": disabled,
        }

    # Tier 3: warn (non-blocking heads-up)
    warn_parts: list[str] = []
    if free_gib < warn_free:
        warn_parts.append(f"free {free_gib:.1f} GiB < {warn_free:.1f} GiB warn")
    if btrfs_gib is not None and btrfs_gib < warn_btrfs:
        warn_parts.append(f"btrfs unallocated {btrfs_gib:.2f} GiB < {warn_btrfs:.1f} GiB warn")
    if warn_parts:
        return {
            "level": "warn",
            "ok": True,
            "warn": True,
            "freeGib": free_gib,
            "totalGib": total_gib,
            "usedPct": used_pct,
            "btrfsUnallocGib": btrfs_gib,
            "reason": _fmt(warn_parts),
            "guardDisabled": disabled,
        }

    return {
        "level": "ok",
        "ok": True,
        "warn": False,
        "freeGib": free_gib,
        "totalGib": total_gib,
        "usedPct": used_pct,
        "btrfsUnallocGib": btrfs_gib,
        "reason": None,
        "guardDisabled": disabled,
    }


def allow_low_disk(card: dict[str, Any] | None = None, task_text: str = "", explicit: bool = False) -> bool:
    """True when a job is explicitly authorized to run despite low disk headroom (e.g., cleanup jobs)."""
    if explicit:
        return True
    if isinstance(card, dict):
        cid = str(card.get("id") or "").strip().lower()
        if cid.startswith("rig-disk-"):
            return True
        raw_tags = card.get("tags") or []
        tags = raw_tags if isinstance(raw_tags, list) else re.split(r"[,\s]+", str(raw_tags))
        if any(str(t).strip().lower() in ALLOW_LOW_DISK_TAGS for t in tags if t):
            return True
    if task_text:
        head = "\n".join(str(task_text).splitlines()[:25])
        if ALLOW_LOW_DISK_HEADER_RE.search(head):
            return True
    return False


def spawn_gate(
    card: dict[str, Any] | None = None,
    task_text: str = "",
    *,
    is_remote: bool = False,
    explicit_bypass: bool = False,
    status: dict[str, Any] | None = None,
    env: dict[str, str] | None = None,
) -> tuple[bool, str | None, dict[str, Any]]:
    """Single policy gate for local and remote job starts -> (blocked, reason, status)."""
    st = status if status is not None else check_disk_headroom(env=env)
    if st.get("guardDisabled"):
        return False, None, st
    if allow_low_disk(card, task_text, explicit=explicit_bypass):
        return False, None, st
    level = st.get("level")
    if level == "hard_floor":
        return True, f"root disk hard floor reached: {st.get('reason')}", st
    if not is_remote and level == "critical":
        return True, f"rig disk headroom critically low: {st.get('reason')}", st
    return False, None, st


def format_short_metrics(status: dict[str, Any] | None) -> str:
    """Concise allowlisted disk metrics string for logs/alerts."""
    if not isinstance(status, dict):
        return "disk unknown"
    free = status.get("freeGib")
    tot = status.get("totalGib")
    unalloc = status.get("btrfsUnallocGib")
    parts: list[str] = []
    if free is not None and tot is not None:
        parts.append(f"free {free:.1f}/{tot:.1f} GiB")
    if unalloc is not None:
        parts.append(f"btrfs unalloc {unalloc:.2f} GiB")
    return ", ".join(parts) or str(status.get("reason") or "disk unknown")
