#!/usr/bin/env bash
# kit/install.sh: install the FIRSTMATE kit (bin links, dashboard files, systemd user units) for this user.
# Idempotent: run it again at any time. It never overwrites tracker data, and it keeps an existing file that differs
# from the kit copy unless you give --force (then it saves the old file as <name>.bak-kit-<time> first).
#
# Usage: kit/install.sh [--dry-run] [--prefix DIR] [--enable] [--force] [--fixtures] [--check]
#   --dry-run   print what it would do; write nothing (except under /tmp).
#   --prefix    folder for the command links (default: $HOME/.local/bin).
#   --enable    also run `systemctl --user daemon-reload` and enable + start the kit timers, path units and
#               services (skips the units named in KIT_SKIP_UNITS). Not done without --enable.
#   --force     replace files that differ from the kit copy (old file saved as .bak-kit-<time>).
#   --fixtures  when FM_DIR has no tracker data yet, start with the example cards (kit/dashboard/fixtures).
#   --check     write nothing; exit 1 when an installed command differs from kit/bin, a dashboard web asset
#               in FM_DIR differs from kit/dashboard/web, FM_DIR/build-running.py / build-index.py is not a
#               live symlink to kit/dashboard, or an OMP extension in EXT_DIR is missing/symlinked/drifted.
# Settings: $OMP_KIT_ENV, else ~/.config/omp-discord/kit.env (created from kit/kit.env.example when missing).
# Works with a scratch HOME (HOME=/tmp/x kit/install.sh): then it never calls systemctl.
set -euo pipefail

DRY=0; ENABLE=0; FORCE=0; FIXTURES=0; CHECK=0; PREFIX=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --enable) ENABLE=1 ;;
    --force) FORCE=1 ;;
    --fixtures) FIXTURES=1 ;;
    --check) CHECK=1 ;;
    --prefix) [ $# -ge 2 ] || { echo "--prefix needs a folder" >&2; exit 2; }; PREFIX=$2; shift ;;
    --prefix=*) PREFIX=${1#--prefix=} ;;
    -h|--help) sed -n '2,17p' "$0"; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

KIT=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
REPO_DEFAULT=$(dirname "$KIT")
STAMP=$(date +%Y%m%d-%H%M%S)

say() { printf '%s\n' "$*"; }
act() { if [ $DRY = 1 ]; then say "DRY  $*"; else say "do   $*"; fi; }

