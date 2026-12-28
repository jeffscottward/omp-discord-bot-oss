#!/bin/bash
# Daily bounded btrfs balance (card rig-disk-headroom-1228). Runs as root from btrfs-balance.timer on omarchy-rig.
# Install: sudo install -m 755 scripts/btrfs-root-balance.sh /usr/local/bin/btrfs-root-balance.sh
#
# 1. The fixed cheap pass: empty chunks, data chunks <= 50% used, metadata chunks <= 35% used.
# 2. Only when unallocated space is still below the target: a ladder of data usage limits in small batches, until the
#    target, the last limit or the time budget is reached. The fixed pass alone moved 0 of 585 chunks on 2026-12-28
#    (4 GiB unallocated, 32 GiB free inside data chunks), because every data chunk was more than 50% used.
# Balance only packs free space. When data chunks are full, real files must go first.
set -euo pipefail

BTRFS="${BTRFS_BIN:-/usr/bin/btrfs}"
MOUNT="${BALANCE_MOUNT:-/}"
TARGET_GIB="${BALANCE_TARGET_GIB:-15}"
BUDGET_S="${BALANCE_BUDGET_S:-1200}"
BATCH="${BALANCE_BATCH:-4}"

rc=0
"$BTRFS" balance status "$MOUNT" >/dev/null 2>&1 || rc=$?
if [ "$rc" -eq 1 ]; then
  echo "btrfs balance already running or paused on $MOUNT; skipping"
  exit 0
elif [ "$rc" -ne 0 ]; then
  exit "$rc"
fi

unalloc_gib() {
  local gib
  gib="$("$BTRFS" filesystem usage -b "$MOUNT" | awk '/Device unallocated:/ { printf "%d", $3 / 1073741824 }')"
  [ -n "$gib" ] || { echo "cannot read unallocated space on $MOUNT" >&2; return 1; }
  echo "$gib"
}

moved=0
balance() {
  local out
  out="$("$BTRFS" balance start "$@" "$MOUNT")"
  moved="$(sed -nE 's/.*relocate ([0-9]+) out of.*/\1/p' <<<"$out")"
  # `btrfs balance cancel` (or pause) from another shell ends this command with exit 0 and no "Done" line.
  if [ -z "$moved" ]; then
    echo "WARNING: balance $* was canceled or paused; stopping" >&2
    exit 0
  fi
  echo "$*: $out"
}

finish() {
  echo "$1: ${free} GiB unallocated, target ${TARGET_GIB} GiB"
  if [ "$free" -lt "$TARGET_GIB" ]; then
    echo "WARNING: target missed; free real files if this repeats (btrfs filesystem usage -T $MOUNT)" >&2
  fi
  exit 0
}

balance -dusage=0 -musage=0
balance -dusage=50 -dlimit=20
balance -musage=35 -mlimit=15

free="$(unalloc_gib)"
ladder_start=$SECONDS
for usage in 60 70 75 80 85; do
  while [ "$free" -lt "$TARGET_GIB" ]; do
    # Checked between batches: the last batch can run past the budget.
    [ $((SECONDS - ladder_start)) -lt "$BUDGET_S" ] || finish "time budget of ${BUDGET_S}s reached"
    balance "-dusage=$usage,limit=$BATCH"
    free="$(unalloc_gib)"
    # A batch that is not full means that no more chunks match this limit.
    [ "$moved" -ge "$BATCH" ] || break
  done
done
finish "done"
