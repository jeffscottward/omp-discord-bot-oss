#!/usr/bin/env bash
# Wait until the bridge is idle, then scripts/safe-restart.sh, with Discord notices before and after.
# Idle = no running or queued job (while work is ⏸️ paused: no queued job that can start), no reply still being
# posted, owner not in the voice call.
# Card host-code-ci-gate: runs strictly from the immutable installed release ($SELF_DIR), uses the git checkout
# ($GIT_REPO) ONLY as a git object source (at most it fetches origin/main; never executes checkout scripts or host-side bun test on un-CI'd
# commits). Checks GitLab CI (ci-green.sh) FIRST before any drain, optional test gate, or install.
# Plan P1 (no starvation): owner 2026-11-14 (card restart-priority-yield): the restart goes first. Right after CI
# passes (DRAIN_AFTER, default 0 s) the waiter turns on a drain through the loopback API (POST /drain). Then no new
# job starts (it stays queued; the board says "restart pending"), running jobs and approved commands finish, and the
# bot restarts. Waiting jobs are saved in state/queue.json and run after the start. The drain lasts 120 s unless
# renewed, so a lost waiter cannot stop the queue. Never restarts during a voice call.
# Give-up: after GIVE_UP_AFTER seconds (default 7200 = 2 h) of a busy bot (time in the voice call does not count),
# the waiter abandons this restart (exit 4).
# One waiter at a time (card restart-request-lost-when-busy): a request that finds another waiter active saves its
# commit, timeout, card and pane in "<lock file>.d/" and exits 0 (exit 7 when it cannot save them). The active waiter
# starts the newest saved request at its end, when the bot does not run that commit yet. "<lock file>.pid" names it.
# Usage: ~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh [rev] [timeout]
# Test hooks: OMP_RESTART_SLEEP, OMP_RESTART_SAFE, OMP_RESTART_GATE (optional post-CI hook; empty by default),
# OMP_RESTART_NOTIFY, OMP_RESTART_LOCK, OMP_RESTART_ALERT, OMP_RESTART_GIVE_UP_AFTER, OMP_RESTART_HEAD,
# OMP_RESTART_CI, OMP_RESTART_CI_WAIT, OMP_RESTART_JOBPOST, OMP_RESTART_REPO, OMP_MAINT_PAUSED, BOT_INSTALL_DIR,
# OMP_RESTART_TAILSCALE, OMP_RESTART_SUDO, OMP_RESTART_SOCKET_DIR, OMP_RESTART_TICK_DIR.
set -uo pipefail

SELF_PATH="$(readlink -f "$0")"
SELF_DIR="$(dirname "$SELF_PATH")"
SELF_ROOT="$(cd "$SELF_DIR/.." && pwd)"
cd "$SELF_ROOT"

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
REV_EXPLICIT=0
if [ -n "${1:-}" ]; then
  REV_EXPLICIT=1
  REV_ARG="$1"
else
  REV_ARG="HEAD"
fi

# Sandboxed jobs cannot write here: their /run/user/<uid> is private.
LOCK="${OMP_RESTART_LOCK:-${XDG_RUNTIME_DIR:-/tmp}/omp-discord-restart.lock}"
REQ_DIR="$LOCK.d"
exec 9>"$LOCK"

PORT="${OMP_BOT_HTTP_PORT:-47821}"
BOT_DIR="${BOT_INSTALL_DIR:-$HOME/.local/share/omp-discord-bot-live}"
MAINT_FILE="${OMP_MAINT_PAUSED-${XDG_STATE_HOME:-$HOME/.local/state}/omp-maintenance/paused.json}"
paused() { [ -e "$MAINT_FILE" ]; }
RUNNABLE='def runnable($p): [(.queued // [])[] | select(($p | not) or .bypassPause == true)];'
SLEEP="${OMP_RESTART_SLEEP:-sleep}"
SAFE="${OMP_RESTART_SAFE:-$SELF_DIR/safe-restart.sh}"
# Host-side checkout gate is off by default (card host-code-ci-gate: GitLab CI runs the full suite in Docker).
# If OMP_RESTART_GATE is explicitly supplied (test hook), it runs only AFTER ci-green.sh passes.
GATE="${OMP_RESTART_GATE:-}"
NOTIFY="${OMP_RESTART_NOTIFY:-}"
head_rev() { if [ -n "${OMP_RESTART_HEAD:-}" ]; then $OMP_RESTART_HEAD; else git -C "$GIT_REPO" rev-parse --verify "${REV_ARG}^{commit}" 2>/dev/null; fi; }
notify_cmd() { if [ -n "$NOTIFY" ]; then $NOTIFY "$@"; else bun "$SELF_DIR/notify-owner.ts" "$@"; fi; }
# The CI check and the sleeps close the lock (9>&-), so they do not keep it when their waiter is stopped; safe-restart.sh
# keeps it, so two installs never overlap. ci_cmd is always called in $( ).
ci_cmd() { exec 9>&-; if [ -n "${OMP_RESTART_CI:-}" ]; then $OMP_RESTART_CI "$@"; else "$SELF_DIR/ci-green.sh" "$@"; fi; }
MAINREF="${OMP_RESTART_MAIN_REF:-origin/main}"
CI_WAIT="${OMP_RESTART_CI_WAIT:-7200}"  # includes the runner queue: pipeline 4082 (2026-12-31) waited 29 min and ran 48 min, so 3600 s gave up on a green commit
DRAIN_AFTER="${OMP_RESTART_DRAIN_AFTER:-0}"
GIVE_UP_AFTER_DEFAULT=7200  # 2 h of a busy bot, then the pending restart is abandoned
GIVE_UP_AFTER="${OMP_RESTART_GIVE_UP_AFTER:-$GIVE_UP_AFTER_DEFAULT}"
TAILSCALE_BIN="${OMP_RESTART_TAILSCALE:-tailscale}"
SUDO_BIN="${OMP_RESTART_SUDO:-sudo}"
SOCK_DIR="${OMP_RESTART_SOCKET_DIR:-/run/user/$(id -u)/omp-discord-bot}"
SOCK_DIR="${SOCK_DIR%/}"
TICK_DIR="${OMP_RESTART_TICK_DIR:-$HOME/.local/share/harness-tick}"
RULE="━━━━━━━━━━━━━━━━━━━━"
JOB_CARD="${OMP_RESTART_CARD:-}"
JOB_PANE="${OMP_RESTART_PANE:-${HERDR_PANE_ID:-}}"
MC_CHAN="${OMP_RESTART_MC_CHANNEL:-${MC_CHANNEL:-$(sed -n 's/^MC_CHANNEL="\{0,1\}\([0-9]*\).*/\1/p' "${OMP_KIT_ENV:-$HOME/.config/omp-discord/kit.env}" 2>/dev/null | tail -n 1)}}"

