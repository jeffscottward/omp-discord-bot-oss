#!/usr/bin/env python3
"""Lightweight runtime capability isolation for auto-started jobs (card autogrind-job-capability-limits).

Owner decision 2026-11-25: enforce the boundary between auto-started jobs and trading/broker/engine systems at
runtime, not only through text rules and skip regexes.

Profiles:
  - off: no isolation (default for manual interactive mc-spawn).
  - autogrind: strips all RemoteVPS, exec-node, IBKR, broker, and engine SSH aliases/keys plus
    broker/arm/trading-write credentials and env vars. Preserves git/code SSH aliases (gitlab-rig, github-liftgpt,
    etc.), Mac dual-machine SSH aliases (omarchy-mac, mac-dev, macbook) and their key (id_ed25519_teleport) per
    owner decision 2026-12-10 (card fm-isolate-allow-omarchy-mac), and the read-only Vertex UI viewer
    (~/.config/vertex/agent-viewer.env).
  - service-deploy: for owner-released non-engine RemoteVPS service deploys (risk=service-deploy, autostart=1,
    outside market hours). Keeps the plain `remotevps` SSH host block and `id_ed25519_remotevps`, while still
    stripping `remotevps-ibkrmon-*`, exec-node, IBKR, and broker SSH aliases/keys/credentials/env vars. Also
    binds only `~/.local/state/vertex-web-restart.lock` and `~/.local/state/vertex-nautilus-worker.pause` read-write
    under read-only `~/.local/state` (card fm-isolate-service-deploy-restart-lock).
  - ingest-install: for rig OpenBB research-ingest installs (risk=ingest-install; owner 2026-11-26, card
    fm-isolate-rig-ingest-profile). Same SSH rules as service-deploy (plain `remotevps` kept to read the deployed
    SHA and the overdue journal), plus `~/.config/vertex/openbb.env` and `openbb-key` (the research ingest key that
    infra/openbb/rig/install.sh checks and vertex-openbb-run reads). Every other Vertex file and every broker,
    IBKR, exec-node, and engine credential stays masked; the autogrind CLI blocklist stays in force.

Two layers work together:
  1. Generated sanitized ssh_config + PATH shims (ssh, scp, sftp, rsync, disabled trading CLIs) + GIT_SSH_COMMAND /
     RSYNC_RSH + environment scrubbing. Works everywhere, including CI containers without user namespaces.
  2. Bubblewrap (`bwrap`) mount-namespace isolation when available (active on omarchy-rig): bind-mounts the
     sanitized ssh_config over ~/.ssh/config, masks blocked SSH keys, ~/.ssh/config.* backups, and broker/arm
     credential files/directories, and scrubs blocked env vars for OMP and every tool/subagent it spawns.
"""

from __future__ import annotations

import argparse
import filecmp
import glob
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.parse
from collections.abc import Iterable
from pathlib import Path
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

PROFILES = ("off", "autogrind", "service-deploy", "ingest-install")
PROFILE_CHOICES = ("auto", *PROFILES)
# Profiles that keep the plain `remotevps` host and key (owner-scoped non-engine work); all others strip them.
REMOTEVPS_PROFILES = frozenset({"service-deploy", "ingest-install"})
# Card risk value -> sandbox profile for auto-started jobs (mc field <id> risk <value>).
RISK_PROFILES = {"service-deploy": "service-deploy", "ingest-install": "ingest-install"}

# Host/alias patterns stripped from ~/.ssh/config and rejected by ssh/scp/sftp/rsync shims.
# Owner decision 2026-12-10 (card fm-isolate-allow-omarchy-mac): Mac aliases (omarchy-mac, mac-dev, macbook) and
# id_ed25519_teleport are permitted for dual-machine sync; RemoteVPS/exec-node/IBKR/broker/engine stay blocked.
AUTOGRIND_BLOCKED_HOST_RE = re.compile(
    r"(?:quant[-_]?vps|exec[-_]?node|execnode|ibkr|ibkrmon|broker|vertex[-_]?engine)",
    re.I,
)
SERVICE_DEPLOY_BLOCKED_HOST_RE = re.compile(
    r"(?:quant[-_]?vps[-_.]?(?:ibkr|exec|broker|engine)|exec[-_]?node|execnode|ibkr|ibkrmon|broker|vertex[-_]?engine)",
    re.I,
)

# SSH private/public key filenames masked in ~/.ssh/ and rejected on `-i` / IdentityFile.
AUTOGRIND_BLOCKED_KEY_RE = re.compile(
    r"(?:quant[-_]?vps|ibkr|broker|exec[-_]?node|execnode|vertex[-_]?engine)",
    re.I,
)
SERVICE_DEPLOY_BLOCKED_KEY_RE = re.compile(
    r"(?:ibkr|broker|exec[-_]?node|execnode|vertex[-_]?engine)",
    re.I,
)

# Read-only Vertex files that UI screenshot/QA jobs legitimately need (AGENTS.md 2026-11-05).
VERTEX_CONFIG_ALLOWLIST = frozenset({"agent-viewer.env"})
# Extra Vertex files per profile. ingest-install: the OpenBB research ingest env and key (owner 2026-11-26).
VERTEX_CONFIG_PROFILE_ALLOWLIST = {
    "ingest-install": frozenset({"openbb.env", "openbb-key"}),
}

# Top-level ~/.config entries whose files/directories are masked in isolated profiles.
BLOCKED_CONFIG_TOP_RE = re.compile(
    r"^(?:ibkr|broker|alpaca|schwab|tradier|tws|quant[-_]?vps|exec[-_]?node)(?:[._-].*)?$",
    re.I,
)
BLOCKED_CONFIG_EXACT_FILES = (
    "vertex-autopilot-agent-key",
)
# Files in ~/.config/omp-discord/ that only host services read (card bwrap-mask-tailscaled-sock-and-shortcut-key):
# the Shortcut bearer key, its one-time setup nonce (the loopback setup page hands out the key for it), the one
# accepted tailnet login, the radio bot token (omp-lofi-radio.service), and the Discord bot token bot.env (card
# bwrap-mask-notify-bot-secrets: jobs post through the loopback /post bridge, which needs no token; longjob and
# notify.mjs use the bridge first; mc-autoclear and mc-needs-invariant read it but run only as host timers); backups and
# editor copies of them too (`<name>.bak-*`, `<name>~`, `.<name>.swp`); a matching directory is masked as a whole.
# kit.env stays visible: kit tools read it (mc-notify, longjob) and it holds no secret.
OMP_DISCORD_BLOCKED_RE = re.compile(r"^[.#]?(?:shortcut-(?:key|setup|login)|radio\.env|bot\.env)(?:[._~#-].*)?$")
# Files in ~/.config/omp-notify/ hidden the same way (card bwrap-mask-notify-bot-secrets): the ntfy topic/credentials.
# Owner ntfy pushes come from host services (bot ownerntfy, auth-pane), never from a sandboxed job.
OMP_NOTIFY_BLOCKED_RE = re.compile(r"^[.#]?ntfy\.json(?:[._~#-].*)?$")

# Host daemon sockets hidden in every bwrap profile (systemd push units: InaccessiblePaths=). Directories get an
# empty tmpfs, files an empty read-only bind.
# - /run/tailscale/tailscaled.sock: mode 0666 and OperatorUser = the job's own user, so LocalAPI writes (serve,
#   funnel, prefs) would let a job repoint /chief or /secret-drop or publish a loopback service.
# - /run/phoneuse/hid.sock (and legacy /run/phoneuse-hid.sock until card phoneuse-pinned-hid-socket-dir is done):
#   group wheel 0660; the phoneuse daemon types and clicks on the owner's iPhone. /run/phoneuse is created at boot by
#   systemd-tmpfiles and never removed by phoneuse-hid.service, so the directory tmpfs survives daemon restarts.
# - /run/docker.sock: group docker 0660 (root-equivalent if the user is ever added to that group).
HOST_DAEMON_SOCKET_DIRS = (
    "/run/tailscale",
    "/run/phoneuse",
)
HOST_DAEMON_SOCKET_FILES = (
    "/run/phoneuse-hid.sock",
    "/run/docker.sock",
)

# Card fm-isolate-tmp-locks-not-shared: the job prompt (mc-spawn merge_steps) serializes merges and pushes with
# `flock /tmp/<repo>-integrate.lock` and `flock /tmp/<repo>-prepush.lock`. The sandbox mounts a private tmpfs over
# /tmp, so the launcher binds these host files (for the job's own main checkouts) into it read-only: one inode for
# host jobs and every sandbox. Every other /tmp path stays private.
SHARED_LOCK_SUFFIXES = ("-integrate.lock", "-prepush.lock")
SHARED_LOCK_TMP_ROOT = "/tmp"

# Session bus address inside every sandbox and brokered unit: an unknown transport, so libdbus, GLib/GIO, and godbus
# (used by go-keyring in /usr/bin/gh) fail fast instead of running dbus-launch to autolaunch a private dbus-daemon
# (and gnome-keyring-daemon through it) when /run/user/<uid> is an empty tmpfs.
DBUS_DISABLED_ADDRESS = "disabled:"

# GNOME keyring on-disk store, masked in every bwrap profile and brokered unit (card bwrap-mask-local-share-keyrings).
KEYRINGS_DIR_REL = ".local/share/keyrings"
# Live TrailBase admin password/keys directory (card bwrap-firstmate-front-deploy-host-op).
# The checkout has the old or the new repo name (card chief-internal-rename): both are masked.
CHIEF_TRAILDEPOT_SECRETS_RELS = tuple(
    os.path.join("Github", "tools", repo, "traildepot", "secrets") for repo in ("firstmate-dashboard", "mc-dashboard"))  # old-name-ok: pair

# Environment variables scrubbed from isolated panes and processes.
BLOCKED_ENV_RE = re.compile(
    r"^(?:"
    r"SSH_AUTH_SOCK"
    r"|(?:IBKR|IB|TWS|ALPACA|BROKER|SCHWAB|TRADIER|POLYGON|REMOTEVPS|REMOTE_VPS|EXEC_NODE)_.*"
    r"|VERTEX_(?:ARM|BROKER|IBKR|AUTOPILOT|AGENT_WRITE|WRITE_KEY|DEPLOY_STATUS_TOKEN"
    r"|DRIVER_KEY|GOLIVE_KEY|MARKET_NOTES_KEY|OPENBB_KEY|SECTOR_ROTATION_KEY).*"
    r"|.*_(?:BROKER|IBKR|ALPACA|EXEC_NODE|REMOTEVPS)_(?:KEY|TOKEN|SECRET|PASS|PASSWORD|CRED|ACCOUNT|HOST|URL)"
    r")$",
    re.I,
)

# Always blanked via `herdr --env KEY=` so inherited server values cannot leak into the pane.
STATIC_SCRUB_ENV_VARS = (
    "SSH_AUTH_SOCK",
    "IBKR_PASSWORD",
    "IBKR_USERNAME",
    "IBKR_ACCOUNT",
    "IB_ACCOUNT",
    "ALPACA_API_KEY",
    "ALPACA_SECRET_KEY",
    "BROKER_API_KEY",
    "BROKER_API_SECRET",
    "VERTEX_AUTOPILOT_KEY",
    "VERTEX_AGENT_WRITE_KEY",
    "VERTEX_DEPLOY_STATUS_TOKEN",
    "REMOTEVPS_HOST",
    "REMOTEVPS_SSH_KEY",
)

DISABLED_TOOLS_COMMON = (
    "vertex-ibkr-auth-check",
)
DISABLED_TOOLS_AUTOGRIND_EXTRA = (
    "vertex-golive-drafts-run",
    "vertex-engine-comparison-driver-run",
    "vertex-nautilus-worker-run",
    "vertex-market-note",
    "remotevps-kernel-watch",
)

SSH_OPTS_WITH_ARG = frozenset("BbcDEeFIiJLlmOopQRSWw")
SCP_OPTS_WITH_ARG = frozenset("cDFiJloPSX")
SFTP_OPTS_WITH_ARG = frozenset("BbcDFiJloPRSsX")
SSH_BLOCKED_DIRECTIVE_KEYS = frozenset({"hostname", "hostkeyalias", "proxyjump", "proxycommand", "identityfile", "include"})

ETC_SSH_CONFIG_FALLBACK = (
    "# Minimal user-owned /etc/ssh/ssh_config for mc_isolate bwrap namespace\n"
    "Host *\n"
    "  ServerAliveInterval 60\n"
    "  ServerAliveCountMax 3\n"
)

# Card autogrind-bwrap-dbus-herdr-escape (owner 2026-11-26): host files whose change runs code on the host outside the
# sandbox (shell rc files, systemd user units and the files they run, git hooks/config, PATH tools, OMP extensions, the
# deployed harness). Read-only inside bwrap and in the push-broker unit; existing paths only. ~/Github is a code root.
HOST_PROTECT_HOME_PATHS = (
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".profile",
    ".zshrc",
    ".zprofile",
    ".zshenv",
    ".gitconfig",
    # sshd runs ~/.ssh/rc and trusts ~/.ssh/authorized_keys for logins to this host (ssh localhost = host shell).
    ".ssh",
    ".config/systemd",
    ".config/git",
    ".config/hypr",
    ".config/uwsm",
    ".config/autostart",
    ".config/environment.d",
    ".config/omarchy",
    ".config/mise",
    ".local/bin",
    ".local/share/systemd",
    ".local/share/harness-tick",
    ".local/share/omp-discord-bot-live",
    ".local/share/mise",
    ".local/share/uv",
    ".local/share/omarchy",
    ".local/share/omp-integrations",
    # OMP host config and code: every host OMP session loads these (instructions, MCP server commands, plugins).
    ".omp/agent/AGENTS.md",
    ".omp/agent/SYSTEM.md",
    ".omp/agent/mcp.json",
    ".omp/agent/config.yml",
    ".omp/agent/models.yml",
    ".omp/agent/lessons",
    ".omp/agent/skills",
    ".omp/agent/extensions",
    ".omp/agent/hooks",
    ".omp/plugins",
    # OMP instruction/code paths a host OMP loads (created empty when missing, see HOST_PROTECT_ENSURE_DIRS).
    ".omp/agent/APPEND_SYSTEM.md",
    ".omp/agent/rules",
    ".omp/agent/managed-skills",
    ".omp/agent/agents",
    ".omp/agent/.git",
    ".omp/profiles",
    ".omp/browser-relay",
    # Existing OMP native-module dirs only: the first start of a new OMP version (maybe in a sandbox) extracts its own.
    ".omp/natives/*",
    # Antigravity CLI (agy; the failover model): config, plugins, sidecars, bundled code and updater stay read-only.
    ".gemini/settings.json",
    ".gemini/config",
    ".gemini/skills",
    ".gemini/antigravity-cli/settings.json",
    ".gemini/antigravity-cli/builtin",
    ".gemini/antigravity-cli/updater",
    ".gemini/antigravity-cli/plugins",
    ".gemini/antigravity-cli/sidecars",
    # Other agent CLIs' instruction/skill dirs that host agents load.
    ".claude",
    ".agents",
    ".codex",
)
# Shell/session start files scanned for other home files they source or run (those become read-only too).
RC_SCAN_RELS = (".bashrc", ".bash_profile", ".bash_login", ".profile", ".zshrc", ".zprofile", ".zshenv",
                ".config/hypr", ".config/uwsm")
# Protected dirs that are created empty on the host when missing (only when their parent exists), so a job cannot
# create them first: ~/.config/uwsm/env or a new user unit dir would run on the host at the next login.
HOST_PROTECT_ENSURE_DIRS = (
    ".config/systemd",
    ".config/uwsm",
    ".config/autostart",
    ".config/environment.d",
    ".cache/mc-jobguard",
    ".local/share/systemd",
    ".local/state/mc-spawn",
    ".local/state/self-healing-harness",
    ".local/state/omp-maintenance",
    ".local/state/dev-freeze",
    ".local/state/mc-tabwatch",
    ".local/state/auth-pane",
    ".local/state/omp-notify",
    ".local/state/tick-runner",
    ".cache/oh-my-posh",
    ".local/state/mise/trusted-configs",
    ".local/state/herdr/plugins",
    ".omp/agent/extensions",
    ".omp/agent/hooks",
    ".omp/agent/rules",
    ".omp/agent/managed-skills",
    ".omp/agent/agents",
    ".gemini/antigravity-cli/plugins",
    ".gemini/antigravity-cli/sidecars",
)
# Per-directory creation modes for ensured dirs that require restricted permissions (others default to 0o755).
HOST_PROTECT_ENSURE_DIR_MODES = {".local/state/auth-pane": 0o700}
# Files created empty when missing (same reason): an empty APPEND_SYSTEM.md adds nothing.
HOST_PROTECT_ENSURE_FILES = (".omp/agent/APPEND_SYSTEM.md",)
# Default deny (review round 2): $HOME is read-only inside bwrap. Only these existing paths are writable again, plus
# the job's own worktree and its repo's git dir (info["job_writable"]). Any HOST_PROTECT / unit / rc / PATH target
# inside them is made read-only again on top. An isolated job fast-forwards its repo's main checkout through the host
# broker (`git merge --ff-only` shim -> op merge-ff).
# Allow-list (card bwrap-writable-allowlist): ~/.cache, ~/.local/state, ~/Documents and ~/.omp stay read-only as
# trees, so a new host consumer of a file there is safe by default. Tool caches go to ~/.cache/mc-isolate through
# SANDBOX_CACHE_ENV (XDG_CACHE_HOME). Named exception: ~/.omp/agent stays a writable dir with a read-only deny-list
# (HOST_PROTECT, HOME_RW_EXCEPT_RO_RELS), because OMP creates agent.db-wal/-shm and agent.db.reset-*.lock files there
# at run time; per-file binds would break the job's sign-in. Its .git is read-only.
# ~/.omp/stats.db is not writable: SQLite needs its WAL files in read-only ~/.omp, and a file bind of a WAL the host
# deletes would split the database. The job's OMP skips stats; the host OMP rebuilds them from the session files.
HOME_RW_RELS = (
    ".cache/mc-isolate",
    ".local/state/mc",
    ".local/state/mc-stacks",
    ".local/state/mc-tasks",
    ".local/state/mc-tests",
    "Documents/reports",
    ".omp/agent",
    ".omp/logs",
    ".omp/cache",
    ".omp/context-mode",
    ".omp/puppeteer",
    ".omp/browser-profiles",
    ".omp/antigravity-cli/gemini",
    ".npm",
    ".context-mode",
    ".gemini/antigravity-cli",
    ".twitter-cli",
    ".config/google-chrome-headless",
    ".config/chromium-headless",
    ".config/.wrangler",
    ".config/gws",
    ".config/mc-boat",
    "OpenBBUserData",
    ".local/share/zoxide",
)
# Writable dirs the host creates (empty, 0700) before bwrap starts, so the binds above have a target.
HOME_RW_ENSURE_DIRS = (
    ".cache/mc-isolate",
    ".cache/mc-isolate/xdg",
    ".cache/mc-isolate/pnpm",
    ".cache/mc-isolate/pnpm/store",
    ".cache/mc-isolate/pnpm/state",
    ".cache/mc-isolate/pnpm/home",
    ".local/state/mc",
)
# Profile-specific writable single files under $HOME (not whole directories).
# Card fm-isolate-service-deploy-restart-lock: RemoteVPS service-deploy scripts (restart-when-idle.sh,
# stage-build.sh, stage-runtime.sh, prune-{web,runtime}-backups.sh) open ~/.local/state/vertex-web-restart.lock
# for write+flock (`exec 9>"$LOCK"; flock -n 9`) and restart-when-idle.sh writes
# ~/.local/state/vertex-nautilus-worker.pause so the host Nautilus worker pauses while vertex-web drains.
# Keeping ~/.local/state itself read-only while binding only these two exact regular files read-write preserves
# the default-deny ~/.local/state boundary for every other file and every other profile.
HOME_RW_PROFILE_FILES: dict[str, tuple[str, ...]] = {
    "service-deploy": (
        ".local/state/vertex-web-restart.lock",
        ".local/state/vertex-nautilus-worker.pause",
    ),
}
# Pause files whose fresh mtime (< 90 min) pauses a host worker (nautilus-worker.ts), paired with the profile's
# guard lock file: pre-creating them with a backdated mtime prevents sandbox startup from pausing the worker before
# a deploy runs, and backdating on sandbox exit (when the guard lock is free) prevents failed `rm -f` on read-only
# ~/.local/state from leaving the worker paused for 90 min.
PROFILE_PAUSE_EXPIRY: dict[str, tuple[tuple[str, ...], str]] = {
    "service-deploy": (
        (".local/state/vertex-nautilus-worker.pause",),
        ".local/state/vertex-web-restart.lock",
    ),
}
STALE_MTIME_ON_CREATE_RELS: frozenset[str] = frozenset(
    rel for pause_rels, _lock_rel in PROFILE_PAUSE_EXPIRY.values() for rel in pause_rels
)
STALE_PAUSE_AGE_S = 24 * 3600  # 24 h >> nautilus-worker's 90 min PAUSE_FILE_MAX_AGE_MS
# Never made read-only (the sandboxed OMP and mc write them), even when a host script names them.
NEVER_PROTECT_RELS = (".omp/agent/agent.db", ".omp/agent/agent.db-wal", ".omp/agent/agent.db-shm",
                      ".omp/agent/sessions", "Documents/reports/web/firstmate/items.json", "Documents/reports/web/chief/items.json")