# Only paths under /tmp may be written in dry-run mode.
writable() {
  [ $DRY = 0 ] && return 0
  case "$1" in /tmp/*) return 0 ;; *) return 1 ;; esac
}
run() { # run a command that changes files (skipped in dry-run mode)
  if [ $DRY = 1 ]; then return 0; fi
  "$@"
}

# ---------- settings ----------
ENV_FILE="${OMP_KIT_ENV:-$HOME/.config/omp-discord/kit.env}"
if [ ! -e "$ENV_FILE" ] && [ $CHECK = 0 ]; then
  act "create $ENV_FILE from kit/kit.env.example (edit it to set your values)"
  run mkdir -p "$(dirname "$ENV_FILE")"
  run install -m 600 "$KIT/kit.env.example" "$ENV_FILE"
fi
kit_env() { # KEY=VALUE lines; a variable that is already set in the environment wins
  local f=$1 line k
  [ -r "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"; line="${line#export }"
    case "$line" in ''|'#'*) continue ;; esac
    k="${line%%=*}"
    [[ "$k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    [ -n "${!k+x}" ] && continue
    eval "export $line"
  done < "$f"
}
if [ -r "$ENV_FILE" ]; then kit_env "$ENV_FILE"; else kit_env "$KIT/kit.env.example"; fi

OMP_BOT_REPO="${OMP_BOT_REPO:-$REPO_DEFAULT}"
REPORTS_WEB_DIR="${REPORTS_WEB_DIR:-$HOME/.local/share/omp-discord/reports-web}"
FM_DIR="${FM_DIR:-$REPORTS_WEB_DIR/firstmate}"
BIN_DIR="${PREFIX:-$HOME/.local/bin}"
UNIT_DIR="$HOME/.config/systemd/user"
EXT_DIR="${OMP_EXTENSIONS_DIR:-$HOME/.omp/agent/extensions}"
# bun for the reminders units: a stable path (not a version folder), so upgrades do not break the units.
if [ -x "$HOME/.bun/bin/bun" ]; then BUN_BIN="$HOME/.bun/bin/bun"
elif [ -x "$HOME/.local/share/mise/shims/bun" ]; then BUN_BIN="$HOME/.local/share/mise/shims/bun"
else BUN_BIN="$(command -v bun || echo "$HOME/.bun/bin/bun")"; fi
KIT_SKIP_UNITS="${KIT_SKIP_UNITS:-}"

# Card host-code-ci-gate & unit-firstmate-tests-fix: locate the CI-gated installed release when present so
# installs never revert ~/.local/bin or FM_DIR dashboard assets to a mutable checkout, and --check from an
# immutable release serializes on .install.lock against concurrent bot-install runs.
if [ -n "${BOT_INSTALL_DIR:-}" ]; then
  LIVE_ROOT="$BOT_INSTALL_DIR"
elif [ -f "$REPO_DEFAULT/INSTALLED_FROM" ] && [ "$(basename "$(dirname "$REPO_DEFAULT")")" = "releases" ]; then
  LIVE_ROOT="$(dirname "$(dirname "$REPO_DEFAULT")")"
else
  LIVE_ROOT="$HOME/.local/share/omp-discord-bot-live"
fi
LIVE_RELEASE="$LIVE_ROOT/current"
if [ -f "$LIVE_RELEASE/INSTALLED_FROM" ] && [ -d "$LIVE_RELEASE/kit/bin" ]; then
  CMD_ROOT="$LIVE_RELEASE"
elif [ -f "$REPO_DEFAULT/INSTALLED_FROM" ]; then
  CMD_ROOT="$REPO_DEFAULT"
else
  CMD_ROOT=""
fi
CMD_KIT="${CMD_ROOT:+$CMD_ROOT/kit}"
CMD_KIT="${CMD_KIT:-$KIT}"
CMD_SCRIPTS="${CMD_ROOT:-$OMP_BOT_REPO}"

CHECK_KIT="$KIT"
if [ $CHECK = 1 ] && [ -f "$REPO_DEFAULT/INSTALLED_FROM" ] && { [ -e "$LIVE_RELEASE" ] || [ -L "$LIVE_RELEASE" ]; }; then
  LOCK_FILE="${BOT_INSTALL_LOCK:-$LIVE_ROOT/.install.lock}"
  LOCK_WAIT="${BOT_INSTALL_LOCK_WAIT:-60}"
  case "$LOCK_WAIT" in
    ''|*[!0-9]*) LOCK_WAIT=60 ;;
  esac
  if command -v flock >/dev/null 2>&1; then
    if [ -r "$LOCK_FILE" ]; then
      exec 8<"$LOCK_FILE"
      if ! flock -s -w "$LOCK_WAIT" 8; then
        echo "kit/install.sh --check: install lock $LOCK_FILE busy for more than ${LOCK_WAIT}s" >&2
        exit 1
      fi
    elif [ -w "$(dirname "$LOCK_FILE")" ]; then
      exec 8>>"$LOCK_FILE"
      if ! flock -s -w "$LOCK_WAIT" 8; then
        echo "kit/install.sh --check: install lock $LOCK_FILE busy for more than ${LOCK_WAIT}s" >&2
        exit 1
      fi
    fi
  fi
  if [ -f "$LIVE_RELEASE/INSTALLED_FROM" ] && [ -d "$LIVE_RELEASE/kit" ]; then
    CHECK_KIT=$(cd "$(readlink -f "$LIVE_RELEASE/kit")" && pwd)
  fi
fi

if [ $CHECK = 1 ]; then say "kit      $CHECK_KIT"; else say "kit      $KIT"; fi
say "settings $ENV_FILE"
say "bin      $BIN_DIR"
say "FM_DIR   $FM_DIR"
say "web      $REPORTS_WEB_DIR"
say "units    $UNIT_DIR"
say "ext      $EXT_DIR"
[ $DRY = 1 ] && say "(dry run: nothing is written outside /tmp)"

# Copy SRC to DST atomically as a regular file. Missing: copy. Same regular file: nothing.
# Identical symlink: replace cleanly with a regular file (bwrap safety). Different: keep (or replace with --force).
place() {
  local src=$1 dst=$2 mode=${3:-644} tmp
  if [ -f "$dst" ] && [ ! -L "$dst" ] && cmp -s "$src" "$dst"; then
    say "ok   $dst"
  elif [ -L "$dst" ] && cmp -s "$src" "$dst"; then
    act "replace symlink $dst with regular file"
    if writable "$dst"; then
      run mkdir -p "$(dirname "$dst")"
      tmp="$(dirname "$dst")/.$(basename "$dst").tmp.$$"
      run install -m "$mode" "$src" "$tmp"
      run mv -T "$tmp" "$dst"
    fi
  elif { [ -e "$dst" ] || [ -L "$dst" ]; } && [ $FORCE = 0 ]; then
    say "keep $dst (differs from the kit copy; --force replaces it)"
  else
    if [ -e "$dst" ] || [ -L "$dst" ]; then
      act "back up $dst -> $dst.bak-kit-$STAMP"
      if writable "$dst"; then
        run cp -pL "$dst" "$dst.bak-kit-$STAMP" 2>/dev/null || run cp -P "$dst" "$dst.bak-kit-$STAMP"
      fi
    fi
    act "install $dst"
    if writable "$dst"; then
      run mkdir -p "$(dirname "$dst")"
      tmp="$(dirname "$dst")/.$(basename "$dst").tmp.$$"
      run install -m "$mode" "$src" "$tmp"
      run mv -T "$tmp" "$dst"
    fi
  fi
}

# Symlink DST -> SRC. Same link: nothing. Identical plain file (CMD_KIT copy): replace with the link.
# Any other file/link: keep (or replace with --force, after a backup). Card pm-240-review.
link() {
  local src=$1 dst=$2 dst_raw
  dst_raw=$(readlink "$dst" 2>/dev/null || true)
  if [ -L "$dst" ] && [ "$(readlink -f "$dst" 2>/dev/null || true)" = "$(readlink -f "$src" 2>/dev/null || true)" ] && { [ -z "${LIVE_RELEASE:-}" ] || [[ "$src" != "$LIVE_RELEASE/"* ]] || [ "$dst_raw" = "$src" ]; }; then
    say "ok   $dst"
  elif [ "$CMD_KIT" != "$KIT" ] && [ -f "$dst" ] && [ ! -L "$dst" ] && cmp -s "$src" "$dst"; then
    # Identical plain file in FM_DIR or BIN_DIR next to an installed release: plain install replaces it, so --check
    # and install agree (PR #240 review). Only for CMD_KIT copies: installing from the kit source itself never
    # replaces its own files, so a plain file that names the kit only as a fallback stays a no-op.
    say "replace $dst (identical plain file) with a link to the kit"
    run mv "$dst" "$dst.bak-kit-$STAMP"
    act "link $dst -> $src"
    if writable "$dst"; then run mkdir -p "$(dirname "$dst")"; run ln -s "$src" "$dst"; fi
  elif { [ -e "$dst" ] || [ -L "$dst" ]; } && [ $FORCE = 0 ]; then
    say "keep $dst (not a link to the kit; --force replaces it)"
  else
    if [ -e "$dst" ] || [ -L "$dst" ]; then act "back up $dst -> $dst.bak-kit-$STAMP"; if writable "$dst"; then run mv "$dst" "$dst.bak-kit-$STAMP"; fi; fi
    act "link $dst -> $src"
    if writable "$dst"; then run mkdir -p "$(dirname "$dst")"; run ln -s "$src" "$dst"; fi
  fi
}

# ---------- 0. drift check (--check) ----------
if [ $CHECK = 1 ]; then
  drift=0
  for f in "$CHECK_KIT"/bin/*; do
    [ -f "$f" ] && [ -x "$f" ] || continue
    dst="$BIN_DIR/$(basename "$f")"
    [ -e "$dst" ] || continue  # not installed on this host: nothing runs it
    if cmp -s "$f" "$dst"; then
      [ -L "$dst" ] || say "copy $dst (same content; the next kit/install.sh run replaces it with a link)"
    else
      echo "DRIFT $dst differs from $f (commit host-only changes into kit/bin, then kit/install.sh --force)" >&2; drift=1
    fi
  done
  for f in "$CHECK_KIT"/dashboard/web/*; do
    [ -f "$f" ] || continue
    dst="$FM_DIR/$(basename "$f")"
    [ -e "$dst" ] || continue  # dashboard not installed on this host
    if ! cmp -s "$f" "$dst"; then
      echo "DRIFT $dst differs from $f (reconcile into kit/dashboard/web, then bot-install or kit/install.sh --force)" >&2; drift=1
    fi
  done
  for script in build-running.py build-index.py; do
    f="$CHECK_KIT/dashboard/$script"
    [ -f "$f" ] || continue
    dst="$FM_DIR/$script"
    [ -e "$dst" ] || [ -L "$dst" ] || continue  # dashboard runner not installed in FM_DIR
    if [ ! -L "$dst" ]; then
      echo "DRIFT $dst is a plain file instead of a symlink to $f (run bot-install or kit/install.sh --force)" >&2; drift=1
    elif [ ! -f "$dst" ]; then
      echo "DRIFT $dst is a dangling or non-file symlink (expected $f; run bot-install or kit/install.sh --force)" >&2; drift=1
    else
      dst_real=$(readlink -f "$dst" 2>/dev/null || true)
      src_real=$(readlink -f "$f" 2>/dev/null || true)
      dst_raw=$(readlink "$dst" 2>/dev/null || true)
      live_real=""
      if [ -f "$LIVE_RELEASE/INSTALLED_FROM" ] && [ -f "$LIVE_RELEASE/kit/dashboard/$script" ]; then
        live_real=$(readlink -f "$LIVE_RELEASE/kit/dashboard/$script" 2>/dev/null || true)
      fi
      if [ -z "$dst_real" ] || [ -z "$src_real" ]; then
        echo "DRIFT $dst could not resolve symlink target (expected $f; run bot-install or kit/install.sh --force)" >&2; drift=1
      elif [ -n "$live_real" ]; then
        if [ "$dst_real" != "$live_real" ]; then
          echo "DRIFT $dst points to $dst_real instead of live release $live_real (run bot-install or kit/install.sh --force)" >&2; drift=1
        elif [ "$dst_raw" != "$LIVE_RELEASE/kit/dashboard/$script" ]; then
          echo "DRIFT $dst is pinned to $dst_raw instead of $LIVE_RELEASE/kit/dashboard/$script (run bot-install or kit/install.sh --force)" >&2; drift=1
        elif [ "$dst_real" != "$src_real" ] && ! cmp -s "$f" "$dst"; then
          echo "DRIFT $dst (live release $dst_real) differs from $f (commit and deploy via bot-install)" >&2; drift=1
        fi
      elif [ "$dst_real" != "$src_real" ]; then
        echo "DRIFT $dst points to $dst_real instead of $src_real (run bot-install or kit/install.sh --force)" >&2; drift=1
      fi
    fi
  done
  if [ -d "$EXT_DIR" ] && [ -d "$CHECK_KIT/omp-extensions" ]; then
    for f in "$CHECK_KIT"/omp-extensions/*.ts; do
      [ -f "$f" ] || continue
      dst="$EXT_DIR/$(basename "$f")"
      if [ ! -e "$dst" ] && [ ! -L "$dst" ]; then
        echo "DRIFT $dst is missing (expected $f; run bot-install or kit/install.sh)" >&2; drift=1
      elif [ -L "$dst" ]; then
        echo "DRIFT $dst is a symlink instead of a regular file (run bot-install or kit/install.sh --force)" >&2; drift=1
      elif ! cmp -s "$f" "$dst"; then
        echo "DRIFT $dst differs from $f (reconcile into kit/omp-extensions, then bot-install or kit/install.sh --force)" >&2; drift=1
      fi
    done
  fi
  if [ -f "$CHECK_KIT/reports/report.css" ]; then
    dst="$REPORTS_WEB_DIR/assets/report.css"
    if [ -e "$dst" ] || [ -L "$dst" ]; then
      if ! cmp -s "$CHECK_KIT/reports/report.css" "$dst"; then
        echo "DRIFT $dst differs from $CHECK_KIT/reports/report.css (run bot-install or kit/install.sh --force)" >&2; drift=1
      fi
    fi
  fi
  [ $drift = 0 ] && say "kit/bin, kit/dashboard/web, dashboard scripts, omp-extensions, $BIN_DIR, $FM_DIR and $EXT_DIR match"
  exit $drift
fi

# ---------- 1. commands ----------
say "== commands"
for f in "$CMD_KIT"/bin/*; do
  [ -f "$f" ] && [ -x "$f" ] || continue
  case "$(basename "$f")" in test_*.py) continue ;; esac
  link "$f" "$BIN_DIR/$(basename "$f")"
done
[ -x "$CMD_SCRIPTS/scripts/fm-spawn" ] && link "$CMD_SCRIPTS/scripts/fm-spawn" "$BIN_DIR/fm-spawn"
[ -x "$CMD_SCRIPTS/scripts/fm-audit" ] && link "$CMD_SCRIPTS/scripts/fm-audit" "$BIN_DIR/fm-audit"
[ -x "$CMD_SCRIPTS/scripts/fm-autogrind" ] && link "$CMD_SCRIPTS/scripts/fm-autogrind" "$BIN_DIR/fm-autogrind"

# ---------- 2. dashboard files ----------
say "== dashboard"
if [ ! -d "$FM_DIR" ]; then act "mkdir $FM_DIR"; if writable "$FM_DIR"; then run mkdir -p "$FM_DIR"; fi; fi
for f in "$CMD_KIT"/dashboard/web/* "$CMD_KIT"/dashboard/docs/*; do
  [ -f "$f" ] || continue
  place "$f" "$FM_DIR/$(basename "$f")"
done
for script in build-running.py build-index.py; do
  [ -f "$CMD_KIT/dashboard/$script" ] || continue
  link "$CMD_KIT/dashboard/$script" "$FM_DIR/$script"
done
# Tracker data: create only when missing; never overwrite.
for d in items.json running.json reports.json changes.json; do
  if [ -e "$FM_DIR/$d" ]; then say "ok   $FM_DIR/$d (data; never changed by install)"; continue; fi
  if [ $FIXTURES = 1 ]; then
    fx=""
    if [ -f "$CMD_KIT/dashboard/fixtures/$d" ]; then fx="$CMD_KIT/dashboard/fixtures/$d"
    elif [ -f "$KIT/dashboard/fixtures/$d" ]; then fx="$KIT/dashboard/fixtures/$d"
    fi
    [ -n "$fx" ] || continue
    act "create $FM_DIR/$d from the example fixtures"
    if writable "$FM_DIR/$d"; then run install -m 644 "$fx" "$FM_DIR/$d"; fi
  elif [ "$d" = items.json ]; then
    act "create an empty tracker $FM_DIR/items.json"
    if writable "$FM_DIR/$d"; then run sh -c 'printf "%s\n" "{\"updated\": \"\", \"items\": []}" > "$1"' _ "$FM_DIR/$d"; fi
  fi
done
for d in receipts sweep-runs; do
  [ -d "$FM_DIR/$d" ] || { act "mkdir $FM_DIR/$d"; if writable "$FM_DIR/$d"; then run mkdir -p "$FM_DIR/$d"; fi; }
done
# The report server publishes REPORTS_WEB_DIR; the dashboard must be REPORTS_WEB_DIR/firstmate.
if [ "$(readlink -m "$FM_DIR")" != "$(readlink -m "$REPORTS_WEB_DIR/firstmate")" ]; then
  if [ -e "$REPORTS_WEB_DIR/firstmate" ] || [ -L "$REPORTS_WEB_DIR/firstmate" ]; then
    say "keep $REPORTS_WEB_DIR/firstmate (exists; FM_DIR is elsewhere, so the dashboard may not be served)"
  else
    act "link $REPORTS_WEB_DIR/firstmate -> $FM_DIR (so /reports/firstmate/ serves the dashboard)"
    if writable "$REPORTS_WEB_DIR"; then run mkdir -p "$REPORTS_WEB_DIR"; run ln -s "$FM_DIR" "$REPORTS_WEB_DIR/firstmate"; fi
  fi
fi
# Shared report stylesheet (card unslop-fix-report-pages & report-page-static-charts-foldable-json): /reports/assets/report.css.
if [ -f "$CMD_KIT/reports/report.css" ]; then
  link "$CMD_KIT/reports/report.css" "$REPORTS_WEB_DIR/assets/report.css"
fi

# ---------- 2b. OMP extensions (atomic regular 0644 files; never symlinks for bwrap safety) ----------
if [ -d "$CMD_KIT/omp-extensions" ]; then
  say "== omp extensions"
  for f in "$CMD_KIT"/omp-extensions/*.ts; do
    [ -f "$f" ] || continue
    place "$f" "$EXT_DIR/$(basename "$f")" 644
  done
fi

# ---------- 3. systemd user units ----------
say "== systemd user units"
TMPD=$(mktemp -d /tmp/omp-kit-units.XXXXXX)
trap 'rm -rf "$TMPD"' EXIT
esc() { printf '%s' "$1" | sed -e 's/[\/&|]/\\&/g'; }
UNITS=()
while IFS= read -r src; do
  rel=${src#"$KIT/systemd/"}
  mkdir -p "$TMPD/$(dirname "$rel")"
  sed -e "s|@KIT@|$(esc "$CMD_KIT")|g" -e "s|@FM_DIR@|$(esc "$FM_DIR")|g" -e "s|@BUN@|$(esc "$BUN_BIN")|g" "$src" > "$TMPD/$rel"
  place "$TMPD/$rel" "$UNIT_DIR/$rel"
  case "$rel" in */*) ;; *) UNITS+=("$rel") ;; esac
