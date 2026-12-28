#!/bin/bash
# Daily bounded btrfs balance (card rig-disk-headroom-1228). Runs as root from btrfs-balance.timer on omarchy-rig.
# Install: sudo install -m 755 scripts/btrfs-root-balance.sh /usr/local/bin/btrfs-root-balance.sh
#          sudo install -m 755 scripts/btrfs-dedupe.py /usr/local/bin/btrfs-root-dedupe.py
#          sudo install -m 644 systemd/system/btrfs-balance-low.{service,timer} /etc/systemd/system/
#          sudo systemctl daemon-reload && sudo systemctl enable --now btrfs-balance-low.timer
#
# 0. Dedupe: identical large files share one copy, so that the balance has free space to pack. It deletes no file.
#    With BALANCE_ONLY_BELOW_GIB (btrfs-balance-low.timer, every 3 h) the script does nothing above that limit: on
#    2026-12-28 the disk went from 15 to 1 GiB unallocated in 4 hours, long before the next daily run.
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
DEDUPE="${BALANCE_DEDUPE:-/usr/local/bin/btrfs-root-dedupe.py}"
DEDUPE_BUDGET_S="${BALANCE_DEDUPE_BUDGET_S:-1800}"
read -ra DEDUPE_ROOTS <<<"${BALANCE_DEDUPE_ROOTS:-/home /var/lib/gh-runner /var/lib/gl-runner /var/lib/gl-runner-boat}"

exec 9>"${BALANCE_LOCK:-/run/btrfs-root-balance.lock}"
flock -n 9 || { echo "another run of this script is active; skipping"; exit 0; }

skip_when_balancing() {
  local rc=0
  "$BTRFS" balance status "$MOUNT" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 1 ]; then
    echo "btrfs balance already running or paused on $MOUNT; skipping"
    exit 0
  elif [ "$rc" -ne 0 ]; then
    exit "$rc"
  fi
}
skip_when_balancing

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

if [ -n "${BALANCE_ONLY_BELOW_GIB:-}" ]; then
  free="$(unalloc_gib)"
  if [ "$free" -ge "$BALANCE_ONLY_BELOW_GIB" ]; then
    echo "${free} GiB unallocated, not below ${BALANCE_ONLY_BELOW_GIB} GiB; nothing to do"
    exit 0
  fi
fi

balance -dusage=0 -musage=0
if [ -x "$DEDUPE" ]; then
  timeout "$((DEDUPE_BUDGET_S + 600))" "$DEDUPE" --budget-s "$DEDUPE_BUDGET_S" "${DEDUPE_ROOTS[@]}" \
    || echo "WARNING: dedupe failed; balance continues" >&2
  skip_when_balancing
else
  echo "WARNING: $DEDUPE is not installed; dedupe skipped" >&2
fi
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