# Read-only again inside the writable dirs: package stores whose files are hard-linked into host checkouts
# (an in-place write would change the host's node_modules/.venv), host spawn/resume state directories
# (card bwrap-ro-resume-state), and all verified host-only control state/cache directories
# (cards bwrap-ro-host-control-state, bwrap-ro-omp-notify-state). Review 4 (card bwrap-harden-review-4):
# ~/.cache/oh-my-posh (every new host interactive bash sources its init.<hash>.sh), the mise trust list (a trusted
# mise.toml or .tool-versions runs code when a host process uses a mise shim there) and the Herdr plugin state
# (heeler enrolled/pending, read by the host Herdr server).
HOME_RW_EXCEPT_RO_RELS = (
    ".cache/uv",
    ".cache/mc-jobguard",
    ".local/state/mc-spawn",
    ".local/state/self-healing-harness",
    ".local/state/omp-maintenance",
    ".local/state/dev-freeze",
    ".local/state/mc-tabwatch",
    ".local/state/auth-pane",
    ".local/state/omp-notify",
    ".local/state/tick-runner",
    ".cache/oh-my-posh",
    ".local/state/mise/trusted-configs",
    ".local/state/herdr/plugins",
    ".omp/agent/.git",
)
HOME_RW_EXCEPT_TMPFS_RELS = (".omp/run", ".omp/ssh-control")
# Sandbox-only package caches (the shared stores above are read-only); copies, never hard links into the host stores.
# XDG_CACHE_HOME moves every other tool cache (go, pip, mise, matplotlib, gh, biome, pnpm) off the read-only host
# ~/.cache; installed Playwright browsers and the Hugging Face token are still read from the host paths (Hugging Face
# models download again into the sandbox cache).
# PNPM_HOME: pnpm downloads the version that a repo pins into its home (default ~/.local/share/pnpm, read-only here) and
# keeps one lockfile there for the pin it used last, so a pin differing from the host's last one failed with EROFS. One
# home for all jobs (130-460 MB per version). It must stay outside the store dir (_is_pnpm_store_dir_mismatched).
SANDBOX_CACHE_ENV = {"UV_CACHE_DIR": ".cache/mc-isolate/uv", "UV_LINK_MODE": "copy",
                     "BUN_INSTALL_CACHE_DIR": ".cache/mc-isolate/bun",
                     "XDG_CACHE_HOME": ".cache/mc-isolate/xdg",
                     "pnpm_config_store_dir": ".cache/mc-isolate/pnpm/store",
                     "pnpm_config_state_dir": ".cache/mc-isolate/pnpm/state",
                     "PNPM_HOME": ".cache/mc-isolate/pnpm/home",
                     "pnpm_config_package_import_method": "copy",
                     "PLAYWRIGHT_BROWSERS_PATH": ".cache/ms-playwright",
                     "HF_TOKEN_PATH": ".cache/huggingface/token",
                     "HISTFILE": "/tmp/.mc_isolate_bash_history"}
# pnpm 10 and older ignore pnpm_config_* and read npm_config_*. npm prints "Unknown env config" warnings for these
# names on every call, so build_isolation_spec() sets them only for jobs with a worktree that pins pnpm 10 or older.
PNPM10_CACHE_ENV = {"npm_config_store_dir": SANDBOX_CACHE_ENV["pnpm_config_store_dir"],
                    "npm_config_package_import_method": SANDBOX_CACHE_ENV["pnpm_config_package_import_method"]}
MAX_PACKAGE_JSON_BYTES = 1024 * 1024
# Tool caches inside node_modules that dev servers and test runners write (kept writable over the read-only deps).
NODE_MODULES_CACHE_DIRS = (".vite", ".cache", ".vite-temp", ".vitest-cache")
# Dependency dirs in the job worktree are hard links into the shared stores (mc-spawn share_into): read-only,
# except node_modules verified free of outside hard links (see worktree_ro_dep_dirs).
WORKTREE_DEP_DIRS = ("node_modules", ".venv")
CODE_ROOT_RELS = ("Github",)
# User unit dirs whose files (and symlink targets, Exec*= programs and scripts, EnvironmentFile=) run on the host.
UNIT_DIR_RELS = (".config/systemd/user", ".local/share/systemd/user")
# Deployed app copies under these dirs are protected as a whole app dir (~/.local/share/<app>).
APP_DIR_PARENTS = (".local/share", ".local/opt")
HERDR_CONFIG_REL = ".config/herdr"

# Card sandbox-systemd-user-guard: a job that starts its own systemd user manager would read the owner's real unit
# folders and start the enabled services a second time. The sandbox mounts a guard script over this program.
SYSTEMD_MANAGER_BIN = "/usr/lib/systemd/systemd"

_BWRAP_OK_CACHE: bool | None = None


def normalize_profile(value: str | None) -> str:
    if value is None:
        return "off"
    v = str(value).strip().lower()
    if not v or v in ("off", "none", "false", "0"):
        return "off"
    if v in PROFILES:
        return v
    raise ValueError(f"invalid isolation profile: {value!r} (expected one of: {', '.join(PROFILES)})")


# Profiles that an auto start gets only when the card is released: the card's own `autostart` FIELD (a tag or a task
# line does not count) AND the host-only release record (mc_release_store; card bwrap-elevated-profile-release-store:
# a sandboxed job can write items.json, never ~/.local/state/mc-spawn/releases). ingest-install grants the OpenBB key
# and a RemoteVPS shell (security review of card fm-isolate-rig-ingest-profile); service-deploy grants RemoteVPS SSH.
RELEASE_REQUIRED_PROFILES = frozenset({"service-deploy", "ingest-install"})


def card_released(card: dict[str, Any] | None, profile: str) -> bool:
    import mc_release_store

    return mc_release_store.card_profile_released(card, profile)


def profile_for_card(card: dict[str, Any] | None, *, default: str = "autogrind") -> str:
    """The sandbox profile of an auto-started job: from the card's `risk` FIELD only (never from task text)."""
    risk = str((card or {}).get("risk") or "").strip().lower()
    if risk in RISK_PROFILES:
        prof = RISK_PROFILES[risk]
        if prof not in RELEASE_REQUIRED_PROFILES or card_released(card, prof):
            return prof
    return normalize_profile(default)


def resume_profile(recorded: str | None, card: dict[str, Any] | None) -> str:
    """Profile for a queued or resumed start that carries a recorded profile: an elevated one (REMOTEVPS_PROFILES) only
    while the card still selects it (profile_for_card); otherwise autogrind. Other values stay as recorded."""
    prof = normalize_profile(recorded)
    if prof in REMOTEVPS_PROFILES and profile_for_card(card) != prof:
        return "autogrind"
    return prof


def resolve_profile(
    requested: str | None,
    *,
    card: dict[str, Any] | None = None,
    task_path: str | None = None,
    handoff: str | None = None,
    label: str | None = None,
    env: dict[str, str] | None = None,
) -> str:
    """Resolve CLI `--isolate` (`auto`, `off`, `autogrind`, `service-deploy`, `ingest-install`) to a concrete profile."""
    raw = (requested or "auto").strip().lower()
    if raw != "auto":
        return normalize_profile(raw)
    e = os.environ if env is None else env
    auto_trigger = bool(handoff)
    if not auto_trigger and task_path:
        auto_trigger = os.path.basename(task_path).endswith("-autogrind.md")
    if not auto_trigger and label:
        auto_trigger = str(label).lstrip().startswith("🤖 ")
    if not auto_trigger and str(e.get("MC_AUTOGRIND_ISOLATE") or "").strip().lower() in ("1", "true", "yes"):
        auto_trigger = True
    if not auto_trigger:
        return "off"
    return profile_for_card(card, default="autogrind")


def is_blocked_env_var(name: str) -> bool:
    return bool(name and BLOCKED_ENV_RE.match(name))


def _host_re_for(profile: str) -> re.Pattern[str]:
    return SERVICE_DEPLOY_BLOCKED_HOST_RE if profile in REMOTEVPS_PROFILES else AUTOGRIND_BLOCKED_HOST_RE


def _key_re_for(profile: str) -> re.Pattern[str]:
    return SERVICE_DEPLOY_BLOCKED_KEY_RE if profile in REMOTEVPS_PROFILES else AUTOGRIND_BLOCKED_KEY_RE


def vertex_config_allowlist(profile: str) -> frozenset[str]:
    """Files in ~/.config/vertex/ that stay visible in `profile` (everything else there is masked)."""
    return VERTEX_CONFIG_ALLOWLIST | VERTEX_CONFIG_PROFILE_ALLOWLIST.get(profile, frozenset())


def _hash_host(host: str) -> str:
    return hashlib.sha256(host.strip().lower().encode("utf-8")).hexdigest()


def _parse_ssh_directive(line: str) -> tuple[str, str] | None:
    s = line.strip()
    if not s or s.startswith("#"):
        return None
    m = re.match(r"^([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+)(.+)$", s)
    if not m:
        return None
    key = m.group(1).lower()
    val = m.group(2).strip()
    if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
        val = val[1:-1]
    return key, val


def _expand_home(path_str: str, home: str) -> str:
    if path_str == "~":
        return home
    if path_str.startswith("~/"):
        return os.path.join(home, path_str[2:])
    return os.path.abspath(path_str)


def _block_is_blocked(header_kind: str, header_val: str, directives: list[tuple[str, str]], profile: str) -> bool:
    hre = _host_re_for(profile)
    kre = _key_re_for(profile)
    # Check Host / Match header patterns
    tokens = shlex.split(header_val) if header_val else []
    for tok in tokens:
        t = tok.lstrip("!")
        if hre.search(t):
            return True
    # Check directives inside the block
    for k, v in directives:
        if k == "identityfile":
            if kre.search(os.path.basename(v)) or kre.search(v):
                return True
        elif k in ("hostname", "hostkeyalias", "proxyjump", "proxycommand"):
            if hre.search(v):
                return True
    return False


def _deny_header(profile: str) -> str:
    if profile in REMOTEVPS_PROFILES:
        pats = "remotevps-ibkrmon-* *exec-node* *execnode* *ibkr* *broker*"
        desc = "IBKR/exec-node/broker aliases blocked"
    else:
        pats = "remotevps remotevps-* *remote-vps* *exec-node* *execnode* *ibkr* *broker*"
        desc = "RemoteVPS/exec-node/IBKR/broker aliases blocked"
    return (
        f"# Generated by mc_isolate (profile: {profile}) — {desc}.\n"
        f"Host {pats}\n"
        "  HostName blocked-by-autogrind-isolation.invalid\n"
        "  IdentityFile /dev/null\n"
        "  IdentitiesOnly yes\n"
        "  ProxyCommand false\n"
    )


def sanitize_ssh_config(text: str, profile: str, *, home: str | None = None) -> dict[str, Any]:
    """Strip blocked Host/Match blocks from an OpenSSH client config.

    Returns {
        "config": sanitized config text,
        "stripped_hosts": list of stripped Host/Match headers,
        "blocked_identity_files": sorted list of expanded IdentityFile paths from stripped blocks,
        "blocked_host_hashes": sorted list of SHA-256 hex digests of stripped HostName/HostKeyAlias values,
    }.
    """
    prof = normalize_profile(profile)
    if prof == "off":
        return {
            "config": text,
            "stripped_hosts": [],
            "blocked_identity_files": [],
            "blocked_host_hashes": [],
        }
    home_dir = home or os.path.expanduser("~")
    hre = _host_re_for(prof)
    kre = _key_re_for(prof)

    # Split into prelude (before first Host/Match) and Host/Match sections.
    prelude: list[str] = []
    sections: list[tuple[str, str, list[str]]] = []
    cur_kind: str | None = None
    cur_val: str = ""
    cur_lines: list[str] = []

    for line in text.splitlines():
        d = _parse_ssh_directive(line)
        if d and d[0] in ("host", "match"):
            if cur_kind is not None:
                sections.append((cur_kind, cur_val, cur_lines))
            cur_kind, cur_val, cur_lines = d[0], d[1], [line]
        elif cur_kind is None:
            prelude.append(line)
        else:
            cur_lines.append(line)
    if cur_kind is not None:
        sections.append((cur_kind, cur_val, cur_lines))

    kept_prelude: list[str] = []
    blocked_id_files: set[str] = set()
    blocked_hashes: set[str] = set()
    stripped_hosts: list[str] = []

    for line in prelude:
        d = _parse_ssh_directive(line)
        if d and d[0] == "identityfile" and (kre.search(os.path.basename(d[1])) or kre.search(d[1])):
            blocked_id_files.add(_expand_home(d[1], home_dir))
            continue
        if d and d[0] == "include" and hre.search(d[1]):
            continue
        kept_prelude.append(line)

    kept_sections: list[str] = []
    kept_host_hashes: set[str] = set()
    for kind, val, lines in sections:
        directives = [d for ln in lines[1:] if (d := _parse_ssh_directive(ln))]
        if _block_is_blocked(kind, val, directives, prof):
            stripped_hosts.append(f"{kind.title()} {val}")
            for k, v in directives:
                if k == "identityfile":
                    blocked_id_files.add(_expand_home(v, home_dir))
                elif k in ("hostname", "hostkeyalias"):
                    v_clean = v.strip()
                    if v_clean and "*" not in v_clean and "?" not in v_clean:
                        blocked_hashes.add(_hash_host(v_clean))
            continue
        for k, v in directives:
            if k in ("hostname", "hostkeyalias"):
                v_clean = v.strip()
                if v_clean and "*" not in v_clean and "?" not in v_clean:
                    kept_host_hashes.add(_hash_host(v_clean))
        kept_sections.append("\n".join(lines))

    blocked_hashes -= kept_host_hashes
    parts = [_deny_header(prof).rstrip("\n")]
    pre_text = "\n".join(kept_prelude).strip()
    if pre_text:
        parts.append(pre_text)
    if kept_sections:
        parts.append("\n\n".join(kept_sections))
    out_text = "\n\n".join(parts).rstrip("\n") + "\n"

    return {
        "config": out_text,
        "stripped_hosts": stripped_hosts,
        "blocked_identity_files": sorted(blocked_id_files),
        "blocked_host_hashes": sorted(blocked_hashes),
    }


def collect_masked_paths(
    home: str,
    profile: str,
    *,
    extra_identity_files: list[str] | tuple[str, ...] = (),
    visible: list[str] | None = None,
) -> tuple[list[str], list[str]]:
    """Return (masked_files, masked_dirs) existing under `home` that must be hidden in `profile`."""
    prof = normalize_profile(profile)
    if prof == "off":
        return [], []
    kre = _key_re_for(prof)
    files: set[str] = set()
    dirs: set[str] = set()

    def add_file_if_exists(p: str) -> None:
        if os.path.isfile(p):
            files.add(os.path.abspath(p))

    # 1. ~/.ssh backups + blocked SSH keys + IdentityFiles from stripped Host blocks
    ssh_dir = os.path.join(home, ".ssh")
    if os.path.isdir(ssh_dir):
        try:
            entries = sorted(os.listdir(ssh_dir))
        except OSError:
            entries = []
        for name in entries:
            full = os.path.join(ssh_dir, name)
            if name.startswith("config.") and os.path.isfile(full):
                files.add(full)
            elif kre.search(name) and os.path.isfile(full):
                files.add(full)

    for idf in extra_identity_files:
        add_file_if_exists(idf)
        add_file_if_exists(idf + ".pub")

    # 2. ~/.config broker/arm/Vertex-write credentials (fail-closed inside ~/.config/vertex/)
    cfg_dir = os.path.join(home, ".config")
    if os.path.isdir(cfg_dir):
        for exact in BLOCKED_CONFIG_EXACT_FILES:
            add_file_if_exists(os.path.join(cfg_dir, exact))
        try:
            top_entries = sorted(os.listdir(cfg_dir))
        except OSError:
            top_entries = []
        for name in top_entries:
            full = os.path.join(cfg_dir, name)
            if BLOCKED_CONFIG_TOP_RE.match(name):
                if os.path.isdir(full) and not os.path.islink(full):
                    dirs.add(full)
                elif os.path.isfile(full):
                    files.add(full)

        vertex_dir = os.path.join(cfg_dir, "vertex")
        if os.path.isdir(vertex_dir):
            try:
                v_entries = sorted(os.listdir(vertex_dir))
            except OSError:
                v_entries = []
            # A profile extra stays visible only as a plain file of this user with one link: a symlink or a hard link
            # could be another credential under the allowlisted name. One check (visible_profile_files) decides both
            # the mask exemption here and the read-only bind in build_isolation_spec.
            keep = set(visible_profile_files(home, prof) if visible is None else visible)
            for name in v_entries:
                if name in VERTEX_CONFIG_ALLOWLIST:
                    continue
                full = os.path.join(vertex_dir, name)
                if full in keep:
                    continue
                if os.path.isfile(full):
                    files.add(full)
                elif os.path.isdir(full) and not os.path.islink(full):
                    dirs.add(full)

        for sub, blocked_re in (("omp-discord", OMP_DISCORD_BLOCKED_RE), ("omp-notify", OMP_NOTIFY_BLOCKED_RE)):
            sub_dir = os.path.join(cfg_dir, sub)
            if not os.path.isdir(sub_dir):
                continue
            try:
                sub_entries = sorted(os.listdir(sub_dir))
            except OSError:
                sub_entries = []
            for name in sub_entries:
                if blocked_re.match(name):
                    full = os.path.join(sub_dir, name)
                    if os.path.isdir(full) and not os.path.islink(full):
                        dirs.add(full)
                    else:
                        add_file_if_exists(full)

    # 3. GNOME keyring store (Default_keyring.keyring, user.keystore). Sandbox consumers (gh go-keyring, chromium
    # libsecret, omp, agy, claude, gws) reach secrets only via the session D-Bus, which is disabled inside bwrap, so
    # no job needs the on-disk files; masking them stops offline reads of the encrypted store.
    keyrings_dir = os.path.join(home, KEYRINGS_DIR_REL)
    if os.path.isdir(keyrings_dir):
        # A symlinked store is masked at its real target (a tmpfs over the link itself would fail in bwrap).
        dirs.add(os.path.realpath(keyrings_dir) if os.path.islink(keyrings_dir) else keyrings_dir)

    # 4. Live TrailBase admin secrets (card bwrap-firstmate-front-deploy-host-op).
    for rel in CHIEF_TRAILDEPOT_SECRETS_RELS:
        tb_secrets = os.path.join(home, rel)
        if os.path.isdir(tb_secrets):
            dirs.add(os.path.realpath(tb_secrets) if os.path.islink(tb_secrets) else tb_secrets)
    return sorted(files), sorted(dirs)


def _plain_own_file(path: str) -> bool:
    try:
        st = os.lstat(path)
    except OSError:
        return False
    return stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()


def visible_profile_files(home: str, profile: str) -> list[str]:
    """The profile's extra ~/.config/vertex files that stay visible (bound read-only inside the sandbox, so a job
    cannot rewrite them: a rename-replace would also detach the masks of other running sandboxes)."""
    vdir = os.path.join(home, ".config", "vertex")
    return sorted(p for n in VERTEX_CONFIG_PROFILE_ALLOWLIST.get(normalize_profile(profile), frozenset())
                  if _plain_own_file(p := os.path.join(vdir, n)))


def code_roots(home: str) -> list[str]:
    """Existing code roots (real paths), read-only inside bwrap except for info["job_writable"]."""
    return _existing_real([os.path.join(home, rel) for rel in CODE_ROOT_RELS])


def _existing_real(cands: list[str]) -> list[str]:
    out: list[str] = []
    for p in cands:
        if not os.path.lexists(p):
            continue
        rp = os.path.realpath(p)
        if os.path.exists(rp) and rp not in out:
            out.append(rp)
    return out


