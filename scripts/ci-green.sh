#!/usr/bin/env bash
# Deploy rule (owner 2026-10-19): the bot loads only a commit with a green GitLab pipeline.
# Usage: scripts/ci-green.sh <sha> [wait-seconds=0]
# Exit 0 = a pipeline for this exact SHA succeeded. Exit 1 = its newest pipeline failed or was canceled.
# MR pipelines (source merge_request_event) do not count: they also hold MR-only checks such as the review line
# (card safo-review-sha-ci-mr), so their result must not make a SHA green or red here; the branch pipeline decides.
# Exit 2 = no finished pipeline (none, pending or running) within the wait, or GitLab was not readable.
# A push to a branch with an open MR gets an MR pipeline only (card ci-one-test-run-per-mr). For such a SHA the wait ends
# after MR_ONLY_WAIT with "pipeline none (only an MR pipeline)": the commit on main that contains it has its own pipeline.
# The last output line says which (for the Discord notice). The token is never printed.
# Test hooks: OMP_GITLAB_API (API base), OMP_GITLAB_TOKEN_FILE, OMP_GITLAB_PROJECT, OMP_CI_POLL (seconds), OMP_CI_SLEEP.
set -uo pipefail
SHA="${1:?usage: ci-green.sh <sha> [wait-seconds]}"
# GitLab ?sha= needs the full SHA: a short rev returned "pipeline none" (card bot-author-verify).
SELF_ROOT="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"
GIT_DIR="$SELF_ROOT"
if ! git -C "$GIT_DIR" rev-parse --git-dir >/dev/null 2>&1 && [ -r "$SELF_ROOT/INSTALLED_REPO" ]; then GIT_DIR="$(tr -d '\r\n' <"$SELF_ROOT/INSTALLED_REPO")"; fi
SHA="$(git -C "$GIT_DIR" rev-parse --verify --quiet "$SHA^{commit}" 2>/dev/null || echo "$SHA")"
WAIT="${2:-0}"
API="${OMP_GITLAB_API:-http://127.0.0.1:8080/api/v4}"
TOKFILE="${OMP_GITLAB_TOKEN_FILE:-$HOME/.config/gitlab-rig/token}"
PROJECT="${OMP_GITLAB_PROJECT:-owner%2Fomp-discord-bot}"
POLL="${OMP_CI_POLL:-20}"
SLEEP="${OMP_CI_SLEEP:-sleep}"
MR_ONLY_WAIT=300 # a fast-forward push of an MR head to main gets its branch pipeline within this time
short="${SHA:0:7}"
[ -r "$TOKFILE" ] || { echo "CI UNKNOWN at $short: GitLab token file is not readable"; exit 2; }

# Prints the status of the newest pipeline for SHA ("none" when there is none, "mr-only" when there are only MR
# pipelines). Fails when GitLab is not readable.
status() {
  local body
  body="$(curl -fsS --max-time 10 -H "PRIVATE-TOKEN: $(cat "$TOKFILE")" \
    "$API/projects/$PROJECT/pipelines?sha=$SHA&order_by=id&sort=desc&per_page=100" 2>/dev/null)" || return 1
  # MR-only pipelines are dropped first (see the header); per_page=100 keeps branch pipelines in the window when a SHA
  # has many MR pipelines. Then any success counts (a retried pipeline may succeed after an older failure); else the
  # newest status.
  jq -r 'length as $all | map(select(.source != "merge_request_event")) | if length == 0 then (if $all > 0 then "mr-only" else "none" end) elif any(.[]; .status == "success") then "success" else .[0].status end' <<<"$body" 2>/dev/null
}

waited=0 mr_only=0
while :; do
  st="$(status)" || st="unreadable"
  [ -n "$st" ] || st="unreadable"
  case "$st" in
    success) echo "CI GREEN at $short"; exit 0 ;;
    failed|canceled|skipped) echo "CI FAILED at $short: pipeline $st"; exit 1 ;;
    mr-only) st="none (only an MR pipeline)"; [ "$mr_only" -lt "$MR_ONLY_WAIT" ] || WAIT=0; mr_only=$((mr_only + POLL)) ;;
    *) mr_only=0 ;;
  esac
  if [ "$waited" -ge "$WAIT" ]; then
    echo "CI NOT GREEN at $short: pipeline $st"
    exit 2
  fi
  $SLEEP "$POLL"; waited=$((waited + POLL))
done