live_short_sha() {
  if [ -r "$BOT_DIR/current/INSTALLED_FROM" ]; then
    local s; s="$(tr -d '\r\n' <"$BOT_DIR/current/INSTALLED_FROM")"
    [ -n "$s" ] && { echo "${s:0:7}"; return 0; }
  fi
  git -C "$GIT_REPO" rev-parse --short HEAD 2>/dev/null || echo "${GATED:0:7}"
}

post_job() {
  # A test that swaps the notice command (OMP_RESTART_NOTIFY) never reaches the live bot unless it sets OMP_RESTART_JOBPOST.
  [ -z "${OMP_RESTART_NOTIFY:-}" ] || [ -n "${OMP_RESTART_JOBPOST:-}" ] || return 1
  [ -n "$JOB_CARD$JOB_PANE" ] && [ -n "$MC_CHAN" ] || return 1
  if [ -n "${OMP_RESTART_JOBPOST:-}" ]; then OMP_RESTART_CARD="$JOB_CARD" OMP_RESTART_PANE="$JOB_PANE" $OMP_RESTART_JOBPOST "$1"; return; fi
  local body; body="$(jq -nc --arg c "$MC_CHAN" --arg t "$1" --arg card "$JOB_CARD" --arg pane "$JOB_PANE" \
    '{channel:$c,text:$t,toJob:true,urgent:true} + (if $card != "" then {card:$card} else {} end) + (if $pane != "" then {pane:$pane} else {} end)')" || return 1
  curl -fsS --max-time 5 -H 'content-type: application/json' -d "$body" "http://127.0.0.1:$PORT/post" 2>/dev/null | jq -e ".ok" >/dev/null 2>&1
}
notify() {
  local t; t="$(printf "%s\n🤖 **Bot restart**\n———————————\n%s\n%s" "$RULE" "$1" "$RULE")"
  post_job "$t" || notify_cmd "$t" || true
}
notify_to() { local c="$1"; shift; OMP_NOTIFY_CHANNEL="$c" notify_cmd "$@" || true; }
waiting_channels() {
  jq -r --argjson p "${2:-false}" "$RUNNABLE"'[runnable($p)[] | (.key // "") | tostring | sub("^(mirror|voice|dm)-"; "") | select(test("^[0-9]+$"))] | unique | .[:5] | .[]' <<<"$1" 2>/dev/null
}
health() { curl -fsS --max-time 3 "http://127.0.0.1:$PORT/health" 2>/dev/null; }
serve_path_synced() {
  local json="$1" path="$2" sock="$3"
  [ -n "$json" ] || return 1
  jq -e --arg p "$path" --arg s "$sock" '
    (.Web // {}) | to_entries | map(select(.key | endswith(":443"))) | length > 0 and any(.[];
      ((.value.Handlers // {})[$p].Proxy // "") as $proxy
      | ($proxy == ("unix:" + $s) or $proxy == ("http+unix://" + $s))
    )
  ' <<<"$json" >/dev/null 2>&1
}
sync_tailscale_serve() {
  # Skip in unit tests that stub OMP_RESTART_NOTIFY without explicitly stubbing OMP_RESTART_TAILSCALE.
  [ -z "${OMP_RESTART_NOTIFY:-}" ] || [ -n "${OMP_RESTART_TAILSCALE:-}" ] || return 0
  local hpost sc_on sd_on serve_json
  hpost="$(health)" || return 0
  sc_on="$(jq -r '.tailscaleServers.shortcut == true' <<<"$hpost" 2>/dev/null || echo false)"
  sd_on="$(jq -r '.tailscaleServers.secretDrop == true' <<<"$hpost" 2>/dev/null || echo false)"
  [ "$sc_on" = "true" ] || [ "$sd_on" = "true" ] || return 0
  command -v "$TAILSCALE_BIN" >/dev/null 2>&1 || return 0
  if ! serve_json="$("$TAILSCALE_BIN" serve status --json 2>/dev/null)"; then
    serve_json="$("$SUDO_BIN" -n "$TAILSCALE_BIN" serve status --json 2>/dev/null || true)"
  fi
  local errs=() pairs=() item path sock err
  [ "$sc_on" = "true" ] && pairs+=("/firstmate:${SOCK_DIR}/shortcut.sock" "/chief:${SOCK_DIR}/shortcut.sock")  # old-name-ok: address of the iPhone Shortcut
  [ "$sd_on" = "true" ] && pairs+=("/secret-drop:${SOCK_DIR}/secret-drop.sock")
  for item in "${pairs[@]}"; do
    path="${item%%:*}"
    sock="${item#*:}"
    if serve_path_synced "$serve_json" "$path" "$sock"; then
      echo "tailscale serve already synced: $path -> unix:${sock}"
      continue
    fi
    if err="$("$SUDO_BIN" -n "$TAILSCALE_BIN" serve --bg --set-path "$path" "unix:${sock}" 2>&1)"; then
      echo "tailscale serve synced: $path -> unix:${sock}"
    else
      err="${err//$'\n'/ }"
      echo "WARN: tailscale serve sync failed for $path -> unix:${sock}: $err" >&2
      errs+=("$path ($err)")
    fi
  done
  if [ "${#errs[@]}" -gt 0 ]; then
    serve_warn="${errs[*]}"
    return 1
  fi
  return 0
}
check_harness_tick_sync() {
  # Skip in unit tests that stub OMP_RESTART_NOTIFY without explicitly stubbing OMP_RESTART_TICK_DIR.
  [ -z "${OMP_RESTART_NOTIFY:-}" ] || [ -n "${OMP_RESTART_TICK_DIR:-}" ] || return 0
  [ -r "$TICK_DIR/current/harness/INSTALLED_FROM" ] || return 0
  [ -r "$BOT_DIR/current/INSTALLED_FROM" ] || return 0
  local live_sha tick_sha tick_label
  live_sha="$(tr -d '\r\n' <"$BOT_DIR/current/INSTALLED_FROM")"
  tick_sha=""
  [ -r "$TICK_DIR/current/bot/INSTALLED_FROM" ] && tick_sha="$(tr -d '\r\n' <"$TICK_DIR/current/bot/INSTALLED_FROM")"
  [ -n "$live_sha" ] || return 0
  if [ "$tick_sha" = "$live_sha" ]; then
    echo "harness-tick synced: $(basename "$(readlink "$TICK_DIR/current" 2>/dev/null || echo current)")"
    return 0
  fi
  tick_label="${tick_sha:0:12}"
  tick_warn="omp-discord-bot-live is at \`${live_sha:0:12}\`, but harness-tick bundle is at \`${tick_label:-missing}\` (mc-tick/autogrind will run stale code)"
  echo "WARN: harness-tick bundle drift: $tick_warn" >&2
  return 1
}
drainfails=0
drain() {
  local on=false err rc; [ "$1" = on ] && on=true
  err="$(curl -fsS --max-time 3 -H 'content-type: application/json' -d "{\"on\":$on,\"ttlSec\":${2:-120}}" "http://127.0.0.1:$PORT/drain" 2>&1 >/dev/null)"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    drainfails=$((drainfails + 1))
    [ "$drainfails" = 1 ] && echo "drain $1 failed: POST /drain (curl exit $rc): ${err%%$'\n'*}"
    return "$rc"
  fi
  [ "$drainfails" -gt 0 ] && echo "POST /drain works again after $drainfails failed call(s) (one count for on and off calls)"
  drainfails=0
  return 0
}
draining=0
undrain() { if [ "$draining" = 1 ]; then drain off; draining=0; fi; }
post_alert() {
  local body; body="$(jq -nc --arg t "$1" '{channel:"omp-alerts",text:$t}')" || return 1
  curl -fsS --max-time 5 -H 'content-type: application/json' -d "$body" "http://127.0.0.1:$PORT/post" >/dev/null 2>&1
}
alert() {
  if [ -n "${OMP_RESTART_ALERT:-}" ]; then $OMP_RESTART_ALERT "$1" || true; return; fi
  post_alert "$1" || notify_cmd "$1" || true
}
busy_summary() {
  jq -r --argjson p "${2:-false}" "$RUNNABLE"'
    def run_ref:
      ((.channelId // "") | if test("^[0-9]{17,20}$") then . else "" end) as $c1
      | ((.key // "") | if test("^[0-9]{17,20}$") then . elif test("^mirror-[0-9]{17,20}$") then sub("^mirror-"; "") else "" end) as $c2
      | (if $c1 != "" then $c1 else $c2 end) as $cid
      | if $cid != "" then
          ((.label // "") | if test("^#[^\\s]+\\s+.+") then sub("^#[^\\s]+"; "<#\($cid)>") else "<#\($cid)>" end)
        else (.label // empty) end;
    [
      ((.running // []) | length | select(. > 0) | "\(.) running job(s)"),
      (runnable($p) | length | select(. > 0) | "\(.) queued job(s)"),
      ((.approvals // 0) | select(. > 0) | "\(.) approved command(s)"),
      ((.finishing // 0) | select(. > 0) | "\(.) reply(ies) still posting"),
      ((.boards // 0) | select(. > 0) | "\(.) queue-message update(s)")
    ] as $parts
    | (if ($parts | length) == 0 then "unknown" else ($parts | join(", ")) end)
    + ((.running // []) | map(run_ref) | .[:3] | if length > 0 then " (running: " + join(", ") + ")" else "" end)' <<<"$1" 2>/dev/null \
    || echo "unknown (/health was not readable)"
}
STATE="${OMP_RESTART_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/omp-discord/restart-pending.json}"
FIXCMD="${OMP_RESTART_FIXCARD:-mc}"
if [ -n "${OMP_RESTART_NOTIFY:-}" ]; then
  [ -n "${OMP_RESTART_STATE:-}" ] || STATE=""
  [ -n "${OMP_RESTART_FIXCARD:-}" ] || FIXCMD=""
fi
keep_state=0
state() {
  [ -n "$STATE" ] || return 0
  mkdir -p "$(dirname "$STATE")" 2>/dev/null
  jq -nc --arg phase "$1" --arg why "$2" --arg sha "${GATED:-}" --argjson round "${OMP_RESTART_REGATE:-0}" \
    --arg next "${3:-}" --arg fix "${4:-}" --arg card "$JOB_CARD" --argjson pid "$$" --arg nk "${5:-giveup}" \
    '{at:(now|todate),phase:$phase,why:$why,sha:$sha,round:$round,pid:$pid}
     + (if $next != "" then {next:($next|tonumber),nextKind:$nk} else {} end)
     + (if $fix != "" then {fix:$fix} else {} end) + (if $card != "" then {card:$card} else {} end)' \
    >"$STATE.tmp" 2>/dev/null && mv -f "$STATE.tmp" "$STATE"
}
fix_words() {
  if [ -n "$1" ]; then echo "Fixing it: fix card \`$1\` opened; its job merges the fix and re-queues the restart."
  else echo "Fixing it: the job that queued this restart fixes it and re-queues the restart."; fi
}
clear_state() { [ "$keep_state" = 1 ] || [ -z "$STATE" ] || rm -f "$STATE"; }
# The waiter is no job pane: with the HERDR_PANE_ID of the job that queued it, `mc add` refuses the card (fix on the spot).
# `mc get` prints null and exits 0 for an unknown card, so only its id proves that the card exists.
open_fix() {
  [ -n "$FIXCMD" ] || return 0
  local id="restart-fix-${GATED:0:7}"
  env -u HERDR_PANE_ID $FIXCMD add "$id" planned discord "Fix bot restart checks at ${GATED:0:7}: $1" -- \
    "Repo: ~/Github/tools/omp-discord-bot. restart-when-idle.sh skipped the restart: $1. Fix it on main, push origin main, then queue ~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh again." >/dev/null 2>&1 || true
  env -u HERDR_PANE_ID $FIXCMD field "$id" priority p1 >/dev/null 2>&1 || true
  $FIXCMD get "$id" 2>/dev/null | jq -e --arg id "$id" '.id == $id' >/dev/null 2>&1 && echo "$id"
}
save_request() {
  local f; f="$REQ_DIR/$(date +%s%N)-$$.json"
  mkdir -p -m 700 "$REQ_DIR" \
    && jq -nc --arg sha "$GATED" --arg timeout "$1" --arg card "$JOB_CARD" --arg pane "$JOB_PANE" \
      '{sha:$sha,timeout:$timeout,card:$card,pane:$pane}' >"$f.tmp" \
    && mv "$f.tmp" "$f"
}
# Take a saved request: its card and pane become the ones of this run. Fails when another waiter took it first.
take_request() {
  JOB_CARD="$(jq -r '.card // empty' "$1" 2>/dev/null)"
  JOB_PANE="$(jq -r '.pane // empty' "$1" 2>/dev/null)"
  REQ_TIMEOUT="$(jq -r '.timeout // empty | select(test("^[0-9]+$"))' "$1" 2>/dev/null)"
  rm "$1" 2>/dev/null
}
in_commit() { git -C "$GIT_REPO" merge-base --is-ancestor "$1" "$2" 2>/dev/null; } # $2 is $1 or contains it
live_sha() { [ ! -r "$BOT_DIR/current/INSTALLED_FROM" ] || tr -d '\r\n' <"$BOT_DIR/current/INSTALLED_FROM"; }
# Start the newest saved request that the bot does not run yet. Each start uses one file; the next waiter handles the rest.
# $1 = exit code of the waiter that ends, or "late": this run's own request found the lock free at its second try.
# Call it without the lock.
start_next() {
  local rc=$1 live="" f sha pick="" pick_sha="" why="" reload=0 drop fetched="" script="$SELF_PATH"
  # The MR of a saved commit can be merged a moment ago, and the local origin/main is old: fetch once. This can take
  # 100 s, and another waiter can restart the bot in that time, so the live commit is read after it.
  for f in "$REQ_DIR"/*.json; do
    sha="$(jq -r '.sha // empty' "$f" 2>/dev/null)"
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && git -C "$GIT_REPO" cat-file -e "$sha^{commit}" 2>/dev/null || continue
    in_commit "$sha" "$MAINREF" && continue
    fetch_main && fetched=yes || fetched=failed
    break
  done
  live="$(live_sha)"
  [ -n "$live" ] || { [ "$rc" = 0 ] && live="$GATED"; }
  case $rc in
    0 | late) ;;
    1) why="failed its health check and was rolled back" ;;
    2) why="failed and the bot is down" ;;
    3) why="was refused by the restart checks" reload=1 ;;
    4) why="was dropped because the bot stayed busy" reload=1 ;;
    5) reload=1 ;; # the checkout moved: this commit was not tried
    6) why="found no green GitLab pipeline" reload=1 ;;
    *) why="ended with exit code $rc" ;;
  esac # reload=1: the bot did not restart, so a saved reload of the live commit still has to run
  for f in "$REQ_DIR"/*.json; do
    [ -e "$f" ] || continue
    sha="$(jq -r '.sha // empty' "$f" 2>/dev/null)"
    if ! [[ "$sha" =~ ^[0-9a-f]{40}$ ]]; then
      echo "dropped a saved restart request without a full commit hash: $f"
      rm -f "$f"
      continue
    fi
    drop="" # why this request never starts; its job gets a notice
    if ! git -C "$GIT_REPO" cat-file -e "$sha^{commit}" 2>/dev/null; then
      drop="git does not know that commit in \`$GIT_REPO\`"
    elif [ -n "$why" ] && { [ "$sha" = "$GATED" ] || { [ "$rc" = 2 ] && in_commit "$sha" "$GATED"; }; }; then
      drop="it waited behind the restart of \`${GATED:0:7}\`, and that restart $why"
    elif [ -n "$live" ] && in_commit "$sha" "$live" && ! { [ "$sha" = "$live" ] && [ "$reload" = 1 ]; }; then
      echo "dropped the saved restart request for ${sha:0:7}: the bot runs ${live:0:7}, which contains it"
      rm -f "$f"
    elif [ "$rc" = 4 ] && in_commit "$sha" "$GATED"; then
      drop="it waited behind the restart of the newer commit \`${GATED:0:7}\`, and that restart $why"
    elif [ -n "$live" ] && ! in_commit "$live" "$sha" && ! in_commit "$sha" "$MAINREF"; then
      drop="it is not on main and does not contain \`${live:0:7}\`, which the bot runs now"
      [ "$fetched" != failed ] || drop="$drop; origin/main could not be read, so a merge a moment ago is not known"
    elif [ -z "$pick" ] || in_commit "$pick_sha" "$sha"; then
      pick="$f" pick_sha="$sha"
    fi
    if [ -n "$drop" ] && take_request "$f"; then
      echo "dropped the saved restart request for ${sha:0:7}: $drop"
      notify "⚠️ **Restart skipped:** your request for \`${sha:0:7}\` was saved during another restart, but it does not run: $drop."
    fi
  done
  [ -n "$pick" ] && take_request "$pick" || return 0
  # The restart may have changed the release: use the script of the live one.
  if [[ "$SELF_ROOT" == "$(readlink -f "$BOT_DIR")/releases/"* ]] && [ -x "$BOT_DIR/current/scripts/restart-when-idle.sh" ]; then
    script="$BOT_DIR/current/scripts/restart-when-idle.sh"
  fi
  echo "starting the saved restart request for ${pick_sha:0:7} (card ${JOB_CARD:-none})"
  exec env -u HERDR_PANE_ID -u OMP_RESTART_HEAD OMP_RESTART_SAVED=1 OMP_RESTART_CARD="$JOB_CARD" OMP_RESTART_PANE="$JOB_PANE" OMP_RESTART_REGATE=0 OMP_RESTART_DIRTY=0 \
    "$script" "$pick_sha" ${REQ_TIMEOUT:+"$REQ_TIMEOUT"}
}
# Every normal end of a waiter. The lock is freed BEFORE the saved requests are read: a request that found the lock taken
# is already on disk then, so none is lost. A signal skips this: an operator who stops the waiter gets no new restart.
finish() {
  trap - EXIT
  undrain; clear_state
  rm -f "$LOCK.pid" # from here on this run lists the saved requests once: a later request must not count on it
  exec 9>&-
  start_next "$1"
  exit "$1"
}

regate_if_moved() {
  local now why=$1 n=${OMP_RESTART_REGATE:-0}
  shift
  now="$(head_rev)"
  [ "$now" != "$GATED" ] && [ "$n" -lt 5 ] && git -C "$GIT_REPO" merge-base --is-ancestor "$now" "$MAINREF" 2>/dev/null || return 0
  undrain
  for o in ${opened[@]+"${opened[@]}"}; do [ -n "${o#*:}" ] && notify_to "${o%%:*}" --delete "${o#*:}" >/dev/null; done
  echo "HEAD moved from ${GATED:0:7} to ${now:0:7} ($why); checking the new HEAD (round $((n + 1)) of 5)"
  exec env OMP_RESTART_REGATE=$((n + 1)) "$SELF_PATH" "$@"
}
# GitLab cancels the waiting pipeline of a main commit when a newer one is pushed (card restart-fix-e859253). The older
# commit then never gets a green pipeline, although nothing is wrong with it: go on with the newest main commit, which
# contains it and gets its own CI check. The head of a merged MR can have an MR pipeline only (card
# ci-one-test-run-per-mr); the same step goes on with main there. Returns when there is no newer main commit (canceled by
# hand) or for a branch commit. $BAD_FILE holds the commits that broke the bot (rolled back, or down); a follow never
# installs one of them again.
BAD_FILE="$LOCK.bad"
MR_ONLY="pipeline none (only an MR pipeline)" # text of ci-green.sh
note_result() { # $1 = exit code of safe-restart.sh for $GATED; a good restart clears each bad commit that it contains
  local sha keep=""
  if [ "$1" = 0 ]; then
    [ -e "$BAD_FILE" ] || return 0
    while read -r sha; do in_commit "$sha" "$GATED" || keep+="$sha"$'\n'; done <"$BAD_FILE"
    printf '%s' "$keep" >"$BAD_FILE"
  elif [ "$1" = 1 ] || [ "$1" = 2 ]; then
    grep -qxF "$GATED" "$BAD_FILE" 2>/dev/null || echo "$GATED" >>"$BAD_FILE"
  fi
}
fetch_main() {
  local i
  for i in 1 2 3; do
    [ "$i" = 1 ] || $SLEEP 5 9>&-
    timeout 30 git -C "$GIT_REPO" fetch -q origin main </dev/null >/dev/null 2>&1 9>&- && return 0
  done
  return 1
}
follow_main_if_no_own_result() {
  local now fetched=0 told
  case "$why" in
    *"pipeline canceled") told="GitLab canceled the pipeline of \`${GATED:0:7}\` for the newer" ;;
    *"$MR_ONLY") told="\`${GATED:0:7}\` has only an MR pipeline, and the newer main commit is" ;;
    *) return 0 ;;
  esac
  fetch_main && fetched=1
  now="$(git -C "$GIT_REPO" rev-parse --verify --quiet "$MAINREF^{commit}")" || now="$GATED"
  if [ "$now" = "$GATED" ] || ! in_commit "$GATED" "$now"; then
    [ "$fetched" = 1 ] || why="$why; origin/main could not be read, so a newer main commit is not known"
    return 0
  fi
  go_on_with_main "$now" "${GATED:0:7} has no CI result of its own (${why##*: })" "$told" "${2:-}"
}
go_on_with_main() { # $1 = main commit, $2 = reason for the log, $3 = reason for the notice, $4 = timeout of the request
  local now=$1
  if grep -qxF "$now" "$BAD_FILE" 2>/dev/null; then
    echo "$2, and the newer main commit ${now:0:7} broke the bot before; not trying it again"
    notify "⚠️ **Restart skipped:** $3 \`${now:0:7}\`, and the restart of \`${now:0:7}\` failed before, so it does not run again. The next good restart of main includes your commit."
    finish 6
  fi
  echo "$2; going on with the newer main commit ${now:0:7}, which contains it"
  exec env -u OMP_RESTART_HEAD "$SELF_PATH" "$now" ${4:+"$4"}
}
# The head of a merged MR can have its own green pipeline and still lack main commits that the bot runs now. Its restart
# would take the bot back: go on with the newest main commit, which contains that head and all main code of the bot.
# A commit that the live one contains (a rollback by hand) and a branch commit that is not merged stay as requested.
# To go back to a main commit that the live one does not contain, use bot-install --rollback.
keep_live_code() {
  local live now shared
  live="$(live_sha)"
  [ -n "$live" ] && ! in_commit "$live" "$GATED" && ! in_commit "$GATED" "$live" || return 0
  fetch_main # when it fails, the local origin/main decides
  in_commit "$GATED" "$MAINREF" || return 0
  shared="" # main code that the bot runs and that this commit lacks (git can find more than one merge base)
  for now in $(git -C "$GIT_REPO" merge-base --all "$live" "$MAINREF" 2>/dev/null); do in_commit "$now" "$GATED" || shared="$now"; done
  [ -n "$shared" ] || return 0
  now="$(git -C "$GIT_REPO" rev-parse --verify --quiet "$MAINREF^{commit}")" || return 0
  go_on_with_main "$now" "${GATED:0:7} does not contain main commit ${shared:0:7}, which the bot runs now" \
    "\`${GATED:0:7}\` does not contain main commit \`${shared:0:7}\`, which the bot runs now. Main contains both, and its newest commit is" "${2:-}"
}
opened=()

# 1. CI FIRST (card host-code-ci-gate): verify exact commit has a green GitLab pipeline before running anything else.
resolve_default_ref() {
  [ "$REV_EXPLICIT" = 0 ] && [ -z "${OMP_RESTART_HEAD:-}" ] || return 0
  local cur_branch main_sha head_sha head_on_mainref=0 head_behind_main=0
  cur_branch="$(git -C "$GIT_REPO" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
  [ -n "$cur_branch" ] && [ "$cur_branch" != "main" ] || return 0
  main_sha="$(git -C "$GIT_REPO" rev-parse --verify "refs/heads/main^{commit}" 2>/dev/null || true)"
  [ -n "$main_sha" ] || return 0
  git -C "$GIT_REPO" merge-base --is-ancestor "$main_sha" "$MAINREF" 2>/dev/null || return 0
  head_sha="$(git -C "$GIT_REPO" rev-parse --verify "HEAD^{commit}" 2>/dev/null || true)"
  if [ -n "$head_sha" ]; then
    git -C "$GIT_REPO" merge-base --is-ancestor "$head_sha" "$MAINREF" 2>/dev/null || head_on_mainref=$?
    if [ "$head_sha" != "$main_sha" ] && git -C "$GIT_REPO" merge-base --is-ancestor "$head_sha" "$main_sha" 2>/dev/null; then
      head_behind_main=1
    fi
  else
    head_on_mainref=1
  fi
  if [ "$head_on_mainref" -eq 1 ] || [ "$head_behind_main" -eq 1 ]; then
    REV_ARG="refs/heads/main"
    echo "restart-when-idle: checkout is on non-main branch '${cur_branch}'; resolving 'main' (${main_sha:0:7}) instead of HEAD (${head_sha:0:7})" >&2
  fi
}
resolve_default_ref
GATED="$(head_rev)"
if [ -z "$GATED" ]; then
  echo "restart-when-idle: cannot resolve commit for ${REV_ARG} in ${GIT_REPO}" >&2
  exit 1
fi
if ! flock -n 9; then
  if ! save_request "${2:-}"; then
    echo "another restart waiter is active, and the request for ${GATED:0:7} could not be saved in $REQ_DIR" >&2
    notify "⚠️ **Restart skipped:** another restart is active, and your request for \`${GATED:0:7}\` could not be saved in \`$REQ_DIR\`. Queue it again when that restart ends."
    exit 7
  fi
  # A live waiter reads the saved requests after it frees the lock. Without one (safe-restart.sh of a stopped waiter still
  # runs, or a waiter of an older release), wait for the lock and handle them here, by the same rules.
  tries=0
  until flock -n 9; do
    pid="$(cat "$LOCK.pid" 2>/dev/null)" # "$$": this run is a saved request, started by exec from that waiter
    if [ "$pid" != "$$" ] && kill -0 "$pid" 2>/dev/null; then
      echo "another restart waiter is active; it starts the restart of ${GATED:0:7} at its end if the bot does not run that commit yet"
      exit 0
    fi
    tries=$((tries + 1))
    [ "$tries" = 1 ] && echo "the restart lock is taken, but no waiter is alive; waiting up to 10 min for it"
    if [ "$tries" -gt 120 ]; then
      echo "the restart lock $LOCK stayed taken for 10 min without a live waiter" >&2
      notify "⚠️ **Restart skipped:** your request for \`${GATED:0:7}\` waited 10 min for a restart that has no live waiter. The next restart handles it, or queue it again."
      exit 7
    fi
    $SLEEP 5 9>&-
  done
  exec 9>&-
  start_next late
  exit 0
fi
echo "$$" >"$LOCK.pid"
# A signal stops a run of a saved request: save the request again, its job did not stop it.
resave() { [ -z "${OMP_RESTART_SAVED:-}" ] || save_request "$REQ_ARG"; }
REQ_ARG="${2:-}"
trap 'undrain; clear_state; resave' EXIT
anc_rc=0
git -C "$GIT_REPO" merge-base --is-ancestor "$GATED" "$MAINREF" 2>/dev/null || anc_rc=$?
ci_rc=0
if [ "$anc_rc" -eq 1 ]; then
  ci="$(ci_cmd "$GATED" 0 2>&1)" || ci_rc=$?
  probe_why="$(tail -n 1 <<<"$ci")"
  if [ "$ci_rc" -ne 0 ] && [[ "$probe_why" =~ pipeline\ (pending|running|created|preparing|waiting_for_resource|scheduled)$ ]]; then
    state ci "GitLab CI for \`${GATED:0:7}\` running" "$(( $(date +%s) + CI_WAIT ))"
    ci_rc=0
    ci="$(ci_cmd "$GATED" "$CI_WAIT" 2>&1)" || ci_rc=$?
  elif [ "$ci_rc" -ne 0 ] && [[ "$probe_why" == *"$MR_ONLY" ]] && fetch_main && in_commit "$GATED" "$MAINREF"; then
    anc_rc=0 # merged a moment ago: the local origin/main was old
    ci_rc=0
  fi
fi
if [ "$anc_rc" -ne 1 ]; then
  state ci "GitLab CI for \`${GATED:0:7}\` running" "$(( $(date +%s) + CI_WAIT ))"
  ci="$(ci_cmd "$GATED" "$CI_WAIT" 2>&1)" || ci_rc=$?
fi
if [ "$ci_rc" -ne 0 ]; then
  echo "$ci"
  regate_if_moved "CI for the old commit did not pass" "$@"
  why="$(tail -n 1 <<<"$ci")"
  follow_main_if_no_own_result "$@"
  mr_open=0
  if [[ "$why" == *"$MR_ONLY"* ]]; then
    if in_commit "$GATED" "$MAINREF"; then
      why="$why: the commit is on main, but GitLab started no pipeline for main"
    else
      why="$why: merge the MR if it is still open, then queue the restart again"
      mr_open=1 # nothing to fix on main
    fi
  elif [[ "$why" == *"pipeline none"* ]]; then
    git -C "$GIT_REPO" merge-base --is-ancestor "$GATED" "$MAINREF" 2>/dev/null
    [ $? -eq 1 ] && why="$why; \`${GATED:0:7}\` is not on origin/main (never pushed to GitLab, so no pipeline ran): push main, then queue the restart again"
  fi
  fix=""
  [ "$mr_open" = 1 ] || fix="$(open_fix "no green GitLab pipeline: $why")"
  if [ -n "$fix" ]; then keep_state=1; state fix "no green CI at \`${GATED:0:7}\`" "" "$fix"; fi
  notify "⚠️ **Restart skipped:** no green GitLab pipeline for \`${GATED:0:7}\`, so the bot keeps its current code. $why. $(fix_words "$fix")"
  finish 6
fi
echo "$(tail -n 1 <<<"$ci")"
keep_live_code "$@"

# 2. Optional post-CI gate hook (only when explicitly supplied via OMP_RESTART_GATE, e.g. in tests).
if [ -n "$GATE" ]; then
  state gate "restart checks running"
  gate="$($GATE 2>&1)"
  if [ $? -ne 0 ]; then
    echo "$gate"
    regate_if_moved "checks failed during a merge" "$@"
    why="$(tail -n 1 <<<"$gate")"
    fix="$(open_fix "checks failed: $why")"
    if [ -n "$fix" ]; then keep_state=1; state fix "checks failed at \`${GATED:0:7}\`" "" "$fix"; fi
    notify "⚠️ **Restart skipped:** the checks failed, so the bot keeps its current code. $why. $(fix_words "$fix")"
    finish 3
  fi
  echo "$(tail -n 1 <<<"$gate")"
fi

if [ "$DRAIN_AFTER" -le 0 ]; then
  h0="$(health)" || h0=""
  if [ -n "$h0" ] && [ "$(jq -r 'if .voice == true then 1 else 0 end' <<<"$h0" 2>/dev/null)" = 0 ]; then
    drain on 120 && draining=1
  fi
fi
$SLEEP 20 9>&-
waited=0; told=0; down=0; stuck=0; pz=false
while :; do
  if h="$(health)"; then
    down=0
    pz=false; paused && pz=true
    st="$(jq -r --argjson p "$pz" "$RUNNABLE"'[
        (if .voice == true then 1 else 0 end),
        (if ((.running // []) | length) > 0 or (.finishing // 0) > 0 or (.boards // 0) > 0 or (.approvals // 0) > 0 then 1 else 0 end),
        (if (runnable($p) | length) == 0 then 1 else 0 end),
        (if (.drain.draining // .draining // false) == true then 1 else 0 end)
      ] | map(tostring) | join(" ")' <<<"$h" 2>/dev/null)" || st=""
    [ -n "$st" ] || st="0 1 0 0"
    read -r voice busy qempty drainon <<<"$st"
    if [ "$voice" = 1 ]; then w="owner in 🎧 OMP Voice"; else w="bot busy: $(busy_summary "$h" "$pz")"; fi
    if [ "$w" != "${lastw:-}" ]; then
      if [ "$voice" = 1 ]; then state wait "$w"; else state wait "$w" "$(( $(date +%s) + GIVE_UP_AFTER - stuck ))"; fi
      lastw="$w"
    fi
    if [ "$busy" = 0 ] && [ "$voice" = 0 ] && [ "$qempty" = 1 ]; then
      [ "$pz" = true ] && [ "$draining" = 0 ] && drain on 120 && { draining=1; continue; }
      break
    fi
    [ "$busy" = 0 ] && [ "$voice" = 0 ] && [ "$draining" = 1 ] && [ "$drainon" = 1 ] && break
    if [ "$voice" = 0 ]; then
      stuck=$((stuck + 10))
      if [ "$stuck" -ge "$GIVE_UP_AFTER" ]; then
        undrain
        alert "$(printf "%s\n🤖 **Bot restart abandoned**\n———————————\nThe bot stayed busy for %s min, so the pending restart (new code \`%s\`) was dropped instead of killing work. Still busy: %s. New jobs run again. The bot keeps its current code; the next merge queues a new restart.\n%s" \
          "$RULE" "$((GIVE_UP_AFTER / 60))" "${GATED:0:7}" "$(busy_summary "$h" "$pz")" "$RULE")"
        echo "gave up after ${GIVE_UP_AFTER}s busy"
        finish 4
      fi
    fi
    if [ "$voice" = 1 ]; then
      undrain
    elif [ "$waited" -ge "$DRAIN_AFTER" ]; then
      drain on 120 && draining=1
    fi
    if [ "$told" = 0 ] && [ "$waited" -ge "$DRAIN_AFTER" ] && [ "$voice" = 1 ]; then
      notify "🕓 **Bot restart pending** (new code is ready). Waiting because you are in 🎧 OMP Voice; it restarts as soon as you leave."
      told=1
    fi
  else
    down=$((down + 1))
    [ "$down" -ge 18 ] && break
  fi
  $SLEEP 10 9>&-; waited=$((waited + 10))
done
[ "$draining" = 1 ] && drain on 1800
NOW="$(head_rev)"
if [ "$NOW" != "$GATED" ]; then
  undrain
  n=${OMP_RESTART_REGATE:-0}
  if [ "$n" -lt 5 ] && git -C "$GIT_REPO" merge-base --is-ancestor "$NOW" "$MAINREF" 2>/dev/null; then
    echo "HEAD moved from ${GATED:0:7} to ${NOW:0:7} after the gate; checking the new HEAD (round $((n + 1)) of 5)"
    exec env OMP_RESTART_REGATE=$((n + 1)) "$SELF_PATH" "$@"
  fi
  onmain=""
  git -C "$GIT_REPO" merge-base --is-ancestor "$NOW" "$MAINREF" 2>/dev/null || onmain=" \`${NOW:0:7}\` is not on origin/main (unpushed, no CI)."
  alert "$(printf "%s\n🤖 **Bot restart abandoned**\n———————————\nThe checks passed at \`%s\`, but the checkout moved to \`%s\` during the wait. The bot keeps its current code; it never loads an unchecked commit.%s The next merge on main queues a new restart.\n%s" \
    "$RULE" "${GATED:0:7}" "${NOW:0:7}" "$onmain" "$RULE")"
  echo "HEAD moved from ${GATED:0:7} to ${NOW:0:7} after the gate; restart abandoned"
  finish 5
fi
OLD="${GATED:0:7}"
PAUSED_RUNS="Work is ⏸️ paused: your waiting message runs after ▶️ Resume"
pn=false; paused && pn=true
chans="$(waiting_channels "${h:-}" "$pn")"
when="Your waiting message runs after the restart"; [ "$pn" = true ] && when="$PAUSED_RUNS"
opened=()
for c in $chans; do
  id="$(notify_to "$c" "$(printf "%s\n🤖 **Bot restart**\n———————————\n%s\n%s" "$RULE" "🔄 **Restarting the bot now** (loading \`$OLD\`). $when; please wait for ✅ before you send more." "$RULE")" | sed -n 's/^posted //p')"
  opened+=("$c:$id")
done
state restarting "restarting now"
START=$(date +%s)
out="$(OMP_RESTART_REPO="$GIT_REPO" "$SAFE" "$GATED" "${2:-60}" 2>&1)"; rc=$?
note_result "$rc"
case $rc in 0 | 1 | 2) unset OMP_RESTART_SAVED ;; esac # this commit had its restart: a signal does not save it again
echo "$out"
secs=$(( $(date +%s) - START ))
[ "$rc" = 3 ] && regate_if_moved "a merge landed during the restart checks" "$@"
skipwhy="$(grep -m1 'NOT RESTARTED' <<<"$out" | sed 's/^NOT RESTARTED: //')"
if [ "$rc" = 3 ] && [[ "$skipwhy" == *"uncommitted changes"* ]] && [ "${OMP_RESTART_DIRTY:-0}" -lt 1 ]; then
  undrain
  for o in ${opened[@]+"${opened[@]}"}; do [ -n "${o#*:}" ] && notify_to "${o%%:*}" --delete "${o#*:}" >/dev/null; done
  state wait "checkout has another job's uncommitted edit" "$(( $(date +%s) + 60 ))" "" check
  echo "uncommitted changes in the checkout could not be stashed; checking again in 60 s (one retry)"
  $SLEEP 60 9>&-
  exec env OMP_RESTART_DIRTY=1 "$SELF_PATH" "$@"
fi
stashnote="$(grep -m1 -E '^STASH (RESTORED|KEPT)' <<<"$out")"
if [ "$rc" = 3 ]; then
  fix="$(open_fix "safe-restart refused: $skipwhy")"
  if [ -n "$fix" ]; then keep_state=1; state fix "safe-restart refused at \`${GATED:0:7}\`" "" "$fix"; fi
fi
serve_warn=""
tick_warn=""
if [ "$rc" = 0 ]; then
  sync_tailscale_serve || true
  check_harness_tick_sync || true
fi
donewhen="Your waiting message runs now."; paused && donewhen="$PAUSED_RUNS."
case $rc in
  0) draining=0; msg="✅ **Restart done** in ${secs}s. The bot is running \`$(live_short_sha)\`. $donewhen" ;;
  1) draining=0; msg="⚠️ **Restart failed; rolled back to the previous release (the bad commit is still on main).** The bot is back up at \`$(live_short_sha)\` with trusted mode off. $(fix_words "$(open_fix "new code failed its health check after the restart; release rolled back, bad commit is still on main")")" ;;
  3) msg="⚠️ **Restart skipped:** the checks failed, so the bot keeps its current code. $skipwhy. $(fix_words "${fix:-}")" ;;
  *) draining=0; msg="❌ **Restart failed and the bot is still down.** The self-healing harness picks up the down unit within 2 min (one retry, then a fix card)." ;;
esac
for o in ${opened[@]+"${opened[@]}"}; do
  c="${o%%:*}"; id="${o#*:}"
  [ "$rc" = 0 ] && [ -n "$id" ] && notify_to "${o%%:*}" --delete "$id" >/dev/null
  notify_to "$c" "$(printf "%s\n🤖 **Bot restart**\n———————————\n%s\n%s" "$RULE" "$msg" "$RULE")" >/dev/null
done
[ "$rc" = 0 ] || notify "$msg"
if [ -n "$serve_warn" ]; then
  notify "⚠️ **Tailscale serve sync failed after restart:** $serve_warn"
fi
if [ -n "$tick_warn" ]; then
  notify "⚠️ **harness-tick bundle drift after restart:** $tick_warn"
fi
if [[ "$stashnote" == "STASH KEPT"* ]]; then
  notify "⚠️ **Uncommitted edit parked:** ${stashnote#STASH KEPT: }. $(fix_words "$(open_fix "restart stash not restored: ${stashnote#STASH KEPT: }")")"
fi
finish $rc