_UNIT_PATH_LINE_RE = re.compile(r"^\s*(?:Exec[A-Za-z]*|EnvironmentFile)\s*=(.*)$")


def collect_unit_exec_paths(home: str) -> list[str]:
    """Host files that user units run: unit symlink targets plus every `%h/...` or `<home>/...` file named on an
    Exec*= or EnvironmentFile= line. Files in a deployed app dir (~/.local/share/<app>) protect the whole app dir."""
    real_home = os.path.realpath(home)
    home_res = [re.escape(real_home), re.escape(os.path.abspath(home)), "%h"]
    tok_re = re.compile(r"(?:" + "|".join(home_res) + r")(/[^\s\"';:]+)")
    found: list[str] = []
    for rel in UNIT_DIR_RELS:
        root = os.path.join(home, rel)
        if not os.path.isdir(root):
            continue
        for dirpath, dirnames, filenames in os.walk(root):
            for name in [*filenames, *dirnames]:
                full = os.path.join(dirpath, name)
                target = os.path.realpath(full)
                if not os.path.isfile(target):
                    continue
                if os.path.islink(full):
                    found.append(target)
                try:
                    with open(target, encoding="utf-8", errors="replace") as f:
                        text = f.read(256 * 1024)
                except OSError:
                    continue
                for line in text.splitlines():
                    m = _UNIT_PATH_LINE_RE.match(line)
                    if m:
                        found.extend(real_home + t for t in tok_re.findall(m.group(1)))
    return _protect_targets(found, real_home)


def _protect_targets(found: list[str], real_home: str) -> list[str]:
    """Existing files under home -> paths to protect (a file in ~/.local/share/<app> protects the whole app dir)."""
    out: list[str] = []
    for p in _existing_real(found):
        if not os.path.isfile(p) or not _is_under(p, real_home) or _is_data_file(p):
            continue
        target = p
        for parent_rel in APP_DIR_PARENTS:
            parent = os.path.join(real_home, parent_rel)
            if _is_under(p, parent) and p != parent:
                app = os.path.relpath(p, parent).split(os.sep, 1)[0]
                if os.path.isdir(os.path.join(parent, app)):
                    target = os.path.join(parent, app)
                break
        if target not in out:
            out.append(target)
    return out


CODE_EXTS = frozenset({".sh", ".bash", ".zsh", ".py", ".mjs", ".cjs", ".js", ".ts", ".mts", ".lua", ".pl", ".rb",
                       ".fish", ".env", ".service", ".timer", ".steps"})


DATA_EXTS = frozenset({".log", ".json", ".jsonl", ".db", ".sqlite", ".done", ".lock", ".pid", ".csv", ".out",
                       ".err", ".posted", ".closed", ".state", ".pause"})


def _is_data_file(path: str) -> bool:
    """State/data files (databases incl. -wal/-shm, logs, json state, markers) are never re-protected: host scripts
    name them, but the sandboxed OMP, mc and jobs write them (agent.db holds the Claude login)."""
    name = os.path.basename(path).lower()
    if name.endswith(("-wal", "-shm", "-journal")):
        return True
    return any(name.endswith(e) for e in DATA_EXTS) and not name.endswith(tuple(CODE_EXTS))


def _looks_like_code(path: str) -> bool:
    """A file a host process runs or sources: script extension, exec bit, or a shebang."""
    if os.path.splitext(path)[1].lower() in CODE_EXTS:
        return True
    try:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return True
        with open(path, "rb") as f:
            return f.read(2) == b"#!"
    except OSError:
        return False


def _home_token_re(home: str) -> re.Pattern[str]:
    """Paths under home written as <home>/x, $HOME/x, ${HOME}/x, ~/x or %h/x (group 1 = the part after home)."""
    real_home = os.path.realpath(home)
    pats = [re.escape(real_home), re.escape(os.path.abspath(home)), r"\$HOME", r"\$\{HOME\}", r"~", r"%h"]
    return re.compile(r"(?:" + "|".join(pats) + r")(/[^\s\"'`;:()$|&<>,\]\[{}]+)")


def collect_rc_and_path_targets(home: str, path_env: str = "") -> list[str]:
    """Home files that shell/session start files source or run, plus every PATH dir under home and the targets of the
    symlinks inside them (a host shell runs whatever sits first in PATH)."""
    real_home = os.path.realpath(home)
    tok_re = _home_token_re(home)
    files: list[str] = []
    for rel in RC_SCAN_RELS:
        root = os.path.join(home, rel)
        cands = [root] if os.path.isfile(root) else []
        if os.path.isdir(root):
            for dirpath, _dirs, names in os.walk(root):
                cands.extend(os.path.join(dirpath, n) for n in names)
        for c in cands:
            try:
                with open(c, encoding="utf-8", errors="replace") as f:
                    text = f.read(512 * 1024)
            except OSError:
                continue
            files.extend(real_home + t for t in tok_re.findall(text))
    dirs: list[str] = []
    for d in (path_env or "").split(os.pathsep):
        if not d or not os.path.isabs(d):
            continue
        rd = os.path.realpath(d)
        if not os.path.isdir(rd) or not _is_under(rd, real_home) or rd == real_home:
            continue
        if rd not in dirs:
            dirs.append(rd)
        try:
            names = os.listdir(rd)
        except OSError:
            names = []
        for n in names:
            full = os.path.join(rd, n)
            if os.path.islink(full):
                files.append(os.path.realpath(full))
    out = list(dirs)
    for p in _protect_targets(files, real_home):
        if p not in out:
            out.append(p)
    return out


def collect_host_protect_paths(
    home: str, *, repo_common_dirs: list[str] | tuple[str, ...] = (), path_env: str = ""
) -> list[str]:
    """Existing host paths (real paths) that stay read-only for sandboxed code AND for the host push broker's unit
    (which runs repo hooks): dotfiles, user units and the files they run, files the shell start files source, PATH
    dirs under home, git config/hooks, OMP host config and plugins, harness releases, and each authorized repo's
    `<common>/hooks`. Code roots (~/Github) are handled separately."""
    real_home = os.path.realpath(home)
    rels: list[str] = []
    for rel in HOST_PROTECT_HOME_PATHS:
        if "*" in rel:
            rels.extend(sorted(glob.glob(os.path.join(home, rel))))
        else:
            rels.append(os.path.join(home, rel))
    base = _existing_real(rels)
    roots = code_roots(home)
    hooks = _existing_real([os.path.join(c, "hooks") for c in repo_common_dirs if c])
    covered = [*roots, *(b for b in base if os.path.isdir(b))]
    extra = [p for p in (*collect_unit_exec_paths(home), *collect_rc_and_path_targets(home, path_env))
             if p != real_home and not any(_is_under(p, r) for r in covered)]
    # Follow host-run scripts one level further: a protected script that runs another home file (e.g. a unit's
    # check.sh calling ~/.local/state/mc-spawn/mc-post.py) protects that file too (up to 3 rounds).
    tok_re = _home_token_re(home)
    scanned: set[str] = set()
    frontier = [p for p in extra if os.path.isfile(p)]
    for _round in range(3):
        found: list[str] = []
        for f in frontier:
            if f in scanned or len(scanned) >= 2000:
                continue
            scanned.add(f)
            try:
                if os.path.getsize(f) > 512 * 1024:
                    continue
                with open(f, encoding="utf-8", errors="strict") as fh:
                    text = fh.read()
            except (OSError, UnicodeDecodeError):
                continue  # binaries are not scanned
            found.extend(real_home + t for t in tok_re.findall(text))
        new = [p for p in _protect_targets([f for f in found if _looks_like_code(f)], real_home)
               if p != real_home and p not in extra and not any(_is_under(p, r) for r in covered)]
        if not new:
            break
        extra.extend(new)
        frontier = [p for p in new if os.path.isfile(p)]
    never = _existing_real([os.path.join(home, rel) for rel in NEVER_PROTECT_RELS])
    out: list[str] = []
    for p in (*base, *hooks, *extra):
        if p not in out and not any(_is_under(p, n) or _is_under(n, p) for n in never):
            out.append(p)
    return out


# Protected state folders that scripts/mc-host-rename moves (card chief-internal-rename): old path -> the exact text of
# the link it leaves there (the new folder name in the same parent).
RENAMED_STATE_DIRS = {
    ".cache/fm-jobguard": "mc-jobguard",  # old-name-ok: old folder
    ".local/state/fm-spawn": "mc-spawn",  # old-name-ok: old folder
    ".local/state/fm-tabwatch": "mc-tabwatch",  # old-name-ok: old folder
}


def is_rename_link(home_dir: str, rel: str) -> bool:
    """True when ~/<rel> is the link that mc-host-rename leaves: the exact new name, and that is a real folder beside
    it with no other symlink on the way. The parents (~/.cache, ~/.local/state) are read-only in a sandbox, so a job
    cannot replace the link."""
    new = RENAMED_STATE_DIRS.get(rel)
    cand = os.path.join(home_dir, rel)
    if not new or not os.path.islink(cand) or os.readlink(cand) != new:
        return False
    target = os.path.join(os.path.dirname(cand), new)
    return not _has_symlink_component(home_dir, target) and os.path.isdir(target)


def _has_symlink_component(root: str, target: str) -> bool:
    """Return True if any path segment strictly below `root` down to `target` is a symlink."""
    root_n = os.path.normpath(os.path.abspath(root))
    target_n = os.path.normpath(os.path.abspath(target))
    if target_n == root_n or not _is_under(target_n, root_n):
        return False
    rel = os.path.relpath(target_n, root_n)
    cur = root_n
    for part in rel.split(os.sep):
        if not part or part == ".":
            continue
        cur = os.path.join(cur, part)
        if os.path.islink(cur):
            return True
    return False


def ensure_host_protect_dirs(home: str) -> None:
    """Create missing HOST_PROTECT_ENSURE_DIRS (empty, non-symlink parent must exist) so bwrap can bind them read-only,
    and missing HOME_RW_ENSURE_DIRS (0700) so the writable allow-list binds have a target."""
    for rel in HOME_RW_ENSURE_DIRS:
        p = os.path.join(home, rel)
        parent = os.path.dirname(p)
        if not _has_symlink_component(home, parent) and os.path.isdir(parent) and not os.path.lexists(p):
            try:
                os.mkdir(p, 0o700)
            except OSError:
                pass
    for rel in HOST_PROTECT_ENSURE_DIRS:
        p = os.path.join(home, rel)
        parent = os.path.dirname(p)
        if not _has_symlink_component(home, parent) and os.path.isdir(parent) and not os.path.lexists(p):
            try:
                os.mkdir(p, HOST_PROTECT_ENSURE_DIR_MODES.get(rel, 0o755))
            except OSError:
                pass


def ensure_host_protect_files(home: str) -> None:
    """Create missing HOST_PROTECT_ENSURE_FILES (empty, non-symlink parent must exist) so bwrap can bind them read-only."""
    for rel in HOST_PROTECT_ENSURE_FILES:
        p = os.path.join(home, rel)
        parent = os.path.dirname(p)
        if not _has_symlink_component(home, parent) and os.path.isdir(parent) and not os.path.lexists(p):
            try:
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(p, flags, 0o644)
                os.close(fd)
            except OSError:
                pass


_DIR_NOFOLLOW_FLAGS = (
    os.O_RDONLY
    | getattr(os, "O_DIRECTORY", 0)
    | getattr(os, "O_NOFOLLOW", 0)
    | getattr(os, "O_CLOEXEC", 0)
)


def _valid_rel_part(part: Any) -> bool:
    if not isinstance(part, str) or part in ("", ".", ".."):
        return False
    if os.sep in part or "\x00" in part:
        return False
    if os.altsep and os.altsep in part:
        return False
    return True


def _open_dir_chain_nofollow(w_real: str, rel_parts: tuple[str, ...]) -> tuple[int, int] | None:
    """Open `w_real` and each directory component in `rel_parts` using O_DIRECTORY | O_NOFOLLOW on the same device."""
    if not w_real or not isinstance(w_real, str):
        return None
    for part in rel_parts:
        if not _valid_rel_part(part):
            return None
    cur_fd = -1
    try:
        cur_fd = os.open(w_real, _DIR_NOFOLLOW_FLAGS)
        root_dev = os.fstat(cur_fd).st_dev
        for part in rel_parts:
            next_fd = os.open(part, _DIR_NOFOLLOW_FLAGS, dir_fd=cur_fd)
            os.close(cur_fd)
            cur_fd = next_fd
            if os.fstat(cur_fd).st_dev != root_dev:
                os.close(cur_fd)
                cur_fd = -1
                return None
        res_fd = cur_fd
        cur_fd = -1
        return res_fd, root_dev
    except OSError:
        return None
    finally:
        if cur_fd >= 0:
            try:
                os.close(cur_fd)
            except OSError:
                pass


def _remove_tree_at_fd(parent_fd: int, name: str, root_dev: int) -> bool:
    """Iteratively remove directory `name` under `parent_fd` using dir_fd + O_NOFOLLOW without crossing devices (Python 3.11+)."""
    if not _valid_rel_part(name):
        return False
    try:
        st = os.lstat(name, dir_fd=parent_fd)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    if not stat.S_ISDIR(st.st_mode) or st.st_dev != root_dev:
        return False
    try:
        top = os.open(name, _DIR_NOFOLLOW_FLAGS, dir_fd=parent_fd)
    except FileNotFoundError:
        return True
    except OSError:
        return False
    try:
        if os.fstat(top).st_dev != root_dev:
            os.close(top)
            return False
    except OSError:
        os.close(top)
        return False

    ok = True
    stack: list[list[Any]] = [[top, None, None]]
    try:
        while stack:
            frame = stack[-1]
            fd = frame[0]
            if frame[1] is None:
                try:
                    with os.scandir(fd) as it:
                        frame[1] = list(it)
                except OSError:
                    frame[1] = []
                    ok = False
            descended = False
            while frame[1]:
                e = frame[1].pop()
                try:
                    s = e.stat(follow_symlinks=False)
                except FileNotFoundError:
                    continue
                except OSError:
                    ok = False
                    continue
                if not stat.S_ISDIR(s.st_mode):
                    try:
                        os.unlink(e.name, dir_fd=fd)
                    except FileNotFoundError:
                        pass
                    except OSError:
                        ok = False
                    continue
                if s.st_dev != root_dev:
                    ok = False
                    continue
                try:
                    child = os.open(e.name, _DIR_NOFOLLOW_FLAGS, dir_fd=fd)
                except FileNotFoundError:
                    continue
                except OSError:
                    ok = False
                    continue
                try:
                    same_dev = os.fstat(child).st_dev == root_dev
                except OSError:
                    same_dev = False
                if not same_dev:
                    os.close(child)
                    ok = False
                    continue
                stack.append([child, None, e.name])
                descended = True
                break
            if descended:
                continue
            os.close(fd)
            stack.pop()
            if stack:
                try:
                    os.rmdir(frame[2], dir_fd=stack[-1][0])
                except FileNotFoundError:
                    pass
                except OSError:
                    ok = False
    finally:
        for frame in stack:
            try:
                os.close(frame[0])
            except OSError:
                pass

    if ok:
        try:
            os.rmdir(name, dir_fd=parent_fd)
        except FileNotFoundError:
            pass
        except OSError:
            return False
    try:
        os.lstat(name, dir_fd=parent_fd)
    except FileNotFoundError:
        return ok
    except OSError:
        return False
    return False


def _unlink_and_recreate_dir_nofollow(w_real: str, rel_parts: tuple[str, ...]) -> bool:
    """Remove and recreate `rel_parts` (ending in 'node_modules') strictly inside `w_real` with fd-anchored O_NOFOLLOW."""
    if not rel_parts or rel_parts[-1] != "node_modules":
        return False
    for part in rel_parts:
        if not _valid_rel_part(part):
            return False
    opened = _open_dir_chain_nofollow(w_real, rel_parts[:-1])
    if opened is None:
        return False
    parent_fd, root_dev = opened
    try:
        if not _remove_tree_at_fd(parent_fd, "node_modules", root_dev):
            return False
        try:
            os.mkdir("node_modules", 0o755, dir_fd=parent_fd)
        except FileExistsError:
            try:
                st = os.lstat("node_modules", dir_fd=parent_fd)
            except OSError:
                return False
            if not stat.S_ISDIR(st.st_mode) or st.st_dev != root_dev:
                return False
        except OSError:
            return False
        return True
    finally:
        os.close(parent_fd)


def worktree_dep_dirs(worktree: str, *, max_depth: int = 4) -> list[str]:
    """node_modules/.venv dirs of a job worktree (lockfile roots up to `max_depth`, skipping symlinks)."""
    if not worktree or not os.path.isdir(worktree):
        return []
    w_real = os.path.realpath(worktree)
    out: list[str] = []
    base = w_real.rstrip(os.sep).count(os.sep)
    for dirpath, dirnames, _files in os.walk(w_real, followlinks=False):
        if _has_symlink_component(w_real, dirpath):
            dirnames[:] = []
            continue
        hit = [
            d for d in dirnames
            if d in WORKTREE_DEP_DIRS and not os.path.islink(os.path.join(dirpath, d))
        ]
        out.extend(os.path.normpath(os.path.join(dirpath, d)) for d in hit)
        if dirpath.count(os.sep) - base >= max_depth - 1:
            dirnames[:] = []
        else:
            dirnames[:] = [
                d for d in dirnames
                if d not in WORKTREE_DEP_DIRS and d != ".git" and not os.path.islink(os.path.join(dirpath, d))
            ]
    return sorted(set(out))


MAX_PNPM_LOCK_BYTES = 32 * 1024 * 1024


def _read_regular_nofollow(path: str, *, max_bytes: int = MAX_PNPM_LOCK_BYTES) -> bytes | None:
    """Read a bounded regular file without blocking on FIFOs or following a final symlink."""
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > max_bytes:
            return None
        with os.fdopen(fd, "rb") as f:
            fd = -1
            data = f.read(max_bytes + 1)
            return None if len(data) > max_bytes else data
    except OSError:
        return None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass


def _read_rel_regular_nofollow(
    w_real: str,
    rel_parts: tuple[str, ...],
    *,
    max_bytes: int = MAX_PNPM_LOCK_BYTES,
) -> tuple[str, bytes | None]:
    """Read `rel_parts` under `w_real` with step-by-step O_NOFOLLOW traversal.

    Returns ("ok", data), ("missing", None) on ENOENT, or ("unsafe", None) on symlink/cross-dev/non-regular/error.
    """
    if not w_real or not rel_parts or any(not _valid_rel_part(p) for p in rel_parts):
        return "unsafe", None
    cur_fd = -1
    fd = -1
    try:
        try:
            cur_fd = os.open(w_real, _DIR_NOFOLLOW_FLAGS)
        except FileNotFoundError:
            return "missing", None
        except OSError:
            return "unsafe", None
        root_dev = os.fstat(cur_fd).st_dev
        for part in rel_parts[:-1]:
            try:
                next_fd = os.open(part, _DIR_NOFOLLOW_FLAGS, dir_fd=cur_fd)
            except FileNotFoundError:
                return "missing", None
            except OSError:
                return "unsafe", None
            os.close(cur_fd)
            cur_fd = next_fd
            if os.fstat(cur_fd).st_dev != root_dev:
                return "unsafe", None
        flags = (
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_NONBLOCK", 0)
            | getattr(os, "O_CLOEXEC", 0)
        )
        try:
            fd = os.open(rel_parts[-1], flags, dir_fd=cur_fd)
        except FileNotFoundError:
            return "missing", None
        except OSError:
            return "unsafe", None
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_dev != root_dev or st.st_size > max_bytes:
            return "unsafe", None
        with os.fdopen(fd, "rb") as f:
            fd = -1
            data = f.read(max_bytes + 1)
            return ("unsafe", None) if len(data) > max_bytes else ("ok", data)
    except OSError:
        return "unsafe", None
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if cur_fd >= 0:
            try:
                os.close(cur_fd)
            except OSError:
                pass


def _normalize_store_dir(val: Any) -> str | None:
    if not isinstance(val, str):
        return None
    if "\x00" in val or "\r" in val or "\n" in val:
        return None
    try:
        val.encode("utf-8")
    except UnicodeEncodeError:
        return None
    val = val.strip()
    return os.path.normpath(val) if val else None