done < <(find "$KIT/systemd" -type f | sort)

# ---------- 4. enable (only with --enable) ----------
REAL_HOME=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6 || true)
[ -n "$REAL_HOME" ] || REAL_HOME=$HOME
want_units() { # timers, path units and long-running services; their oneshot services start from these
  local u base
  for u in "${UNITS[@]}"; do
    case " $KIT_SKIP_UNITS " in *" $u "*) say "skip $u (KIT_SKIP_UNITS)"; continue ;; esac
    case "$u" in
      *.timer|*.path) printf '%s\n' "$u" ;;
      *.service)
        base=${u%.service}
        [ -e "$KIT/systemd/$base.timer" ] || [ -e "$KIT/systemd/$base.path" ] || printf '%s\n' "$u" ;;
    esac
  done
}
if [ $ENABLE = 1 ]; then
  say "== enable"
  mapfile -t EN < <(want_units)
  if [ $DRY = 1 ]; then
    act "systemctl --user daemon-reload"
    act "systemctl --user enable --now ${EN[*]} (only the units whose installed file is the kit copy)"
  elif [ "$(readlink -m "$HOME")" != "$(readlink -m "$REAL_HOME")" ]; then
    say "skip systemctl: HOME=$HOME is not your real home ($REAL_HOME); a scratch install is never enabled"
    say "     would run: systemctl --user daemon-reload && systemctl --user enable --now ${EN[*]}"
  elif ! command -v systemctl >/dev/null 2>&1; then
    say "skip systemctl: not found (macOS: run the commands by hand or with launchd; see docs/SETUP.md)"
  else
    systemctl --user daemon-reload
    for u in "${EN[@]}"; do
      # Enable only the units this kit installed (the file is the rendered kit copy).
      rel_tmp="$TMPD/$u"
      if [ -e "$UNIT_DIR/$u" ] && cmp -s "$rel_tmp" "$UNIT_DIR/$u"; then
        if systemctl --user enable --now "$u"; then say "on   $u"; else say "FAIL enable $u"; fi
      else
        say "skip $u (the installed file is not the kit copy)"
      fi
    done
  fi
else
  say "== units are installed but not enabled; run: kit/install.sh --enable"
fi
say "done"
