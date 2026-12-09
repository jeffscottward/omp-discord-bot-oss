#!/usr/bin/env bash
# Restart omp-discord-bot from a CI-gated immutable release (~/.local/share/omp-discord-bot-live/current).
# Card host-code-ci-gate: runs strictly from the installed release ($SELF_DIR), uses the git checkout ($GIT_REPO)
# ONLY as a read-only git object store (never executes checkout code or host-side bun test on un-CI'd commits),
# installs exact commit TARGET_SHA via bot-install (which enforces scripts/ci-green.sh and extracts git archive,
# ignoring dirty working-tree files), restarts omp-discord-bot.service, and verifies /health ready:true.
# If /health fails within the timeout and current actually changed, leaves trusted mode and atomically rolls back
# via `bot-install --rollback` without mutating the git checkout.
# Usage: scripts/safe-restart.sh [<rev>=HEAD] [timeout-seconds=45]
# Test hooks: OMP_SAFE_RESTART_SYSTEMCTL, OMP_SAFE_RESTART_CI, OMP_SAFE_RESTART_INSTALL,
# OMP_SAFE_RESTART_TRUSTED, OMP_SAFE_RESTART_POLL_SLEEP, OMP_RESTART_REPO, OMP_BOT_HTTP_PORT, BOT_INSTALL_DIR.
set -uo pipefail

SELF_DIR="$(dirname "$(readlink -f "$0")")"
SELF_ROOT="$(cd "$SELF_DIR/.." && pwd)"
GIT_REPO=""
if [ -n "${OMP_RESTART_REPO:-}" ]; then
  GIT_REPO="$OMP_RESTART_REPO"
elif [ -r "$SELF_ROOT/INSTALLED_REPO" ]; then
  cand="$(tr -d '\r\n' <"$SELF_ROOT/INSTALLED_REPO")"
  [ -n "$cand" ] && [ -d "$cand" ] && git -C "$cand" rev-parse --git-dir >/dev/null 2>&1 && GIT_REPO="$cand"
elif git -C "$SELF_ROOT" rev-parse --git-dir >/dev/null 2>&1; then
  GIT_REPO="$(git -C "$SELF_ROOT" rev-parse --show-toplevel)"
fi
[ -n "$GIT_REPO" ] || GIT_REPO="$HOME/Github/tools/omp-discord-bot"

REV="${1:-HEAD}"
TIMEOUT="${2:-45}"
UNIT=omp-discord-bot.service
SYSTEMCTL="${OMP_SAFE_RESTART_SYSTEMCTL:-systemctl}"
PORT="${OMP_BOT_HTTP_PORT:-47821}"
INSTALL="${OMP_SAFE_RESTART_INSTALL:-$SELF_DIR/bot-install}"
CI="${OMP_SAFE_RESTART_CI:-$SELF_DIR/ci-green.sh}"
TRUSTED="${OMP_SAFE_RESTART_TRUSTED:-$SELF_DIR/trusted.sh}"
BOT_DIR="${BOT_INSTALL_DIR:-$HOME/.local/share/omp-discord-bot-live}"

live_short_sha() {
  local fallback="${1:-}"
  if [ -r "$BOT_DIR/current/INSTALLED_FROM" ]; then
    local s; s="$(tr -d '\r\n' <"$BOT_DIR/current/INSTALLED_FROM")"
    [ -n "$s" ] && { echo "${s:0:7}"; return 0; }
  fi
  if [ -n "$fallback" ]; then
    echo "${fallback:0:7}"
    return 0
  fi
  git -C "$GIT_REPO" rev-parse --short HEAD 2>/dev/null || echo "unknown"
}

TARGET_SHA="$(git -C "$GIT_REPO" rev-parse --verify "${REV}^{commit}" 2>/dev/null)" || { echo "bad rev $REV" >&2; exit 64; }

healthy() {
  local want="${1:-}" body commit
  local deadline=$((SECONDS + TIMEOUT))
  while [ $SECONDS -lt $deadline ]; do
    if $SYSTEMCTL --user is-active --quiet "$UNIT" &&
       body="$(curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null)" &&
       grep -q '"ready":[[:space:]]*true' <<<"$body"; then
      if [ -n "$want" ]; then
        commit="$(jq -r '.live.commit // empty' <<<"$body" 2>/dev/null || true)"
        if [ -n "$commit" ] && [[ "$commit" != "${want:0:7}"* ]]; then
          sleep "${OMP_SAFE_RESTART_POLL_SLEEP:-2}"
          continue
        fi
      fi
      return 0
    fi
    sleep "${OMP_SAFE_RESTART_POLL_SLEEP:-2}"
  done
  return 1
}

BEFORE_CUR="$(readlink "$BOT_DIR/current" 2>/dev/null || true)"

# Single CI gate + atomic immutable release install (git archive ignores dirty files in $GIT_REPO).
inst="$(BOT_INSTALL_CI_GREEN="$CI" BOT_INSTALL_REPO="$GIT_REPO" "$INSTALL" --ref "$TARGET_SHA" --ci-wait 0 2>&1)" || {
  echo "$inst" >&2
  echo "NOT RESTARTED: $(tail -n 1 <<<"$inst")" >&2
  exit 3
}
[ -n "$inst" ] && echo "$(tail -n 1 <<<"$inst")"

AFTER_CUR="$(readlink "$BOT_DIR/current" 2>/dev/null || true)"
CHANGED=0
[ -n "$BEFORE_CUR" ] && [ "$BEFORE_CUR" != "$AFTER_CUR" ] && CHANGED=1

if $SYSTEMCTL --user restart "$UNIT" && healthy "$TARGET_SHA"; then
  echo "OK: $UNIT healthy at $(live_short_sha "$TARGET_SHA")"
  exit 0
fi

echo "FAIL: $UNIT not healthy at ${TARGET_SHA:0:7} within ${TIMEOUT}s; leaving trusted mode" >&2
journalctl --user -u "$UNIT" -n 30 --no-pager >&2 || true
[ -x "$TRUSTED" ] && "$TRUSTED" off || true

# Roll back only when this restart actually moved current to a new release (never roll back on a same-SHA reload).
if [ "$CHANGED" = 1 ]; then
  if rb="$("$INSTALL" --rollback 2>&1)"; then
    [ -n "$rb" ] && echo "$(tail -n 1 <<<"$rb")" >&2
    rb_sha="$(live_short_sha)"
    if $SYSTEMCTL --user restart "$UNIT" && healthy "$rb_sha"; then
      echo "RECOVERED at $rb_sha (trusted mode off)" >&2
      exit 1
    fi
    echo "STILL UNHEALTHY after rollback; manual fix needed" >&2
    exit 2
  fi
  echo "ROLLBACK FAILED: $(tail -n 1 <<<"$rb"); checkout untouched; manual fix needed" >&2
  exit 2
fi

echo "NO ROLLBACK: current release did not change (${AFTER_CUR:-none}); checkout untouched; manual fix needed" >&2
exit 2