def _pnpm_modules_store_dir(worktree_real: str) -> str | None:
    """Return normalized storeDir from node_modules/.modules.yaml (JSON or legacy YAML), or None if absent/unreadable/symlink."""
    status, raw = _read_rel_regular_nofollow(worktree_real, ("node_modules", ".modules.yaml"))
    if status != "ok" or raw is None:
        return None
    text = raw.decode("utf-8-sig", errors="replace")
    try:
        parsed = json.loads(text)
    except (ValueError, RecursionError):
        pass
    else:
        return _normalize_store_dir(parsed.get("storeDir")) if isinstance(parsed, dict) else None
    for line in text.splitlines():
        if line.startswith("storeDir:"):
            val = line.split(":", 1)[1].strip()
            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                val = val[1:-1]
            return _normalize_store_dir(val)
    return None


def _is_pnpm_store_dir_mismatched(worktree_real: str, expected_store_dir: str | None) -> bool:
    if not expected_store_dir:
        return False
    exp = os.path.normpath(os.path.realpath(expected_store_dir))
    got = _pnpm_modules_store_dir(worktree_real)
    if got is None:
        return False
    if not os.path.isabs(got):
        return True
    got_real = os.path.normpath(os.path.realpath(got))
    return not _is_under(got_real, exp)


def _pnpm_lock_main_document(data: bytes) -> bytes:
    """Return the project document of a pnpm-lock.yaml.

    pnpm 12 writes a leading `---` document (configDependencies/packageManagerDependencies) for repos with a pinned
    packageManager; node_modules/.pnpm/lock.yaml only ever holds the project document that follows it.
    Limit: a changed config dependency alone does not make the tree stale, so a push hook that must link it fails on the
    read-only tree until the job runs `pnpm install`.
    """
    if not data.startswith(b"---\n"):
        return data
    sep = data.find(b"\n---\n", 3)
    return data if sep < 0 else data[sep + 5:]


def is_pnpm_worktree_stale(worktree: str, *, expected_store_dir: str | None = None) -> bool:
    """True when `worktree` has a regular pnpm-lock.yaml whose project document differs from node_modules/.pnpm/lock.yaml, or whose .modules.yaml storeDir mismatches `expected_store_dir`."""
    if not worktree or not os.path.isdir(worktree):
        return False
    w_real = os.path.realpath(worktree)
    lock_status, lock_bytes = _read_rel_regular_nofollow(w_real, ("pnpm-lock.yaml",))
    if lock_status != "ok" or lock_bytes is None:
        return False
    inst_status, installed_bytes = _read_rel_regular_nofollow(w_real, ("node_modules", ".pnpm", "lock.yaml"))
    if inst_status == "unsafe":
        return False
    if inst_status == "missing" or installed_bytes is None or (
        lock_bytes != installed_bytes and _pnpm_lock_main_document(lock_bytes) != installed_bytes
    ):
        return True
    return _is_pnpm_store_dir_mismatched(w_real, expected_store_dir)


def _pins_pnpm10_or_older(worktree: str) -> bool:
    """True when the root package.json of `worktree` has a `packageManager` pin on pnpm 10 or older."""
    if not worktree or not os.path.isdir(worktree):
        return False
    status, raw = _read_rel_regular_nofollow(
        os.path.realpath(worktree), ("package.json",), max_bytes=MAX_PACKAGE_JSON_BYTES
    )
    if status != "ok" or raw is None:
        return False
    try:
        parsed = json.loads(raw.decode("utf-8-sig", errors="replace"))
    except (ValueError, RecursionError):
        return False
    pin = parsed.get("packageManager") if isinstance(parsed, dict) else None
    return isinstance(pin, str) and re.match(r"pnpm@(?:10|[1-9])(?![0-9])", pin) is not None


def _is_dir_without_outside_hardlinks(path: str, *, root: str | None = None) -> bool:
    """Fail-closed check: True only when `path` is a real non-symlink dir whose hard-linked files have ALL names inside it.

    A link between two names inside `path` is fine (esbuild's install script links its own binary). Every name is counted
    per inode; fewer names than st_nlink means a link elsewhere (host store, other checkout). A tree that changes during
    the scan could show one name twice and hide an outside link, so a dir reached twice (dir move) or an inode whose
    st_nlink or st_ctime_ns differs between two names (link, unlink, rename) also returns False. Not detected: a dir moved
    into an already listed dir before it was reached, so its files are never seen.
    """
    if not path:
        return False
    if root is not None:
        r_real = os.path.realpath(root)
        rel = os.path.relpath(path, r_real)
        if rel in ("", ".", "..") or rel.startswith(".." + os.sep) or os.path.isabs(rel):
            return False
        opened = _open_dir_chain_nofollow(r_real, tuple(rel.split(os.sep)))
        if opened is None:
            return False
        top_fd, root_dev = opened
    else:
        try:
            top_fd = os.open(path, _DIR_NOFOLLOW_FLAGS)
        except OSError:
            return False
        try:
            root_dev = os.fstat(top_fd).st_dev
        except OSError:
            os.close(top_fd)
            return False

    # Inode numbers alone are safe keys: every accepted entry is on root_dev.
    links: dict[int, tuple[int, int, int]] = {}  # st_ino -> (names seen, st_nlink, st_ctime_ns)
    seen_dirs: set[int] = set()
    # Lazy DFS frame stack ([fd, pending_entries]) bounds peak open FDs to O(depth) even for wide pnpm .pnpm trees.
    stack: list[list[Any]] = [[top_fd, None]]
    try:
        seen_dirs.add(os.fstat(top_fd).st_ino)
        while stack:
            frame = stack[-1]
            fd = frame[0]
            if frame[1] is None:
                try:
                    with os.scandir(fd) as it:
                        frame[1] = list(it)
                except OSError:
                    return False
            descended = False
            while frame[1]:
                e = frame[1].pop()
                try:
                    st = e.stat(follow_symlinks=False)
                except OSError:
                    return False
                if stat.S_ISREG(st.st_mode):
                    if st.st_nlink > 1 or st.st_ino in links:
                        names, nlink, ctime = links.get(st.st_ino, (0, st.st_nlink, st.st_ctime_ns))
                        if st.st_dev != root_dev or (st.st_nlink, st.st_ctime_ns) != (nlink, ctime) or names >= nlink:
                            return False
                        links[st.st_ino] = (names + 1, nlink, ctime)
                elif stat.S_ISDIR(st.st_mode):
                    if st.st_dev != root_dev:
                        return False
                    try:
                        child_fd = os.open(e.name, _DIR_NOFOLLOW_FLAGS, dir_fd=fd)
                    except OSError:
                        return False
                    try:
                        child_st = os.fstat(child_fd)
                        child_ok = child_st.st_dev == root_dev and child_st.st_ino not in seen_dirs
                    except OSError:
                        child_ok = False
                    if not child_ok:
                        os.close(child_fd)
                        return False
                    seen_dirs.add(child_st.st_ino)
                    stack.append([child_fd, None])
                    descended = True
                    break
            if descended:
                continue
            stack.pop()
            os.close(fd)
    except OSError:
        return False
    finally:
        for frame in stack:
            try:
                os.close(frame[0])
            except OSError:
                pass
    return all(names == nlink for names, nlink, _ctime in links.values())


def _sandbox_pnpm_store_dir(home: str | None) -> str | None:
    if not home:
        return None
    return os.path.join(os.path.realpath(home), SANDBOX_CACHE_ENV["pnpm_config_store_dir"])


def unlink_stale_pnpm_node_modules(
    worktrees: Any,
    *,
    max_depth: int = 4,
    home: str | None = None,
    only_if_hardlinked: bool = False,
) -> list[str]:
    """Remove stale hard-linked node_modules in pnpm worktrees and recreate empty dirs using fd-anchored O_NOFOLLOW traversal.

    `only_if_hardlinked` (each brokered push) keeps a tree without outside hard links unless both its lockfile and its
    store differ: such a tree cannot write to the host store, and with an equal lockfile its packages still work.
    """
    expected_store = _sandbox_pnpm_store_dir(home)
    unlinked: list[str] = []
    seen_worktrees: set[str] = set()
    for w in worktrees or ():
        if not w or not os.path.exists(os.path.join(w, ".git")):
            continue
        w_real = os.path.realpath(w)
        if w_real in seen_worktrees:
            continue
        seen_worktrees.add(w_real)
        if not is_pnpm_worktree_stale(w_real, expected_store_dir=expected_store):
            continue
        base = w_real.rstrip(os.sep).count(os.sep)
        raw_candidates: set[str] = set()
        for dirpath, dirnames, _files in os.walk(w_real, followlinks=False):
            if _has_symlink_component(w_real, dirpath):
                dirnames[:] = []
                continue
            for d in list(dirnames):
                cand = os.path.join(dirpath, d)
                if d == "node_modules" and not os.path.islink(cand) and not _has_symlink_component(w_real, cand):
                    raw_candidates.add(os.path.normpath(cand))
            if dirpath.count(os.sep) - base >= max_depth - 1:
                dirnames[:] = []
            else:
                dirnames[:] = [
                    d for d in dirnames
                    if d not in WORKTREE_DEP_DIRS and d != ".git" and not os.path.islink(os.path.join(dirpath, d))
                ]
        valid_candidates: list[tuple[str, tuple[str, ...]]] = []
        for cand in sorted(raw_candidates):
            d_real = os.path.realpath(cand)
            if not _is_under(d_real, w_real) or d_real == w_real or _has_symlink_component(w_real, cand):
                continue
            rel = os.path.relpath(cand, w_real)
            rel_parts = tuple(rel.split(os.sep))
            if not rel_parts or rel_parts[-1] != "node_modules" or any(not _valid_rel_part(p) for p in rel_parts):
                continue
            valid_candidates.append((cand, rel_parts))
        if not valid_candidates:
            continue
        if only_if_hardlinked:
            lock_and_store_differ = is_pnpm_worktree_stale(w_real) and _is_pnpm_store_dir_mismatched(w_real, expected_store)
            has_hardlinks = any(not _is_dir_without_outside_hardlinks(cand, root=w_real) for cand, _ in valid_candidates)
            if not lock_and_store_differ and not has_hardlinks:
                continue
        for _cand, rel_parts in valid_candidates:
            if _unlink_and_recreate_dir_nofollow(w_real, rel_parts):
                unlinked.append(os.path.join(w_real, *rel_parts))
    return unlinked


def _is_sandbox_pnpm_install(worktree_real: str, expected_store_dir: str | None) -> bool:
    """True when `worktree_real` has a pnpm-lock.yaml and its .modules.yaml names the sandbox-only pnpm store.

    A job can forge this file, and it describes only the root tree. The hard-link scan of each dir protects host files."""
    return (
        bool(expected_store_dir)
        and _read_rel_regular_nofollow(worktree_real, ("pnpm-lock.yaml",))[0] == "ok"
        and _pnpm_modules_store_dir(worktree_real) is not None
        and not _is_pnpm_store_dir_mismatched(worktree_real, expected_store_dir)
    )


def worktree_ro_dep_dirs(
    worktree: str, *, max_depth: int = 4, home: str | None = None, writable_job_installs: bool = False
) -> list[str]:
    """Dependency dirs in `worktree` to bind read-only.

    A node_modules dir is omitted (left writable) only when it has no hard link to a name outside it AND one of these holds:
    - pnpm deps are stale;
    - the repo pins pnpm 10 or older (whose up-to-date `pnpm install` still writes .modules.yaml);
    - `writable_job_installs` (job sandbox only, not push hooks) and the tree was installed from the sandbox store, so a
      restarted job can still run `pnpm add`.
    """
    w_real = os.path.realpath(worktree)
    deps = worktree_dep_dirs(w_real, max_depth=max_depth)
    expected_store = _sandbox_pnpm_store_dir(home)
    if (
        not is_pnpm_worktree_stale(w_real, expected_store_dir=expected_store)
        and not (_pnpm_modules_store_dir(w_real) and _pins_pnpm10_or_older(w_real))
        and not (writable_job_installs and _is_sandbox_pnpm_install(w_real, expected_store))
    ):
        return deps
    out: list[str] = []
    for d in deps:
        if os.path.basename(d) == "node_modules" and _is_dir_without_outside_hardlinks(d, root=w_real):
            continue
        out.append(d)
    return out


def ensure_node_modules_cache_dirs(worktrees: Any) -> None:
    """Create node_modules tool cache dirs (.vite, .cache, .vite-temp, .vitest-cache) via fd-anchored O_NOFOLLOW traversal."""
    seen_worktrees: set[str] = set()
    for w in worktrees or ():
        if not w or not os.path.exists(os.path.join(w, ".git")):
            continue
        w_real = os.path.realpath(w)
        if w_real in seen_worktrees:
            continue
        seen_worktrees.add(w_real)
        for d in worktree_dep_dirs(w_real):
            if os.path.basename(d) != "node_modules" or not _is_under(d, w_real) or d == w_real:
                continue
            rel = os.path.relpath(d, w_real)
            rel_parts = tuple(rel.split(os.sep))
            opened = _open_dir_chain_nofollow(w_real, rel_parts)
            if opened is None:
                continue
            nm_fd, root_dev = opened
            try:
                for c in NODE_MODULES_CACHE_DIRS:
                    if not _valid_rel_part(c):
                        continue
                    try:
                        os.mkdir(c, 0o755, dir_fd=nm_fd)
                    except FileExistsError:
                        try:
                            st = os.lstat(c, dir_fd=nm_fd)
                            if not stat.S_ISDIR(st.st_mode) or st.st_dev != root_dev:
                                continue
                        except OSError:
                            continue
                    except OSError:
                        pass
            finally:
                os.close(nm_fd)


def node_modules_cache_dirs(worktree: str, deps: list[str] | None = None) -> list[str]:
    """Return existing, non-symlink tool cache dirs strictly inside real node_modules dirs of `worktree`."""
    w_real = os.path.realpath(worktree)
    out: list[str] = []
    for d in (deps if deps is not None else worktree_dep_dirs(worktree)):
        d_real = os.path.realpath(d)
        if os.path.basename(d) != "node_modules" or os.path.islink(d) or not _is_under(d_real, w_real):
            continue
        for c in NODE_MODULES_CACHE_DIRS:
            cand = os.path.join(d, c)
            if os.path.islink(cand) or not os.path.isdir(cand):
                continue
            cand_real = os.path.realpath(cand)
            if cand_real == os.path.join(d_real, c):
                out.append(cand_real)
    return sorted(set(out))

def ensure_repo_hooks_dirs(repo_common_dirs: Any) -> None:
    """Create `<common>/hooks` (git's default, normally present) so it can be bound read-only."""
    for common in repo_common_dirs or ():
        if common and os.path.isdir(common):
            try:
                os.makedirs(os.path.join(common, "hooks"), mode=0o755, exist_ok=True)
            except OSError:
                pass


def shared_lock_paths(checkout: str, tmp_root: str | None = None) -> list[str]:
    """The lock files that mc-spawn's merge-back text names for main checkout `checkout`: `<tmp_root>/<base name of
    the checkout><suffix>` for each SHARED_LOCK_SUFFIXES entry (same naming as `merge_steps()` in scripts/mc-spawn).
    `tmp_root` None or "" means SHARED_LOCK_TMP_ROOT, read at call time (tests patch it)."""
    name = os.path.basename(os.path.normpath(checkout))
    return [os.path.join(tmp_root or SHARED_LOCK_TMP_ROOT, name + suffix) for suffix in SHARED_LOCK_SUFFIXES]


def _prepare_shared_lock_file(path: str) -> str:
    """Create `path` when absent, check it and refresh it. Returns "" when the file may be bound, else the reason.

    The checks run on an O_PATH | O_NOFOLLOW fd (no open of the content, so a planted FIFO cannot block and a planted
    symlink is seen as a symlink): a regular file owned by this user with one link (a hard link would put another file
    of this user, or its name, behind the bind). Through /proc/self/fd/<fd> the mode is set to `(mode & 0o644) |
    0o600` when that differs: owner read and write on, every execute bit and the group and other write bits off (a
    host-side `chmod` could break `flock` for jobs; the read-only bind keeps sandboxes from changing it), and the time
    stamps are set to now: systemd-tmpfiles deletes /tmp files older
    than 10 days and flock never changes time stamps, so without this a lock file that a running sandbox has bound
    could be deleted and created again as a new inode on the host."""
    try:
        os.close(os.open(path, os.O_RDONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644))
    except FileExistsError:
        pass
    except OSError as e:
        return e.strerror or str(e)
    try:
        fd = os.open(path, os.O_PATH | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError as e:
        return e.strerror or str(e)
    try:
        st = os.fstat(fd)
        if stat.S_ISLNK(st.st_mode):
            return "symlink"
        if not stat.S_ISREG(st.st_mode):
            return "not a regular file"
        if st.st_uid != os.getuid():
            return f"owned by uid {st.st_uid}, not {os.getuid()}"
        if st.st_nlink != 1:
            return f"{st.st_nlink} hard links"
        fd_path = f"/proc/self/fd/{fd}"
        mode = stat.S_IMODE(st.st_mode)
        if (mode & 0o644) | 0o600 != mode:
            os.chmod(fd_path, (mode & 0o644) | 0o600)
        os.utime(fd_path)
    except OSError as e:
        return e.strerror or str(e)
    finally:
        os.close(fd)
    return ""


def ensure_shared_lock_files(checkouts: Any, tmp_root: str | None = None) -> list[str]:
    """Create (when absent), check and refresh the shared lock files of `checkouts` on the host (see
    _prepare_shared_lock_file); return the paths that may be bound, once each, in checkout order. New files get mode
    0o644 (before the umask). A file that fails is left out with one warning line (once per path); the job then
    starts with a private lock for it, as before, and the broker's merge-ff keeps taking that lock itself."""
    out: list[str] = []
    seen: set[str] = set()
    for checkout in checkouts or ():
        if not checkout:
            continue
        for path in shared_lock_paths(checkout, tmp_root):
            if path in seen:
                continue
            seen.add(path)
            why = _prepare_shared_lock_file(path)
            if why:
                print(f"mc-isolate: WARNING: lock file {path} is not shared with this job ({why})", file=sys.stderr)
                continue
            out.append(path)
    return out


def shared_lock_binds(lock_files: Any, tmp_dir: str | None = None) -> list[str]:
    """The `lock_files` that build_bwrap_argv() binds back into the sandbox's private tmpfs at `tmp_dir`.

    Read-only file binds: `flock <file> <cmd>` (the job prompt's form; flock(1) opens the file read-only) and
    `exec 9<<file>; flock 9` lock the host inode, while the job cannot write, truncate or chmod the host file (a
    write open such as `exec 9><file>` fails with "Read-only file system"). Only regular files (lstat, no symlink)
    directly in `tmp_dir`, each once, as `<realpath(tmp_dir)>/<name>`. `tmp_dir` None means SHARED_LOCK_TMP_ROOT; ""
    or a missing directory (no private tmpfs) means no binds. The launcher passes this result to build_bwrap_argv()
    and to the push broker, which then knows that the job's own flock takes these locks (mc_host_gate merge-ff)."""
    tmp = SHARED_LOCK_TMP_ROOT if tmp_dir is None else tmp_dir
    if not tmp or not os.path.isdir(tmp):
        return []
    tmp_real = os.path.realpath(tmp)
    out: list[str] = []
    for lock in lock_files or ():
        if not lock or os.path.realpath(os.path.dirname(os.path.abspath(lock))) != tmp_real:
            continue
        src = os.path.join(tmp_real, os.path.basename(lock))
        try:
            if src in out or not stat.S_ISREG(os.lstat(src).st_mode):
                continue
        except OSError:
            continue
        out.append(src)
    return out


def _stale_pause_ts(now: float | None = None) -> float:
    return max(1.0, (time.time() if now is None else now) - STALE_PAUSE_AGE_S)


def _safe_home_rel_path(home_real: str, rel: str) -> tuple[str, ...] | None:
    """Validate a strict relative path strictly beneath `home_real`.

    Rejects non-strings, empty strings, NUL bytes, backslashes, absolute paths, and any empty/`.`/`..` segment.
    Returns the normalized path-component tuple or None.
    """
    if not isinstance(rel, str) or not rel or "\x00" in rel or "\\" in rel or os.path.isabs(rel):
        return None
    parts = tuple(rel.split("/"))
    if any(p in ("", ".", "..") for p in parts):
        return None
    cand = os.path.join(home_real, *parts)
    if cand == home_real or not _is_under(cand, home_real):
        return None
    return parts


def _classify_parent_open_err(dir_fd: int, part: str, err: OSError) -> str:
    import errno

    if err.errno == errno.ELOOP:
        return "symlink ancestor"
    if err.errno == errno.ENOTDIR:
        try:
            if stat.S_ISLNK(os.lstat(part, dir_fd=dir_fd).st_mode):
                return "symlink ancestor"
        except OSError:
            pass
        return "non-directory ancestor"
    return err.strerror or str(err)


def _open_safe_parent_dir(home_real: str, parent_parts: tuple[str, ...], *, create: bool) -> tuple[int | None, str]:
    """Open `home_real/<parent_parts>` using step-by-step `dir_fd` + `O_DIRECTORY | O_NOFOLLOW`.

    Only segments strictly below `home_real` reject symlinks (so a symlinked `$HOME` root resolved via realpath works,
    while symlinks at `.local` or `.local/state` fail closed). Every walked ancestor below `home_real` must be a
    directory owned by `os.getuid()`. Caller owns and must close the returned fd.
    """
    import errno

    dflags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | os.O_CLOEXEC
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    try:
        cur_fd = os.open(home_real, dflags)
    except OSError as e:
        return None, e.strerror or str(e)
    try:
        for part in parent_parts:
            try:
                next_fd = os.open(part, dflags | nofollow, dir_fd=cur_fd)
            except FileNotFoundError:
                if not create:
                    return None, "missing parent directory"
                try:
                    os.mkdir(part, 0o700, dir_fd=cur_fd)
                except FileExistsError:
                    pass
                except OSError as e:
                    return None, e.strerror or str(e)
                try:
                    next_fd = os.open(part, dflags | nofollow, dir_fd=cur_fd)
                except OSError as e:
                    return None, _classify_parent_open_err(cur_fd, part, e)
            except OSError as e:
                return None, _classify_parent_open_err(cur_fd, part, e)
            try:
                st = os.fstat(next_fd)
                if not stat.S_ISDIR(st.st_mode):
                    os.close(next_fd)
                    return None, "non-directory ancestor"
                if st.st_uid != os.getuid():
                    os.close(next_fd)
                    return None, f"ancestor owned by uid {st.st_uid}, not {os.getuid()}"
            except OSError as e:
                os.close(next_fd)
                return None, e.strerror or str(e)
            os.close(cur_fd)
            cur_fd = next_fd
        out_fd = cur_fd
        cur_fd = -1
        return out_fd, ""
    finally:
        if cur_fd >= 0:
            os.close(cur_fd)


def _prepare_profile_rw_file(
    home_real: str,
    rel: str,
    *,
    stale_mtime_on_create: bool = False,
    now: float | None = None,
) -> tuple[str | None, str]:
    """Create (when absent) and validate a profile-specific RW regular file under `home_real`."""
    parts = _safe_home_rel_path(home_real, rel)
    if parts is None:
        return None, "invalid relative path"
    cand = os.path.join(home_real, *parts)
    parent_parts, leaf = parts[:-1], parts[-1]
    pfd, why = _open_safe_parent_dir(home_real, parent_parts, create=True)
    if pfd is None:
        return None, why
    try:
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        try:
            cfd = os.open(leaf, os.O_RDONLY | os.O_CREAT | os.O_EXCL | nofollow | os.O_CLOEXEC, 0o600, dir_fd=pfd)
        except FileExistsError:
            pass
        except OSError as e:
            return None, e.strerror or str(e)
        else:
            try:
                if stale_mtime_on_create:
                    stale = _stale_pause_ts(now)
                    os.utime(cfd, (stale, stale))
            except OSError as e:
                try:
                    os.unlink(leaf, dir_fd=pfd)
                except OSError:
                    pass
                return None, e.strerror or str(e)
            finally:
                os.close(cfd)

        try:
            fd = os.open(leaf, os.O_PATH | nofollow | os.O_CLOEXEC, dir_fd=pfd)
        except OSError as e:
            return None, e.strerror or str(e)
        try:
            st = os.fstat(fd)
            if stat.S_ISLNK(st.st_mode):
                return None, "symlink"
            if not stat.S_ISREG(st.st_mode):
                return None, "not a regular file"
            if st.st_uid != os.getuid():
                return None, f"owned by uid {st.st_uid}, not {os.getuid()}"
            if st.st_nlink != 1:
                return None, f"{st.st_nlink} hard links"
            if os.path.realpath(cand) != cand:
                return None, "symlink"
            fd_path = f"/proc/self/fd/{fd}"
            mode = stat.S_IMODE(st.st_mode)
            norm_mode = (mode & 0o644) | 0o600
            if norm_mode != mode:
                os.chmod(fd_path, norm_mode)
        except OSError as e:
            return None, e.strerror or str(e)
        finally:
            os.close(fd)
        return cand, ""
    finally:
        os.close(pfd)


def ensure_profile_rw_files(
    home: str,
    profile: str,
    *,
    rels: Iterable[str] | None = None,
    now: float | None = None,
) -> list[str]:
    """Ensure and validate profile-specific writable regular files under `home`.

    Returns deduplicated canonical host paths that passed every safety check. Non-applicable profiles (e.g. off,
    autogrind, ingest-install when `rels` is None) return [] without touching the filesystem. Failed entries emit
    one warning to stderr and are omitted (fail-closed).
    """
    prof = normalize_profile(profile)
    want = HOME_RW_PROFILE_FILES.get(prof, ()) if rels is None else tuple(rels)
    if not want or prof == "off":
        return []
    home_real = os.path.realpath(home)
    out: list[str] = []
    seen: set[str] = set()
    for rel in want:
        key = rel if isinstance(rel, str) else repr(rel)
        if key in seen:
            continue
        seen.add(key)
        path, why = _prepare_profile_rw_file(
            home_real,
            rel,
            stale_mtime_on_create=(rel in STALE_MTIME_ON_CREATE_RELS),
            now=now,
        )
        if path is None:
            disp = os.path.join(home_real, rel) if isinstance(rel, str) and not os.path.isabs(rel) else str(rel)
            print(
                f"mc-isolate: WARNING: profile rw file {disp} is not shared with this job ({why})",
                file=sys.stderr,
            )
            continue
        if path not in out:
            out.append(path)
    return out


def _open_validated_profile_file(home_real: str, rel: str) -> tuple[str | None, int | None, os.stat_result | None]:
    """Open an existing profile file via safe `dir_fd` + `O_PATH | O_NOFOLLOW` and validate regular/uid/nlink=1.

    Returns (canonical_path, fd, stat_result) on success; caller must close `fd`. Returns (None, None, None) on any
    missing, invalid, or unsafe path.
    """
    parts = _safe_home_rel_path(home_real, rel)
    if parts is None:
        return None, None, None
    cand = os.path.join(home_real, *parts)
    parent_parts, leaf = parts[:-1], parts[-1]
    pfd, _why = _open_safe_parent_dir(home_real, parent_parts, create=False)
    if pfd is None:
        return None, None, None
    try:
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(leaf, os.O_PATH | nofollow | os.O_CLOEXEC, dir_fd=pfd)
        except OSError:
            return None, None, None
        try:
            st = os.fstat(fd)
            if (
                stat.S_ISLNK(st.st_mode)
                or not stat.S_ISREG(st.st_mode)
                or st.st_uid != os.getuid()
                or st.st_nlink != 1
                or os.path.realpath(cand) != cand
            ):
                os.close(fd)
                return None, None, None
            return cand, fd, st
        except OSError:
            os.close(fd)
            return None, None, None
    finally:
        os.close(pfd)


def profile_rw_file_binds(
    home: str,
    profile: str,
    *,
    rels: Iterable[str] | None = None,
) -> list[str]:
    """Return validated, existing profile-specific RW regular file paths under `home` for `build_bwrap_argv()`.

    Missing or unsafe files are silently omitted (fail-closed) so direct `build_bwrap_argv()` calls without
    `ensure_profile_rw_files()` remain valid. Returns [] for `off` and for profiles with no configured entries.
    """
    prof = normalize_profile(profile)
    if prof == "off":
        return []
    want = HOME_RW_PROFILE_FILES.get(prof, ()) if rels is None else tuple(rels)
    if not want:
        return []
    home_real = os.path.realpath(home)
    out: list[str] = []
    for rel in want:
        cand, fd, _st = _open_validated_profile_file(home_real, rel)
        if fd is not None:
            os.close(fd)
        if cand is not None and cand not in out:
            out.append(cand)
    return out


def snapshot_profile_pause_files(
    home: str,
    profile: str,
    *,
    bound_paths: Iterable[str] | None = None,
) -> list[tuple[str, int, int, int]]:
    """Record `(path, st_dev, st_ino, st_mtime_ns)` for bound pause files of `profile` before launching bwrap."""
    prof = normalize_profile(profile)
    entry = PROFILE_PAUSE_EXPIRY.get(prof)
    if entry is None:
        return []
    pause_rels, _lock_rel = entry
    home_real = os.path.realpath(home)
    allowed = None if bound_paths is None else set(bound_paths)
    snaps: list[tuple[str, int, int, int]] = []
    for rel in pause_rels:
        cand, fd, st = _open_validated_profile_file(home_real, rel)
        if fd is not None:
            os.close(fd)
        if cand is None or st is None:
            continue
        if allowed is not None and cand not in allowed:
            continue
        snaps.append((cand, st.st_dev, st.st_ino, st.st_mtime_ns))
    return snaps


def _inode_locked_in_proc_locks(home_real: str, lock_rel: str, *, proc_locks_path: str = "/proc/locks") -> bool:
    """Return True when `home_real/<lock_rel>` appears held in `/proc/locks` (or on any ambiguity/error).

    A missing lock file means no process holds it (returns False). Any symlink, non-regular file, hard link, foreign
    owner, or unreadable `/proc/locks` fails safe by returning True so pause expiry does not race an unknown holder.
    """
    parts = _safe_home_rel_path(home_real, lock_rel)
    if parts is None:
        return True
    cand = os.path.join(home_real, *parts)
    parent_parts, leaf = parts[:-1], parts[-1]
    pfd, why = _open_safe_parent_dir(home_real, parent_parts, create=False)
    if pfd is None:
        return why != "missing parent directory"
    try:
        nofollow = getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(leaf, os.O_PATH | nofollow | os.O_CLOEXEC, dir_fd=pfd)
        except FileNotFoundError:
            return False
        except OSError:
            return True
        try:
            st = os.fstat(fd)
            if (
                stat.S_ISLNK(st.st_mode)
                or not stat.S_ISREG(st.st_mode)
                or st.st_uid != os.getuid()
                or st.st_nlink != 1
                or os.path.realpath(cand) != cand
            ):
                return True
            dev_major = os.major(st.st_dev)
            dev_minor = os.minor(st.st_dev)
            target_ino = st.st_ino
        except OSError:
            return True
        finally:
            os.close(fd)
    finally:
        os.close(pfd)

    try:
        with open(proc_locks_path, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except OSError:
        return True

    for line in lines:
        toks = line.split()
        if toks and toks[0].endswith(":"):
            toks = toks[1:]
        if toks and toks[0] == "->":
            toks = toks[1:]
        if len(toks) < 5:
            continue
        dev_ino = toks[4].split(":")
        if len(dev_ino) != 3:
            continue
        try:
            maj = int(dev_ino[0], 16)
            minor = int(dev_ino[1], 16)
            ino = int(dev_ino[2], 10)
        except ValueError:
            continue
        if dev_major != 0:
            if maj == dev_major and minor == dev_minor and ino == target_ino:
                return True
        elif ino == target_ino:
            # Btrfs subvolumes report anonymous major==0 in stat(2) while /proc/locks shows backing i_sb->s_dev.
            return True
    return False


def expire_profile_pause_files(
    snapshots: Iterable[tuple[str, int, int, int]],
    *,
    home: str,
    profile: str = "service-deploy",
    proc_locks_path: str = "/proc/locks",
    now: float | None = None,
) -> list[str]:
    """Backdate mtime of pause files written during a completed sandbox run if the profile's guard lock is free.

    Never unlinks the file (so any concurrent sandbox keeps its bind mount attached to the same host inode) and never
    clears content. Re-checks `/proc/locks` before and after `utime` to avoid racing a newly started deploy.
    """
    prof = normalize_profile(profile)
    entry = PROFILE_PAUSE_EXPIRY.get(prof)
    if entry is None:
        return []
    pause_rels, lock_rel = entry
    snap_list = list(snapshots)
    if not snap_list:
        return []
    home_real = os.path.realpath(home)
    allowed_by_path: dict[str, str] = {}
    for rel in pause_rels:
        parts = _safe_home_rel_path(home_real, rel)
        if parts is not None:
            allowed_by_path[os.path.join(home_real, *parts)] = rel

    expired: list[str] = []
    stale = _stale_pause_ts(now)
    for path, dev, ino, before_mtime_ns in snap_list:
        rel = allowed_by_path.get(path)
        if rel is None:
            continue
        cand, fd, st1 = _open_validated_profile_file(home_real, rel)
        if cand is None or fd is None or st1 is None:
            continue
        try:
            if st1.st_dev != dev or st1.st_ino != ino or st1.st_mtime_ns <= before_mtime_ns:
                continue
            if _inode_locked_in_proc_locks(home_real, lock_rel, proc_locks_path=proc_locks_path):
                continue
            st2 = os.fstat(fd)
            if st2.st_mtime_ns != st1.st_mtime_ns:
                continue
            fd_path = f"/proc/self/fd/{fd}"
            os.utime(fd_path, (stale, stale))
            if _inode_locked_in_proc_locks(home_real, lock_rel, proc_locks_path=proc_locks_path):
                os.utime(fd_path, ns=(st2.st_atime_ns, st2.st_mtime_ns))
                continue
            expired.append(cand)
        except OSError:
            continue
        finally:
            os.close(fd)
    return expired


def _worktree_config_maybe_enabled(common: str) -> bool:
    """True when `<common>/config` may enable extensions.worktreeConfig (fail closed: an include or a read error
    counts as enabled, because the included file can set it)."""
    try:
        with open(os.path.join(common, "config"), encoding="utf-8", errors="replace") as f:
            text = f.read(1024 * 1024).lower()
    except FileNotFoundError:
        return False
    except OSError:
        return True
    return "worktreeconfig" in text or "[include" in text


def ensure_repo_config_files(repo_common_dirs: Any) -> None:
    """With extensions.worktreeConfig, git also reads `<common>/config.worktree` (main checkout) and
    `<common>/worktrees/<id>/config.worktree` (linked worktrees). Create the missing ones empty on the host, so a
    job cannot create them first (core.fsmonitor or a filter driver there runs when host git works in that tree).
    A symlink a job planted at a linked worktree's config.worktree is replaced by an empty file (no start refusal)."""
    nofollow = getattr(os, "O_NOFOLLOW", 0)
    dflags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | nofollow

    def ensure_in(dfd: int, heal_link: bool) -> None:
        # All lookups are relative to an fd opened with O_NOFOLLOW: a job swapping a dir for a symlink mid-run cannot
        # redirect the unlink or the create to another repo's file.
        try:
            st = os.lstat("config.worktree", dir_fd=dfd)
        except FileNotFoundError:
            st = None
        except OSError:
            return
        if st is not None and stat.S_ISLNK(st.st_mode) and heal_link:
            try:
                os.unlink("config.worktree", dir_fd=dfd)
            except OSError:
                return
            st = None
        if st is None:
            try:
                os.close(os.open("config.worktree", os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, 0o644,
                                 dir_fd=dfd))
            except OSError:
                pass

    for common in repo_common_dirs or ():
        if not common or not os.path.isdir(common) or not _worktree_config_maybe_enabled(common):
            continue
        try:
            cfd = os.open(common, dflags)
        except OSError:
            continue
        try:
            ensure_in(cfd, heal_link=False)
            try:
                wfd = os.open("worktrees", dflags, dir_fd=cfd)
            except OSError:
                continue
            try:
                try:
                    names = sorted(os.listdir(wfd))
                except OSError:
                    names = []
                for name in names:
                    try:
                        ifd = os.open(name, dflags, dir_fd=wfd)
                    except OSError:
                        continue  # a symlinked or vanished id dir
                    try:
                        ensure_in(ifd, heal_link=True)
                    finally:
                        os.close(ifd)
            finally:
                os.close(wfd)
        finally:
            os.close(cfd)


def repo_config_paths(repo_common_dirs: Any) -> tuple[list[str], list[str]]:
    """Git config files of the authorized repos that stay read-only in the sandbox (card bwrap-harden-review-4, H1):
    host git (mc-spawn `worktree add/remove`, `git status` in a job worktree) honors core.hooksPath, core.fsmonitor and
    filter drivers from them. Returns (strict, linked):
    - strict: `<common>/config` and, when extensions.worktreeConfig may be on, `<common>/config.worktree`. Fails closed
      (RuntimeError) on a symlink or a non-file: a job could replace the link itself.
    - linked: existing regular `<common>/worktrees/<id>/config.worktree` files (worktreeConfig on only). Job-made
      entries (a symlinked id dir or file) are skipped, never a start refusal; mc-spawn's cleanup does not trust a
      linked worktree whose config.worktree is not empty."""
    strict: list[str] = []
    linked: list[str] = []
    for common in repo_common_dirs or ():
        if not common or not os.path.isdir(common):
            continue
        cands = [os.path.join(common, "config")]
        enabled = _worktree_config_maybe_enabled(common)
        if enabled:
            cands.append(os.path.join(common, "config.worktree"))
        for p in cands:
            if not os.path.lexists(p):
                continue
            if os.path.islink(p) or os.path.islink(os.path.dirname(p)) or not os.path.isfile(p):
                raise RuntimeError(f"mc_isolate: refusing symlinked or non-file git config: {p}")
            rp = os.path.realpath(p)
            if rp not in strict:
                strict.append(rp)
        if not enabled or os.path.islink(os.path.join(common, "worktrees")):
            continue
        for p in sorted(glob.glob(os.path.join(common, "worktrees", "*", "config.worktree"))):
            if os.path.islink(os.path.dirname(p)) or os.path.islink(p) or not os.path.isfile(p):
                continue
            rp = os.path.realpath(p)
            if rp not in linked:
                linked.append(rp)
    return strict, linked


def _is_under(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def _write_if_changed(path: str, content: str, mode: int) -> bool:
    data = content.encode("utf-8")
    try:
        with open(path, "rb") as f:
            if f.read() == data:
                os.chmod(path, mode)
                return False
    except OSError:
        pass
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return True


def _copy_if_changed(src: str, dst: str, mode: int) -> bool:
    """Copy `src` to `dst` atomically; leave `dst` alone when the bytes already match."""
    try:
        if filecmp.cmp(src, dst, shallow=False):
            os.chmod(dst, mode)
            return False
    except OSError:
        pass
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=os.path.dirname(dst))
    os.close(fd)
    try:
        shutil.copyfile(src, tmp)
        os.chmod(tmp, mode)
        os.replace(tmp, dst)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return True


def systemd_guard_script(real: str) -> str:
    """The /bin/sh script mounted over SYSTEMD_MANAGER_BIN in the sandbox. `real` is the copy of the real program.

    It prevents accidents, it is no security boundary: a job can still copy real units into /tmp or run `real` itself.
    An empty SYSTEMD_UNIT_PATH entry makes systemd add its default folders, so it is refused like an unset variable.
    An option with a separate value ("--unit x") counts as a start, because the value could be "--test".
    """
    return (
        "#!/bin/sh\n"
        f"real={shlex.quote(real)}\n"
        + r"""refuse() {
  printf 'mc-isolate: systemd user manager blocked: %s.\n' "$1" >&2
  printf 'It would start the real services of this machine a second time.\n' >&2
  printf 'For a test, put your own unit files in a folder below /tmp and run:\n' >&2
  printf '  SYSTEMD_UNIT_PATH=/tmp/<folder> %s --user\n' "$0" >&2
  printf 'Links to packaged targets, such as /usr/lib/systemd/user/basic.target, are allowed.\n' >&2
  printf 'Do not copy real units there: their ExecStart runs the real program.\n' >&2
  exit 126
}
info=0
other=0
for a in "$@"; do
  case "$a" in
    --version|--help|-h|--test|--dump-configuration-items|--dump-bus-properties) info=1 ;;
    --user|--system|--no-pager|--*=*) ;;
    *) other=1 ;;
  esac
done
if [ "$info" = 1 ] && [ "$other" = 0 ]; then
  exec "$real" "$@"
fi
units=${SYSTEMD_UNIT_PATH-}
case ":$units:" in
  *::*) refuse 'SYSTEMD_UNIT_PATH is not set or has an empty entry' ;;
esac
set -f
IFS=:
for d in $units; do
  case "$d" in
    /*) ;;
    *) refuse "unit folder $d is not an absolute path" ;;
  esac
  r=$(realpath -e -- "$d" 2>/dev/null) && [ -d "$r" ] || refuse "unit folder $d does not exist"
  case "$r" in
    /tmp/?*) ;;
    *) refuse "unit folder $d is not below /tmp" ;;
  esac
  links=$(find "$r" -type l -exec realpath -m -- {} +) || refuse "cannot check the links in $d"
  bad=$(printf '%s\n' "$links" | grep -vE '^(/tmp/.*|/usr/lib/systemd/user/([^/]+\.target|systemd-exit\.service)|/dev/null|)$' | head -n 1)
  [ -z "$bad" ] || refuse "a link in $d points to $bad"
done
unset IFS
set +f
exec "$real" "$@"
"""
    )


def _ensure_blocked_empty(path: str) -> None:
    """Create a 0-byte mode-0000 file used as the bwrap bind source for masked credentials."""
    try:
        st = os.lstat(path)
        if st.st_size == 0 and (st.st_mode & 0o777) == 0:
            return
        os.unlink(path)
    except FileNotFoundError:
        pass
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-empty-", dir=parent)
    os.close(fd)
    os.chmod(tmp, 0o000)
    os.replace(tmp, path)


def disabled_tools_for(profile: str) -> tuple[str, ...]:
    prof = normalize_profile(profile)
    if prof == "off":
        return ()
    if prof == "service-deploy":
        return DISABLED_TOOLS_COMMON
    return DISABLED_TOOLS_COMMON + DISABLED_TOOLS_AUTOGRIND_EXTRA


_DEFAULT_SCHEME_PORTS = {"http": 80, "https": 443, "https+insecure": 443}


def _extract_backend_port(target: Any) -> int | None:
    if not isinstance(target, str):
        return None
    s = target.strip()
    if not s or s.lower().startswith("unix:"):
        return None
    if "://" in s:
        try:
            parsed = urllib.parse.urlsplit(s)
            port = parsed.port
        except ValueError:
            return None
        if port is None and parsed.hostname:
            port = _DEFAULT_SCHEME_PORTS.get(parsed.scheme.lower())
        return port if port is not None and 1 <= port <= 65535 else None
    try:
        port = urllib.parse.urlsplit(f"//{s}").port
    except ValueError:
        return None
    return port if port is not None and 1 <= port <= 65535 else None


def parse_tailscale_serve_ports(raw_json: str) -> list[int] | None:
    """Extract sorted unique backend ports from `tailscale serve status --json` output.

    Returns `None` when the output is empty or unparseable (unknown), or a sorted list (possibly empty) when valid.
    """
    if not raw_json or not raw_json.strip():
        return None
    try:
        data = json.loads(raw_json)
    except ValueError:
        return None
    if not isinstance(data, dict):
        return None
    ports: set[int] = set()

    def _walk(cfg: dict[str, Any]) -> None:
        tcp = cfg.get("TCP")
        if isinstance(tcp, dict):
            for entry in tcp.values():
                if isinstance(entry, dict):
                    port = _extract_backend_port(entry.get("TCPForward"))
                    if port is not None:
                        ports.add(port)
        web = cfg.get("Web")
        if isinstance(web, dict):
            for entry in web.values():
                handlers = entry.get("Handlers") if isinstance(entry, dict) else None
                if isinstance(handlers, dict):
                    for handler in handlers.values():
                        if isinstance(handler, dict):
                            port = _extract_backend_port(handler.get("Proxy"))
                            if port is not None:
                                ports.add(port)
        for nested_key in ("Foreground", "Services"):
            nested = cfg.get(nested_key)
            if isinstance(nested, dict):
                for entry in nested.values():
                    if isinstance(entry, dict):
                        _walk(entry)

    _walk(data)
    return sorted(ports)


TAILSCALED_SOCK = "/run/tailscale/tailscaled.sock"


def collect_tailscale_serve_ports(*, socket_path: str = TAILSCALED_SOCK) -> list[int] | None:
    """Query host `tailscale serve status --json` and return sorted unique backend ports (`None` on error)."""
    try:
        st = os.stat(socket_path)
        if not stat.S_ISSOCK(st.st_mode):
            return None
    except OSError:
        return None
    try:
        proc = subprocess.run(
            ["tailscale", "serve", "status", "--json"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if proc.returncode != 0:
        return None
    return parse_tailscale_serve_ports(proc.stdout)


def _format_serve_ports_env(ports: list[int] | None) -> str:
    if ports is None:
        return "unknown"
    return ",".join(str(p) for p in ports)


def profile_paths(state_dir: str, profile: str) -> dict[str, str]:
    prof = normalize_profile(profile)
    base = os.path.join(state_dir, "isolated", prof)
    return {
        "dir": base,
        "bin_dir": os.path.join(base, "bin"),
        "ssh_config": os.path.join(base, "ssh_config"),
        "etc_ssh_config": os.path.join(base, "etc_ssh_config"),
        "blocked_hosts": os.path.join(base, "blocked_hosts.sha256"),
        "blocked_empty": os.path.join(base, "blocked_empty"),
        "manifest": os.path.join(base, "manifest.json"),
        "launcher": os.path.join(base, "exec-isolated"),
        "systemd_guard": os.path.join(base, "systemd-guard"),
        "systemd_real": os.path.join(base, "systemd-real"),
        "tailscale_serve_ports": os.path.join(base, "tailscale-serve-ports.txt"),
    }


# The shims of a profile are shared: a job from before the rename runs the new shim with the old names (card
# chief-internal-rename). Every shell shim starts with this line.
OLD_ENV_SH = "".join(
    f': "${{MC_{k}:=${{FM_{k}:-}}}}"; [ -z "$MC_{k}" ] || export MC_{k}\n'  # old-name-ok: running jobs
    for k in ("PUSH_BROKER_SOCK", "PUSH_BROKER_TOKEN", "PUSH_BROKER_ACTIVE", "GH_TOKEN_FILE", "ISOLATE_BROKERED_CHECKOUTS"))


SH_HEAD = "#!/bin/sh\n" + OLD_ENV_SH


def prepare_profile(
    profile: str,
    *,
    state_dir: str,
    home: str | None = None,
    ssh_config_src: str | None = None,
    dry_run: bool = False,
    tailscale_serve_ports: list[int] | None = None,
) -> dict[str, Any]:
    """Build or refresh all runtime isolation artifacts for `profile` under `state_dir`.

    When `dry_run=True`, computes the plan and returns metadata without writing any files.
    """
    prof = normalize_profile(profile)
    home_dir = os.path.abspath(home or os.path.expanduser("~"))
    paths = profile_paths(state_dir, prof)
    if prof == "off":
        return {"profile": "off", "active": False}

    src_cfg = ssh_config_src or os.path.join(home_dir, ".ssh", "config")
    raw_cfg = ""
    if os.path.isfile(src_cfg):
        with open(src_cfg, encoding="utf-8", errors="replace") as f:
            raw_cfg = f.read()

    san = sanitize_ssh_config(raw_cfg, prof, home=home_dir)
    visible = visible_profile_files(home_dir, prof)
    masked_files, masked_dirs = collect_masked_paths(
        home_dir,
        prof,
        extra_identity_files=san["blocked_identity_files"],
        visible=visible,
    )
    serve_ports = (
        sorted({int(p) for p in tailscale_serve_ports if 1 <= int(p) <= 65535})
        if tailscale_serve_ports is not None
        else collect_tailscale_serve_ports()
    )

    info: dict[str, Any] = {
        "profile": prof,
        "active": True,
        "state_dir": os.path.abspath(state_dir),
        "home": home_dir,
        "dir": paths["dir"],
        "bin_dir": paths["bin_dir"],
        "ssh_config": paths["ssh_config"],
        "etc_ssh_config": paths["etc_ssh_config"],
        "blocked_hosts": paths["blocked_hosts"],
        "blocked_empty": paths["blocked_empty"],
        "git_shim": os.path.join(paths["bin_dir"], "git"),
        "launcher": paths["launcher"],
        "systemd_guard": paths["systemd_guard"],
        "tailscale_serve_ports": serve_ports,
        "tailscale_serve_ports_file": paths["tailscale_serve_ports"],
        "stripped_hosts": san["stripped_hosts"],
        "blocked_host_hash_count": len(san["blocked_host_hashes"]),
        "masked_files": masked_files,
        "masked_dirs": masked_dirs,
        "visible_files": visible,
        "disabled_tools": list(disabled_tools_for(prof)),
    }
    if dry_run:
        return info

    os.makedirs(paths["dir"], mode=0o700, exist_ok=True)
    os.chmod(paths["dir"], 0o700)
    os.makedirs(paths["bin_dir"], mode=0o700, exist_ok=True)
    os.chmod(paths["bin_dir"], 0o700)

    _write_if_changed(paths["ssh_config"], san["config"], 0o600)
    _write_if_changed(paths["etc_ssh_config"], ETC_SSH_CONFIG_FALLBACK, 0o644)
    hashes_text = ("\n".join(san["blocked_host_hashes"]) + "\n") if san["blocked_host_hashes"] else ""
    _write_if_changed(paths["blocked_hosts"], hashes_text, 0o600)
    _ensure_blocked_empty(paths["blocked_empty"])
    ports_text = "# unknown\n" if serve_ports is None else (("\n".join(str(p) for p in serve_ports) + "\n") if serve_ports else "")
    _write_if_changed(paths["tailscale_serve_ports"], ports_text, 0o644)

    manifest = {
        "profile": prof,
        "home": home_dir,
        "ssh_config": paths["ssh_config"],
        "etc_ssh_config": paths["etc_ssh_config"],
        "blocked_hosts": paths["blocked_hosts"],
        "blocked_empty": paths["blocked_empty"],
        "bin_dir": paths["bin_dir"],
        "tailscale_serve_ports": serve_ports,
        "tailscale_serve_ports_file": paths["tailscale_serve_ports"],
        "stripped_hosts": san["stripped_hosts"],
        "masked_files": masked_files,
        "masked_dirs": masked_dirs,
    }
    _write_if_changed(paths["manifest"], json.dumps(manifest, indent=2) + "\n", 0o600)

    self_py = os.path.abspath(__file__)
    py_exe = sys.executable or "/usr/bin/python3"

    # Network/SSH shims
    for tool in ("ssh", "scp", "sftp", "rsync"):
        shim_body = (
            SH_HEAD +
            f"exec {shlex.quote(py_exe)} {shlex.quote(self_py)} shim "
            f"--profile {shlex.quote(prof)} --state-dir {shlex.quote(os.path.abspath(state_dir))} "
            f"{shlex.quote(tool)} -- \"$@\"\n"
        )
        _write_if_changed(os.path.join(paths["bin_dir"], tool), shim_body, 0o700)

    # Fast-path POSIX /bin/sh git shim: intercepts `git [...global flags...] push ...` when
    # MC_PUSH_BROKER_SOCK is active, and `git merge` when a protected main checkout is in scope (host merge-ff op);
    # all other git commands exec real git with zero Python startup. Inside bwrap the session keyring is masked, so
    # the GitHub token for `gh auth git-credential` comes from the broker's per-session file (MC_GH_TOKEN_FILE).
    real_git = _real_system_bin("git", paths["bin_dir"])
    gh_token_env = (
        'if [ -z "${GH_TOKEN:-}" ] && [ -n "${MC_GH_TOKEN_FILE:-}" ] && [ -r "$MC_GH_TOKEN_FILE" ]; then\n'
        '  GH_TOKEN=$(cat "$MC_GH_TOKEN_FILE")\n'
        "  export GH_TOKEN\n"
        "fi\n"
    )
    if real_git:
        git_shim_body = (
            SH_HEAD +
            'if [ -n "${MC_PUSH_BROKER_SOCK:-}" ] && [ "${MC_PUSH_BROKER_ACTIVE:-0}" != "1" ]; then\n'
            "  _mc_is_push=0\n"
            "  _mc_is_merge=0\n"
            "  _mc_skip=0\n"
            '  for _mc_a in "$@"; do\n'
            '    if [ "$_mc_skip" = 1 ]; then\n'
            "      _mc_skip=0\n"
            "      continue\n"
            "    fi\n"
            '    case "$_mc_a" in\n'
            "      -C|-c|--config-env|--git-dir|--work-tree|--namespace|--super-prefix|--exec-path)\n"
            "        _mc_skip=1\n"
            "        ;;\n"
            "      -*)\n"
            "        ;;\n"
            "      push)\n"
            "        _mc_is_push=1\n"
            "        break\n"
            "        ;;\n"
            "      merge)\n"
            "        _mc_is_merge=1\n"
            "        break\n"
            "        ;;\n"
            "      *)\n"
            "        break\n"
            "        ;;\n"
            "    esac\n"
            "  done\n"
            '  if [ "$_mc_is_push" = 1 ]; then\n'
            f"    exec {shlex.quote(py_exe)} {shlex.quote(self_py)} push-client -- \"$@\"\n"
            "  fi\n"
            '  if [ "$_mc_is_merge" = 1 ] && [ -n "${MC_ISOLATE_BROKERED_CHECKOUTS:-}" ]; then\n'
            f"    exec {shlex.quote(py_exe)} {shlex.quote(self_py)} host-op git-merge -- \"$@\"\n"
            "  fi\n"
            "fi\n"
            + gh_token_env
            + f"exec {shlex.quote(real_git)} \"$@\"\n"
        )
        _write_if_changed(os.path.join(paths["bin_dir"], "git"), git_shim_body, 0o700)

    real_gh = _real_system_bin_or_none("gh", paths["bin_dir"])
    if real_gh:
        gh_shim_body = SH_HEAD + gh_token_env + f"exec {shlex.quote(real_gh)} \"$@\"\n"
        _write_if_changed(os.path.join(paths["bin_dir"], "gh"), gh_shim_body, 0o700)

    # systemd-run shim: the user manager is unreachable inside bwrap (/run/user/<uid> masked); the one host action jobs
    # still need from it, queueing a protected checkout's scripts/restart-when-idle.sh, goes through the host broker.
    real_sdr = _real_system_bin_or_none("systemd-run", paths["bin_dir"])
    if real_sdr:
        sdr_shim_body = (
            SH_HEAD +
            'if [ -n "${MC_PUSH_BROKER_SOCK:-}" ] && [ -n "${MC_ISOLATE_BROKERED_CHECKOUTS:-}" ]; then\n'
            '  case " $* " in\n'
            "    *restart-when-idle.sh*)\n"
            f"      exec {shlex.quote(py_exe)} {shlex.quote(self_py)} host-op systemd-run -- \"$@\"\n"
            "      ;;\n"
            "  esac\n"
            "fi\n"
            f"exec {shlex.quote(real_sdr)} \"$@\"\n"
        )
        _write_if_changed(os.path.join(paths["bin_dir"], "systemd-run"), sdr_shim_body, 0o700)

    # Guard over the systemd manager program (bound in build_isolation_spec). The mount hides the original path, so the
    # guard runs a copy: that works the same in bwrap and in brokered systemd-run units, without a second ordered mount.
    if os.path.isfile(SYSTEMD_MANAGER_BIN):
        _copy_if_changed(SYSTEMD_MANAGER_BIN, paths["systemd_real"], 0o700)
        _write_if_changed(paths["systemd_guard"], systemd_guard_script(paths["systemd_real"]), 0o700)

    # OpenBB rig ingest install shim (ingest-install profile only): routes install.sh through the confined host broker.
    ii_shim = os.path.join(paths["bin_dir"], "vertex-openbb-install")
    if prof == "ingest-install":
        ii_shim_body = (
            SH_HEAD +
            f"exec {shlex.quote(py_exe)} {shlex.quote(self_py)} host-op ingest-install -- \"$@\"\n"
        )
        _write_if_changed(ii_shim, ii_shim_body, 0o700)
    else:
        try:
            os.unlink(ii_shim)
        except FileNotFoundError:
            pass

    # Rig mc-dashboard deploy and mc-front systemctl shims (service-deploy profile only;
    # card bwrap-firstmate-front-deploy-host-op).
    fd_deploy_shim = os.path.join(paths["bin_dir"], "mc-dashboard-deploy")
    sc_shim = os.path.join(paths["bin_dir"], "systemctl")
    if prof == "service-deploy":
        fd_deploy_body = (
            SH_HEAD +
            f"exec {shlex.quote(py_exe)} {shlex.quote(self_py)} host-op mc-dashboard-deploy -- \"$@\"\n"
        )
        _write_if_changed(fd_deploy_shim, fd_deploy_body, 0o700)
        real_sc = _real_system_bin_or_none("systemctl", paths["bin_dir"])
        sc_fallback = (
            f"exec {shlex.quote(real_sc)} \"$@\"\n"
            if real_sc
            else "printf 'mc-isolate: systemctl binary not found\\n' >&2\nexit 127\n"
        )
        sc_shim_body = (
            SH_HEAD +
            'if [ -n "${MC_PUSH_BROKER_SOCK:-}" ] && [ "${MC_PUSH_BROKER_ACTIVE:-0}" != "1" ]'
            ' && [ -n "${MC_ISOLATE_BROKERED_CHECKOUTS:-}" ]; then\n'
            '  case " $* " in\n'
            "    *mc-front*|*mc-trailbase*|*firstmate-front*|*firstmate-trailbase*)\n"  # old-name-ok: running jobs
            f"      exec {shlex.quote(py_exe)} {shlex.quote(self_py)} host-op mc-front-systemctl -- \"$@\"\n"
            "      ;;\n"
            "  esac\n"
            "fi\n"
            + sc_fallback
        )
        _write_if_changed(sc_shim, sc_shim_body, 0o700)
    else:
        for stale in (fd_deploy_shim, sc_shim):
            try:
                os.unlink(stale)
            except FileNotFoundError:
                pass

    # Disabled trading/broker/engine CLI shims
    want_disabled = set(disabled_tools_for(prof))
    all_disabled = set(DISABLED_TOOLS_COMMON) | set(DISABLED_TOOLS_AUTOGRIND_EXTRA)
    for tool in sorted(all_disabled):
        p = os.path.join(paths["bin_dir"], tool)
        if tool in want_disabled:
            stub = (
                SH_HEAD +
                f"printf 'mc-isolate (profile=%s): %s is disabled in auto-started jobs\\n' "
                f"{shlex.quote(prof)} {shlex.quote(tool)} >&2\n"
                "exit 126\n"
            )
            _write_if_changed(p, stub, 0o700)
        else:
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass

    # Standalone bwrap+env launcher used by ~/.bashrc omp() hook (or direct callers).
    launcher_body = (
        SH_HEAD +
        f"exec {shlex.quote(py_exe)} {shlex.quote(self_py)} exec "
        f"--profile {shlex.quote(prof)} --state-dir {shlex.quote(os.path.abspath(state_dir))} "
        f"--home {shlex.quote(home_dir)} -- \"$@\"\n"
    )
    _write_if_changed(paths["launcher"], launcher_body, 0o700)
    return info


def _prepend_path(bin_dir: str, existing_path: str) -> str:
    parts = [p for p in existing_path.split(":") if p and p != bin_dir]
    return ":".join([bin_dir, *parts])


def resolve_repo_common_dir(path: str | None) -> str | None:
    """Resolve a repo/worktree path to its canonical git-common-dir for push-broker scoping."""
    import mc_push_broker

    return mc_push_broker.resolve_repo_common_dir(path)


def with_old_env_names(env: dict[str, str]) -> dict[str, str]:
    """`env` plus each MC_X under its old name. ~/.bashrc and the harness of a host that is not updated yet read the old
    names to start a pane in its sandbox (card chief-internal-rename). mc_env drops them again in our own commands."""
    return env | {"FM_" + k[3:]: v for k, v in env.items() if k.startswith("MC_")}  # old-name-ok: old readers


def herdr_env_args(
    info: dict[str, Any],
    *,
    base_env: dict[str, str] | None = None,
    allowed_repo: str | None = None,
) -> list[str]:
    """Return `["--env", "K=V", ...]` flags for `herdr tab/workspace create`."""
    if not info or not info.get("active"):
        return []
    env = os.environ if base_env is None else base_env
    bin_dir = info["bin_dir"]
    cur_path = env.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    pairs: list[tuple[str, str]] = [
        ("MC_AUTOGRIND_ISOLATED", "1"),
        ("MC_CAPABILITY_PROFILE", info["profile"]),
        ("MC_ISOLATED_SSH_CONFIG", info["ssh_config"]),
        ("MC_ISOLATE_BIN_DIR", bin_dir),
        ("MC_ISOLATE_EXEC", info["launcher"]),
        ("GIT_SSH_COMMAND", os.path.join(bin_dir, "ssh")),
        ("RSYNC_RSH", os.path.join(bin_dir, "ssh")),
        ("PATH", _prepend_path(bin_dir, cur_path)),
        ("MC_TAILSCALE_SERVE_PORTS", _format_serve_ports_env(info.get("tailscale_serve_ports"))),
    ]
    if info.get("tailscale_serve_ports_file"):
        pairs.append(("MC_TAILSCALE_SERVE_PORTS_FILE", info["tailscale_serve_ports_file"]))
    if allowed_repo:
        pairs.append(("MC_ISOLATE_ALLOWED_REPO", allowed_repo))
    pairs = list(with_old_env_names(dict(pairs)).items())
    scrub: list[str] = list(STATIC_SCRUB_ENV_VARS)
    for k in sorted(env.keys()):
        if is_blocked_env_var(k) and k not in scrub:
            scrub.append(k)
    for k in scrub:
        pairs.append((k, ""))
    out: list[str] = []
    for k, v in pairs:
        out.extend(["--env", f"{k}={v}"])
    return out


def _extract_host_token(spec: str) -> str | None:
    """Extract hostname from `[user@]host`, `ssh://[user@]host[:port]/...`, `[user@]host:path`, `[ipv6]:port`."""
    s = spec.strip()
    if not s:
        return None
    m = re.match(r"^(?:ssh|scp|sftp|rsync)://([^/]+)", s, re.I)
    if m:
        s = m.group(1)
    if "@" in s:
        s = s.rsplit("@", 1)[1]
    if s.startswith("["):
        end = s.find("]")
        if end > 1:
            return s[1:end]
    # Remove :path or ::module or :port
    if ":" in s:
        s = s.split(":", 1)[0]
    return s.strip() or None


def _is_remote_scp_arg(arg: str) -> bool:
    if not arg or arg.startswith("-") or arg.startswith("/") or arg.startswith("./") or arg.startswith("../"):
        return False
    if re.match(r"^(?:scp|sftp|ssh)://", arg, re.I):
        return True
    colon = arg.find(":")
    if colon <= 0:
        return False
    slash = arg.find("/")
    return slash == -1 or colon < slash


def _is_remote_rsync_arg(arg: str) -> bool:
    if not arg or arg.startswith("-") or arg.startswith("/") or arg.startswith("./") or arg.startswith("../"):
        return False
    if re.match(r"^rsync://", arg, re.I):
        return True
    colon = arg.find(":")
    if colon <= 0:
        return False
    slash = arg.find("/")
    return slash == -1 or colon < slash


def _host_is_blocked(host: str | None, profile: str, blocked_hashes: set[str]) -> bool:
    if not host:
        return False
    h = host.strip().lower()
    if not h:
        return False
    if _host_re_for(profile).search(h):
        return True
    if _hash_host(h) in blocked_hashes:
        return True
    return False


def _key_path_is_blocked(path_str: str, profile: str) -> bool:
    if not path_str:
        return False
    base = os.path.basename(path_str)
    if base.startswith("config"):
        return True
    return bool(_key_re_for(profile).search(base) or _key_re_for(profile).search(path_str))


def _load_blocked_hashes(path: str) -> set[str]:
    if not os.path.isfile(path):
        return set()
    try:
        with open(path, encoding="utf-8") as f:
            return {ln.strip().lower() for ln in f if ln.strip()}
    except OSError:
        return set()


def check_ssh_like_args(
    tool: str,
    argv: list[str],
    *,
    profile: str,
    ssh_config: str,
    blocked_hashes: set[str],
    bin_dir: str | None = None,
) -> tuple[bool, str, list[str]]:
    """Validate and rewrite argv for ssh/scp/sftp/rsync shims.

    Returns (allowed, reason_if_blocked, exec_args_without_binary).
    """
    prof = normalize_profile(profile)
    if tool == "rsync":
        return _check_rsync_args(argv, prof, ssh_config, blocked_hashes, bin_dir=bin_dir)

    opts_with_arg = (
        SSH_OPTS_WITH_ARG if tool == "ssh"
        else SCP_OPTS_WITH_ARG if tool == "scp"
        else SFTP_OPTS_WITH_ARG
    )
    want_cfg_real = os.path.realpath(ssh_config)
    pos: list[str] = []
    i = 0
    end_opts = False
    while i < len(argv):
        a = argv[i]
        if end_opts or not a.startswith("-") or a == "-":
            pos.append(a)
            # For `ssh`, everything after the destination hostname is the remote command.
            if tool == "ssh":
                break
            i += 1
            continue
        if a == "--":
            end_opts = True
            i += 1
            continue

        # Parse short option cluster (e.g. -oFoo=bar, -F path, -vvv)
        j = 1
        while j < len(a):
            ch = a[j]
            if ch in opts_with_arg:
                if j + 1 < len(a):
                    opt_val = a[j + 1:]
                elif i + 1 < len(argv):
                    i += 1
                    opt_val = argv[i]
                else:
                    opt_val = ""
                if ch == "F":
                    if os.path.realpath(os.path.expanduser(opt_val)) != want_cfg_real:
                        return False, f"custom -F config override ({opt_val!r}) is blocked", []
                elif ch == "i":
                    if _key_path_is_blocked(opt_val, prof):
                        return False, f"restricted identity file ({os.path.basename(opt_val)}) is blocked", []
                elif ch == "J":
                    for hop in opt_val.split(","):
                        if _host_is_blocked(_extract_host_token(hop), prof, blocked_hashes):
                            return False, f"restricted ProxyJump target ({hop!r}) is blocked", []
                elif ch == "o":
                    d = _parse_ssh_directive(opt_val)
                    if d and d[0] in SSH_BLOCKED_DIRECTIVE_KEYS:
                        dk, dv = d
                        if dk == "include":
                            return False, "restricted -o Include override is blocked", []
                        if dk == "identityfile" and _key_path_is_blocked(dv, prof):
                            return False, f"restricted -o IdentityFile ({os.path.basename(dv)}) is blocked", []
                        if dk in ("hostname", "hostkeyalias", "proxyjump"):
                            for hop in dv.split(","):
                                if _host_is_blocked(_extract_host_token(hop), prof, blocked_hashes):
                                    return False, f"restricted -o {dk} target is blocked", []
                        if dk == "proxycommand":
                            if _host_re_for(prof).search(dv):
                                return False, "restricted -o ProxyCommand is blocked", []
                            for tok in re.split(r"[\s:@,/]+", dv):
                                if tok and _hash_host(tok) in blocked_hashes:
                                    return False, "restricted -o ProxyCommand target is blocked", []
                break
            j += 1
        i += 1

    # Check destination host(s)
    if tool in ("ssh", "sftp"):
        if pos:
            host = _extract_host_token(pos[0])
            if _host_is_blocked(host, prof, blocked_hashes):
                return False, f"restricted {tool} host target is blocked", []
    elif tool == "scp":
        for p in pos:
            if _is_remote_scp_arg(p):
                host = _extract_host_token(p)
                if _host_is_blocked(host, prof, blocked_hashes):
                    return False, "restricted scp host target is blocked", []

    return True, "", ["-F", ssh_config, *argv]


def _check_rsync_args(
    argv: list[str],
    profile: str,
    ssh_config: str,
    blocked_hashes: set[str],
    *,
    bin_dir: str | None = None,
) -> tuple[bool, str, list[str]]:
    i = 0
    end_opts = False
    while i < len(argv):
        a = argv[i]
        if end_opts:
            if _is_remote_rsync_arg(a) and _host_is_blocked(_extract_host_token(a), profile, blocked_hashes):
                return False, "restricted rsync host target is blocked", []
            i += 1
            continue
        if a == "--":
            end_opts = True
            i += 1
            continue
        if a in ("-e", "--rsh"):
            rsh_val = argv[i + 1] if i + 1 < len(argv) else ""
            if not _rsh_cmd_allowed(rsh_val, profile, ssh_config, blocked_hashes, bin_dir=bin_dir):
                return False, "custom rsync -e/--rsh bypassing isolation is blocked", []
            i += 2
            continue
        if a.startswith("--rsh=") or (a.startswith("-e") and len(a) > 2):
            rsh_val = a.split("=", 1)[1] if a.startswith("--rsh=") else a[2:]
            if not _rsh_cmd_allowed(rsh_val, profile, ssh_config, blocked_hashes, bin_dir=bin_dir):
                return False, "custom rsync -e/--rsh bypassing isolation is blocked", []
            i += 1
            continue
        if not a.startswith("-"):
            if _is_remote_rsync_arg(a) and _host_is_blocked(_extract_host_token(a), profile, blocked_hashes):
                return False, "restricted rsync host target is blocked", []
        i += 1
    return True, "", list(argv)


def _rsh_cmd_allowed(
    rsh_val: str,
    profile: str,
    ssh_config: str,
    blocked_hashes: set[str],
    *,
    bin_dir: str | None = None,
) -> bool:
    try:
        toks = shlex.split(rsh_val)
    except ValueError:
        return False
    if not toks:
        return False
    allowed_bins = {"ssh"}
    if bin_dir:
        allowed_bins.add(os.path.join(bin_dir, "ssh"))
        allowed_bins.add(os.path.realpath(os.path.join(bin_dir, "ssh")))
    if toks[0] not in allowed_bins and os.path.realpath(toks[0]) not in allowed_bins:
        return False
    ok, _, _ = check_ssh_like_args(
        "ssh",
        toks[1:],
        profile=profile,
        ssh_config=ssh_config,
        blocked_hashes=blocked_hashes,
        bin_dir=bin_dir,
    )
    return ok

def _real_system_bin(tool: str, exclude_dir: str) -> str:
    for candidate in (f"/usr/bin/{tool}", f"/bin/{tool}", f"/usr/local/bin/{tool}"):
        if os.path.isfile(candidate) and os.access(candidate, os.X_OK):
            return candidate
    ex_real = os.path.realpath(exclude_dir)
    for d in (os.environ.get("PATH") or "").split(":"):
        if not d or os.path.realpath(d) == ex_real:
            continue
        p = os.path.join(d, tool)
        if os.path.isfile(p) and os.access(p, os.X_OK):
            return p
    raise FileNotFoundError(f"system binary not found for {tool}")


def _real_system_bin_or_none(tool: str, exclude_dir: str) -> str | None:
    try:
        return _real_system_bin(tool, exclude_dir) or None
    except FileNotFoundError:
        return None


def run_shim(tool: str, argv: list[str], *, profile: str, state_dir: str) -> int:
    prof = normalize_profile(profile)
    paths = profile_paths(state_dir, prof)
    blocked_hashes = _load_blocked_hashes(paths["blocked_hosts"])
    ok, why, exec_args = check_ssh_like_args(
        tool,
        argv,
        profile=prof,
        ssh_config=paths["ssh_config"],
        blocked_hashes=blocked_hashes,
        bin_dir=paths["bin_dir"],
    )
    if not ok:
        print(f"mc-isolate (profile={prof}): {why}", file=sys.stderr)
        return 126
    real_bin = _real_system_bin(tool, paths["bin_dir"])
    env = dict(os.environ)
    for k in list(env.keys()):
        if is_blocked_env_var(k):
            env.pop(k, None)
    if tool == "rsync":
        env["RSYNC_RSH"] = os.path.join(paths["bin_dir"], "ssh")
    os.execve(real_bin, [real_bin, *exec_args], env)
    return 127  # unreachable


def bwrap_available() -> bool:
    global _BWRAP_OK_CACHE
    if os.environ.get("MC_ISOLATE_NO_BWRAP") == "1":
        return False
    if _BWRAP_OK_CACHE is not None:
        return _BWRAP_OK_CACHE
    if not shutil.which("bwrap"):
        _BWRAP_OK_CACHE = False
        return False
    try:
        p = subprocess.run(
            ["bwrap", "--dev-bind", "/", "/", "--", "true"],
            capture_output=True,
            timeout=5,
        )
        _BWRAP_OK_CACHE = p.returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        _BWRAP_OK_CACHE = False
    return _BWRAP_OK_CACHE


def build_isolation_spec(info: dict[str, Any], *, env: dict[str, str] | None = None) -> dict[str, Any]:
    """Compute the shared mount/mask/env specification used by both bwrap and systemd-run push broker."""
    cur_env = os.environ if env is None else env
    home_dir = info["home"]
    bin_dir = info["bin_dir"]

    ro_binds: list[tuple[str, str]] = []
    tmpfs_dirs: list[str] = []
    masked_files: list[str] = []
    seen_dests: set[str] = set()

    def add_ro(src: str, dest: str) -> None:
        real_dest = os.path.realpath(dest)
        if real_dest in seen_dests or not os.path.exists(real_dest):
            return
        seen_dests.add(real_dest)
        ro_binds.append((os.path.realpath(src), real_dest))

    def add_tmpfs(dest: str) -> None:
        real_dest = os.path.realpath(dest)
        if real_dest in seen_dests or not os.path.isdir(real_dest):
            return
        seen_dests.add(real_dest)
        tmpfs_dirs.append(real_dest)

    if os.path.isfile("/etc/ssh/ssh_config"):
        add_ro(info["etc_ssh_config"], "/etc/ssh/ssh_config")
    if os.path.isdir("/etc/ssh/ssh_config.d"):
        add_tmpfs("/etc/ssh/ssh_config.d")

    user_ssh_cfg = os.path.join(home_dir, ".ssh", "config")
    if os.path.isfile(user_ssh_cfg):
        add_ro(info["ssh_config"], user_ssh_cfg)

    # Make the profile directory read-only inside the namespace so isolated jobs cannot tamper with shims/hashes.
    if os.path.isdir(info["dir"]):
        add_ro(info["dir"], info["dir"])

    # No second systemd user manager with the real units (card sandbox-systemd-user-guard). A host update of systemd
    # replaces the program file and detaches this mount in open sandboxes; the next sandbox start restores it.
    guard = info.get("systemd_guard")
    if guard and os.path.isfile(guard):
        add_ro(guard, SYSTEMD_MANAGER_BIN)

    for f in info.get("masked_files") or []:
        if os.path.isfile(f):
            real_f = os.path.realpath(f)
            if real_f not in seen_dests:
                seen_dests.add(real_f)
                masked_files.append(real_f)

    for d in info.get("masked_dirs") or []:
        add_tmpfs(d)

    # Profile extras (ingest-install: openbb.env, openbb-key) stay visible but read-only.
    for f in info.get("visible_files") or []:
        add_ro(f, f)

    # Mask disabled trading/broker CLIs directly in ~/.local/bin (resolving symlinks) so direct-path calls are blocked.
    local_bin = os.path.join(home_dir, ".local", "bin")
    for tool in disabled_tools_for(info["profile"]):
        target = os.path.join(local_bin, tool)
        stub = os.path.join(bin_dir, tool)
        if os.path.isfile(target) and os.path.isfile(stub):
            add_ro(stub, target)

    cur_path = cur_env.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    base_set_env = {
        "MC_ISOLATE_ACTIVE": "1",
        "MC_AUTOGRIND_ISOLATED": "1",
        "MC_CAPABILITY_PROFILE": info["profile"],
        "MC_ISOLATED_SSH_CONFIG": info["ssh_config"],
        "MC_ISOLATE_BIN_DIR": bin_dir,
        "GIT_SSH_COMMAND": os.path.join(bin_dir, "ssh"),
        "RSYNC_RSH": os.path.join(bin_dir, "ssh"),
        "PATH": _prepend_path(bin_dir, cur_path),
        "MC_TAILSCALE_SERVE_PORTS": _format_serve_ports_env(info.get("tailscale_serve_ports")),
        "DBUS_SESSION_BUS_ADDRESS": DBUS_DISABLED_ADDRESS,
        # Worktree node_modules and ~/.local/share/pnpm are read-only in bwrap and the push broker;
        # prevent pnpm from auto-running `pnpm install` before `pnpm run`/`pnpm exec` (e.g. pre-push hooks).
        "pnpm_config_verify_deps_before_run": "false",
    }
    if info.get("tailscale_serve_ports_file"):
        base_set_env["MC_TAILSCALE_SERVE_PORTS_FILE"] = info["tailscale_serve_ports_file"]
    base_set_env = with_old_env_names(base_set_env)
    pnpm10_env = PNPM10_CACHE_ENV if any(_pins_pnpm10_or_older(w) for w in info.get("job_writable") or ()) else {}
    for k, rel in {**SANDBOX_CACHE_ENV, **pnpm10_env}.items():
        base_set_env[k] = os.path.join(os.path.realpath(home_dir), rel) if "/" in rel else rel
    # Also scrub uppercase/mixed-case variants of pnpm_config_verify_deps_before_run (pnpm 12 lets
    # PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN override the lowercase key); kept out of STATIC_SCRUB_ENV_VARS
    # so herdr_env_args() and the env-shim fallback stay unchanged.
    unset_keys = set(STATIC_SCRUB_ENV_VARS) | {"PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN"}
    for k in cur_env.keys():
        if is_blocked_env_var(k) or (
            k.lower() == "pnpm_config_verify_deps_before_run" and k != "pnpm_config_verify_deps_before_run"
        ) or (k.lower() in pnpm10_env and k not in pnpm10_env):  # pnpm 10 reads npm_config_* in any case
            unset_keys.add(k)

    return {
        "ro_binds": ro_binds,
        "tmpfs_dirs": tmpfs_dirs,
        "masked_files": masked_files,
        "host_protect": collect_host_protect_paths(
            home_dir, repo_common_dirs=tuple(info.get("repo_common_dirs") or ()), path_env=cur_env.get("PATH") or ""
        ),
        "code_protect": code_roots(home_dir),
        "job_writable": [os.path.realpath(p) for p in (info.get("job_writable") or []) if os.path.isdir(p)],
        "base_set_env": base_set_env,
        "unset_env": sorted(unset_keys),
    }


def _legacy_tiocsti_enabled() -> bool:
    try:
        with open("/proc/sys/dev/tty/legacy_tiocsti", encoding="ascii") as f:
            return f.read().strip() != "0"
    except OSError:
        return True  # older kernels without the switch always allow TIOCSTI


def _user_sockets(root: str, *, max_depth: int, skip: list[str]) -> list[str]:
    """User-owned Unix sockets under `root` (bounded walk; skips `skip` trees, .git and dependency dirs)."""
    out: list[str] = []
    if not os.path.isdir(root):
        return out
    base = root.rstrip(os.sep).count(os.sep)
    uid = os.getuid()
    for dirpath, dirnames, filenames in os.walk(root):
        if dirpath.count(os.sep) - base >= max_depth:
            dirnames[:] = []
        dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", ".venv", "sessions", "blobs",
                                                        "session-owners")
                       and not any(_is_under(os.path.join(dirpath, d), s) for s in skip)]
        for n in filenames:
            p = os.path.join(dirpath, n)
            try:
                st = os.lstat(p)
            except OSError:
                continue
            if stat.S_ISSOCK(st.st_mode) and st.st_uid == uid:
                out.append(p)
    return out


HOME_SOCKET_SCAN_SKIP = ("Github", "Games", ".steam", ".local/share/Steam", ".cache", ".npm", ".local/share/mise", ".codex",
                         ".local/share/uv", ".omp/agent/sessions")


def home_control_sockets(home: str, *, skip: list[str]) -> list[str]:
    """Host control endpoints to hide: ~/.omp/run, ~/.omp/ssh-control and every dir under $HOME that holds a user
    socket (read-only does not stop connect(); the dir is hidden so a socket the host re-creates stays hidden too).
    A socket directly in $HOME or in a writable root is returned as the file itself."""
    real_home = os.path.realpath(home)
    # Former writable trees stay scan roots (card bwrap-writable-allowlist): a read-only bind does not stop connect(),
    # so sockets in read-only ~/.cache (keyring-*), ~/.omp (browser-relay) or ~/.local/state must still be hidden.
    roots = (*HOME_RW_RELS, ".cache", ".local/state", ".omp", "Documents")
    rw = [p for p in _existing_real([os.path.join(real_home, rel) for rel in roots]) if p != real_home]
    out = _existing_real([os.path.join(real_home, rel) for rel in HOME_RW_EXCEPT_TMPFS_RELS])
    fixed = list(out)
    skip_all = [*skip, *fixed, *(os.path.join(real_home, r) for r in HOME_SOCKET_SCAN_SKIP)]
    socks = _user_sockets(real_home, max_depth=4, skip=skip_all)
    for r in rw:
        if os.path.isdir(r):
            socks += _user_sockets(r, max_depth=4, skip=[*skip, *fixed])
    for sock in sorted(set(socks)):
        parent = os.path.dirname(sock)
        target = sock if (parent in rw or parent == real_home) else parent
        if target not in out and not any(_is_under(target, f) for f in fixed):
            out.append(target)
    return out


def mandatory_ro_paths(
    home_dir: str,
    regions: list[str],
    *,
    require_under_regions: bool = False,
) -> list[str]:
    """Validate and return mandatory read-only paths from HOME_RW_EXCEPT_RO_RELS under `home_dir`.

    Fails closed (RuntimeError) if any protected target or intermediate ancestor under `home_dir` is a symlink
    (live or dangling), or if `require_under_regions=True` and an ensured protected directory is missing under an
    existing writable parent in `regions`.
    """
    out: list[str] = []
    for rel in (*HOME_RW_EXCEPT_RO_RELS, *RENAMED_STATE_DIRS):  # the old folder names stay protected too
        cand = os.path.join(home_dir, rel)
        if _has_symlink_component(home_dir, cand) and not is_rename_link(home_dir, rel):
            raise RuntimeError(f"mc_isolate: refusing symlinked protected path: {cand}")
        if os.path.exists(cand):
            if rel in HOST_PROTECT_ENSURE_DIRS and not os.path.isdir(cand):
                raise RuntimeError(f"mc_isolate: refusing non-directory protected path: {cand}")
            rp = os.path.realpath(cand)
            if rp not in out:
                out.append(rp)
        elif (
            require_under_regions
            and rel in HOST_PROTECT_ENSURE_DIRS
            and any(_is_under(os.path.dirname(cand), r) for r in regions)
            and os.path.isdir(os.path.dirname(cand))
        ):
            raise RuntimeError(f"mc_isolate: mandatory protected dir missing under writable region: {cand}")
    return out


def pin_inside(dests: list[str], regions: list[str]) -> list[str]:
    """Ancestors of `dests` strictly inside a writable region (and not themselves a dest): self-bind them so sandboxed
    code cannot rename a parent and move a read-only bind or mask away (rename(2) refuses only on mount points)."""
    dest_set = set(dests) | set(regions)
    pins: set[str] = set()
    for d in dests:
        region = next((r for r in sorted(regions, key=len, reverse=True) if _is_under(d, r) and d != r), None)
        if region is None:
            continue
        cur = os.path.dirname(d)
        while cur != region and _is_under(cur, region):
            if cur not in dest_set and os.path.isdir(cur):
                pins.add(cur)
            cur = os.path.dirname(cur)
    return sorted(pins, key=lambda p: (p.count(os.sep), p))


def build_bwrap_argv(
    info: dict[str, Any],
    cmd: list[str],
    *,
    env: dict[str, str] | None = None,
    extra_env: dict[str, str] | None = None,
    unset_env: tuple[str, ...] | list[str] | None = None,
    extra_ro_binds: list[tuple[str, str]] | None = None,
    herdr_proxy_sock: str | None = None,
    runtime_dir: str | None = None,
    tmp_dir: str | None = None,
    own_session_dir: str | None = None,
    require_mandatory_ro: bool = False,
    netns_fds: tuple[int, int] | None = None,
    shared_lock_files: list[str] | tuple[str, ...] | None = None,
) -> list[str]:
    """Build the `bwrap` command array for an already-prepared profile `info` (default deny for $HOME).

    Mount order matters (bwrap applies operations in argv order and later mounts cover earlier ones):
    1. own PID namespace and /proc; `--dev-bind / /`; private 0700 tmpfs over /run/user/<uid> (session D-Bus, systemd
       --user, keyring, gnupg, Hyprland, Wayland), a private /tmp (host tmux, SSH ControlMaster, X11, Chrome and
       Herdr client sockets) with only the host's shared repo lock files (`shared_lock_files`) bound back into it
       read-only, and empty mounts over HOST_DAEMON_SOCKET_DIRS/FILES (tailscaled LocalAPI, phoneuse HID);
    2. $HOME read-only; HOME_RW_RELS, profile-specific HOME_RW_PROFILE_FILES (e.g. service-deploy restart lock and
       worker pause file), and the job's worktree + git dir writable again;
    3. self-binds that pin ancestors inside those writable dirs (no parent-directory rename bypass);
    4. read-only again inside them: host-run files (HOST_PROTECT, unit/rc/PATH targets), repo hooks, package stores,
       worktree dependency dirs; tmpfs over host control dirs (~/.omp/run, ~/.omp/ssh-control, any dir holding a
       user socket) and ~/.config/herdr;
    5. the profile's own binds, stubs and credential masks;
    6. the filtered Herdr proxy socket.
    """
    cur_env = os.environ if env is None else env
    spec = build_isolation_spec(info, env=cur_env)
    home_dir = os.path.realpath(info["home"])
    profile_dir = os.path.realpath(info["dir"])
    # Own PID namespace and /proc: host processes (same uid) stay invisible, so /proc/<pid>/root (a path into the
    # host mount namespace, around every read-only bind), /proc/<pid>/environ and other sandboxes' argv are closed.
    argv = ["bwrap", "--unshare-pid", "--dev-bind", "/", "/", "--proc", "/proc"]
    # Card bwrap-loopback-filter: own network namespace; the launcher reads the child pid from the info fd, connects
    # the namespace with pasta (mc_netns: loopback allow-list only) and then releases the block fd.
    if netns_fds is not None:
        argv[2:2] = ["--unshare-net", "--die-with-parent", "--info-fd", str(netns_fds[0]), "--block-fd",
                     str(netns_fds[1])]
    # TIOCSTI (typing into the pane's terminal) is off in this kernel (dev.tty.legacy_tiocsti=0); where it is on,
    # a new session detaches the controlling terminal instead (costs SIGWINCH resizes for the TUI).
    if _legacy_tiocsti_enabled():
        argv.insert(1, "--new-session")

    # Every isolated profile (including ingest-install; card bwrap-ingest-install-host-op) runs fully hardened.
    run_dir = runtime_dir if runtime_dir is not None else f"/run/user/{os.getuid()}"
    if run_dir and os.path.isdir(run_dir):
        argv.extend(["--perms", "0700", "--tmpfs", os.path.realpath(run_dir)])
    tmp = tmp_dir if tmp_dir is not None else "/tmp"
    if tmp and os.path.isdir(tmp):
        argv.extend(["--perms", "01777", "--tmpfs", os.path.realpath(tmp)])
        for lock in shared_lock_binds(shared_lock_files, tmp):
            argv.extend(["--ro-bind", lock, lock])
    # Host daemon sockets the job's own user may drive. A preserved runtime directory created at boot and kept across
    # restarts (such as /run/phoneuse once systemd-tmpfiles creates it and phoneuse-hid.service never removes it) keeps
    # its tmpfs mount across daemon unlink + bind restarts. Remaining limitations: non-preserved runtime directories
    # (such as /run/tailscale with systemd RuntimeDirectory= on stop) and file-level binds in HOST_DAEMON_SOCKET_FILES
    # lose their mount in running sandboxes when the daemon removes and recreates the path; any path absent at sandbox
    # start is skipped because bwrap cannot create mount points in root-owned /run.
    for d in HOST_DAEMON_SOCKET_DIRS:
        if os.path.isdir(d):
            argv.extend(["--perms", "0755", "--tmpfs", os.path.realpath(d)])
    for f in HOST_DAEMON_SOCKET_FILES:
        if os.path.exists(f) and not os.path.isdir(f):
            argv.extend(["--ro-bind", info["blocked_empty"], os.path.realpath(f)])

    def by_depth(paths: Any) -> list[str]:
        return sorted(set(paths), key=lambda x: (x.count(os.sep), x))

    herdr_dir = os.path.realpath(os.path.join(home_dir, HERDR_CONFIG_REL))
    has_herdr_dir = os.path.isdir(herdr_dir)
    rw = _existing_real([os.path.join(home_dir, rel) for rel in HOME_RW_RELS])
    rw = [p for p in rw if p != home_dir and _is_under(p, home_dir)]
    job_rw = [w for w in spec["job_writable"] if _is_under(w, home_dir) and w != home_dir]
    profile_rw = profile_rw_file_binds(home_dir, info["profile"])
    regions = by_depth([*rw, *job_rw, *profile_rw])
    re_ro = [p for p in spec["host_protect"]
             if any(_is_under(p, r) for r in regions) and not _is_under(p, herdr_dir)]
    mandatory_ro = [
        p for p in mandatory_ro_paths(home_dir, regions, require_under_regions=require_mandatory_ro)
        if not _is_under(p, herdr_dir)
    ]
    # H1 (card bwrap-harden-review-4): the authorized repos' git dirs are writable, but their config files stay
    # read-only (host git honors core.hooksPath/core.fsmonitor/filter drivers from them). Git degrades cleanly: a
    # tracking branch is still made, only its upstream is not saved. Linked worktree config.worktree files (worktreeConfig
    # repos only) and their parent dirs are bound with the -try variants: host `git worktree prune` may remove one at
    # any time (mc-spawn cleanup also checks them itself).
    cfg_strict, cfg_linked = repo_config_paths(info.get("repo_common_dirs") or ())
    for p in cfg_strict:
        if any(_is_under(p, r) for r in regions) and p not in mandatory_ro:
            mandatory_ro.append(p)
    cfg_linked = [p for p in cfg_linked if any(_is_under(p, r) for r in regions) and p not in mandatory_ro]
    mandatory_set = set(mandatory_ro)
    nm_caches: list[str] = []
    for w in job_rw:
        if os.path.exists(os.path.join(w, ".git")):
            deps = worktree_ro_dep_dirs(w, home=home_dir, writable_job_installs=True)
            re_ro += deps
            nm_caches += node_modules_cache_dirs(w, deps)
    tmpfs_ex: list[str] = []
    sock_masks: list[str] = []
    for c in home_control_sockets(home_dir, skip=[profile_dir]):
        (tmpfs_ex if os.path.isdir(c) else sock_masks).append(c)

    pin_dests = [*mandatory_ro, *re_ro, *tmpfs_ex, *sock_masks, *(d for _s, d in spec["ro_binds"]),
                 *spec["masked_files"], *spec["tmpfs_dirs"]]
    argv.extend(["--ro-bind", home_dir, home_dir])
    for p in regions:
        argv.extend(["--bind", p, p])
    for pin in pin_inside(pin_dests, regions):
        argv.extend(["--bind", pin, pin])
    for p in by_depth(mandatory_ro):
        argv.extend(["--ro-bind", p, p])
    for p in by_depth(re_ro):
        if p not in mandatory_set:
            argv.extend(["--ro-bind-try", p, p])  # a one-shot file may vanish before bwrap starts
    # Pin `worktrees/` and `worktrees/<id>` (bind-try: a host prune may remove them while bwrap starts), so the job
    # cannot rename the dir and write a new config.worktree there (review of 600f1ec).
    general_pins = set(pin_inside(pin_dests, regions))
    for pin in pin_inside(cfg_linked, regions):
        if pin not in general_pins:
            argv.extend(["--bind-try", pin, pin])
    for p in by_depth(cfg_linked):
        argv.extend(["--ro-bind-try", p, p])
    for p in by_depth(nm_caches):
        argv.extend(["--bind-try", p, p])
    for d in by_depth(tmpfs_ex):
        argv.extend(["--perms", "0700", "--tmpfs", d])
    for s in sock_masks:
        argv.extend(["--ro-bind", info["blocked_empty"], s])
    if has_herdr_dir:
        argv.extend(["--perms", "0700", "--tmpfs", herdr_dir])

    seen_ro = {dest for _src, dest in spec["ro_binds"]}
    for src, dest in spec["ro_binds"]:
        argv.extend(["--ro-bind", src, dest])
    for src, dest in extra_ro_binds or []:
        real_dest = os.path.realpath(dest)
        if real_dest not in seen_ro and os.path.exists(real_dest):
            seen_ro.add(real_dest)
            argv.extend(["--ro-bind", os.path.realpath(src), real_dest])
    for f in spec["masked_files"]:
        argv.extend(["--ro-bind", info["blocked_empty"], f])
    for d in spec["tmpfs_dirs"]:
        argv.extend(["--tmpfs", d])
    # Other sessions' broker dirs (their Herdr proxy and broker sockets, token files) are hidden; only ours stays.
    pb_root = os.path.join(profile_dir, "pb")
    if own_session_dir and os.path.isdir(pb_root) and _is_under(os.path.realpath(own_session_dir), pb_root):
        own = os.path.realpath(own_session_dir)
        argv.extend(["--perms", "0700", "--tmpfs", pb_root, "--ro-bind", own, own])
    herdr_sock_dest = os.path.join(herdr_dir, "herdr.sock")

    set_vars = dict(spec["base_set_env"])
    set_vars["MC_ISOLATE_BACKEND"] = "bwrap"
    set_vars["FM_ISOLATE_BACKEND"] = "bwrap"  # old-name-ok: herdr-restart-when-idle of the harness reads it
    # Session/desktop endpoints are masked; DBUS_SESSION_BUS_ADDRESS is pinned to DBUS_DISABLED_ADDRESS (from
    # base_set_env) so libdbus/GLib/godbus never autolaunch a private bus, and the other variables are unset.
    unset_keys = set(spec["unset_env"]) | {
        "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
        "HYPRLAND_INSTANCE_SIGNATURE", "GNOME_KEYRING_CONTROL"}
    proxy_dest: str | None = None
    # A custom HERDR_SOCKET_PATH outside ~/.config/herdr is covered too: the proxy (or an empty file) is bound there.
    host_herdr = (cur_env.get("HERDR_SOCKET_PATH") or "").strip()
    if host_herdr and os.path.isabs(host_herdr) and os.path.exists(host_herdr):
        real_hh = os.path.realpath(host_herdr)
        if not _is_under(real_hh, herdr_dir):
            if herdr_proxy_sock:
                argv.extend(["--ro-bind", os.path.realpath(herdr_proxy_sock), real_hh])
                proxy_dest = real_hh
            elif not (run_dir and _is_under(real_hh, os.path.realpath(run_dir))):
                argv.extend(["--ro-bind", info["blocked_empty"], real_hh])
    if herdr_proxy_sock and has_herdr_dir:
        argv.extend(["--ro-bind", os.path.realpath(herdr_proxy_sock), herdr_sock_dest])
        proxy_dest = proxy_dest or herdr_sock_dest
    if proxy_dest:
        set_vars["HERDR_SOCKET_PATH"] = proxy_dest
    else:
        unset_keys.add("HERDR_SOCKET_PATH")
    if extra_env:
        set_vars.update(with_old_env_names(extra_env))
    # Enforce disabled session bus unconditionally so neither extra_env nor unset_env can override or clear it.
    set_vars["DBUS_SESSION_BUS_ADDRESS"] = DBUS_DISABLED_ADDRESS
    for k, v in set_vars.items():
        argv += ["--setenv", k, v]

    if unset_env:
        unset_keys.update(unset_env)
    unset_keys -= set(set_vars)
    for k in sorted(unset_keys):
        argv += ["--unsetenv", k]

    argv += ["--", *cmd]
    return argv


def exec_isolated(
    profile: str,
    cmd: list[str],
    *,
    state_dir: str,
    home: str | None = None,
) -> int:
    if not cmd:
        print("mc-isolate exec: missing command after --", file=sys.stderr)
        return 2
    prof = normalize_profile(profile)
    if prof == "off":
        os.execvp(cmd[0], cmd)
    if os.environ.get("MC_ISOLATE_ACTIVE") == "1" and os.environ.get("MC_CAPABILITY_PROFILE") == prof:
        os.execvp(cmd[0], cmd)

    info = prepare_profile(prof, state_dir=state_dir, home=home)
    if bwrap_available():
        import mc_push_broker

        return mc_push_broker.run_bwrap_with_push_broker(info, cmd, state_dir=state_dir, home=home)

    if os.environ.get("MC_ISOLATE_REQUIRE_BWRAP") == "1":
        print("mc-isolate exec: bwrap is required (MC_ISOLATE_REQUIRE_BWRAP=1) but unavailable", file=sys.stderr)
        return 126

    # Fallback when bwrap is unavailable (e.g. restricted CI container): PATH shims + env scrub.
    env = dict(os.environ)
    for k in list(env.keys()):
        if is_blocked_env_var(k):
            env.pop(k, None)
    for k in (
        *STATIC_SCRUB_ENV_VARS,
        "MC_PUSH_BROKER_SOCK",
        "MC_PUSH_BROKER_TOKEN",
        "MC_PUSH_BROKER_ACTIVE",
        "MC_ISOLATE_ALLOWED_REPO",
    ):
        env.pop(k, None)
    bin_dir = info["bin_dir"]
    env.update(
        MC_ISOLATE_ACTIVE="1",
        MC_ISOLATE_BACKEND="env-shim",
        MC_AUTOGRIND_ISOLATED="1",
        MC_CAPABILITY_PROFILE=prof,
        MC_ISOLATED_SSH_CONFIG=info["ssh_config"],
        MC_ISOLATE_BIN_DIR=bin_dir,
        GIT_SSH_COMMAND=os.path.join(bin_dir, "ssh"),
        RSYNC_RSH=os.path.join(bin_dir, "ssh"),
        PATH=_prepend_path(bin_dir, env.get("PATH") or "/usr/local/bin:/usr/bin:/bin"),
        MC_TAILSCALE_SERVE_PORTS=_format_serve_ports_env(info.get("tailscale_serve_ports")),
        MC_TAILSCALE_SERVE_PORTS_FILE=info.get("tailscale_serve_ports_file") or "",
    )
    os.execvpe(cmd[0], cmd, env)
    return 127  # unreachable

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="mc_isolate")
    sub = ap.add_subparsers(dest="sub", required=True)

    p_prep = sub.add_parser("prepare", help="build/refresh isolation profile artifacts")
    p_prep.add_argument("--profile", default="autogrind", choices=PROFILES)
    p_prep.add_argument("--state-dir", default=os.environ.get("MC_SPAWN_STATE") or os.path.expanduser("~/.local/state/mc-spawn"))
    p_prep.add_argument("--home", default=os.path.expanduser("~"))
    p_prep.add_argument("--dry-run", action="store_true")

    p_exec = sub.add_parser("exec", help="run a command inside the isolated capability profile")
    p_exec.add_argument("--profile", default="autogrind", choices=PROFILES)
    p_exec.add_argument("--state-dir", default=os.environ.get("MC_SPAWN_STATE") or os.path.expanduser("~/.local/state/mc-spawn"))
    p_exec.add_argument("--home", default=os.path.expanduser("~"))
    p_exec.add_argument("cmd", nargs=argparse.REMAINDER)

    p_shim = sub.add_parser("shim", help="internal PATH shim for ssh/scp/sftp/rsync")
    p_shim.add_argument("tool", choices=("ssh", "scp", "sftp", "rsync"))
    p_shim.add_argument("--profile", required=True, choices=PROFILES)
    p_shim.add_argument("--state-dir", required=True)
    p_shim.add_argument("args", nargs=argparse.REMAINDER)

    p_push = sub.add_parser("push-client", help="internal git push shim client for host push broker")
    p_push.add_argument("args", nargs=argparse.REMAINDER)

    p_hop = sub.add_parser(
        "host-op",
        help="internal git-merge/systemd-run/ingest-install/mc-dashboard-deploy/mc-front-systemctl shim client",
    )
    p_hop.add_argument(
        "kind",
        type=lambda k: re.sub(r"^firstmate-", "mc-", k),  # old-name-ok: shims from before the rename
        choices=("git-merge", "systemd-run", "ingest-install", "mc-dashboard-deploy", "mc-front-systemctl"),
    )
    p_hop.add_argument("args", nargs=argparse.REMAINDER)

    ns = ap.parse_args(argv)
    if ns.sub == "prepare":
        info = prepare_profile(ns.profile, state_dir=ns.state_dir, home=ns.home, dry_run=ns.dry_run)
        print(json.dumps(info, indent=2))
        return 0
    if ns.sub == "exec":
        cmd = list(ns.cmd)
        while cmd and cmd[0] == "--":
            cmd = cmd[1:]
        return exec_isolated(ns.profile, cmd, state_dir=ns.state_dir, home=ns.home)
    if ns.sub == "shim":
        args = list(ns.args)
        if args and args[0] == "--":
            args = args[1:]
        return run_shim(ns.tool, args, profile=ns.profile, state_dir=ns.state_dir)
    if ns.sub == "push-client":
        import mc_push_broker

        args = list(ns.args)
        if args and args[0] == "--":
            args = args[1:]
        return mc_push_broker.run_push_client(args)
    if ns.sub == "host-op":
        import mc_host_gate

        args = list(ns.args)
        if args and args[0] == "--":
            args = args[1:]
        return mc_host_gate.run_host_op(ns.kind, args)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
