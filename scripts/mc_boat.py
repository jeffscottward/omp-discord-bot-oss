#!/usr/bin/env python3
"""Boat.dev sandbox routing, credential paths, repo specs, and worker command builder.

Routes eligible repositories to configured Boat.dev environments (`omp-public`,
`omp-exampleorg`, or custom entries in `~/.config/omp-discord/boat-envs.json`)
inside a real Herdr tab running `scripts/mc-boat-worker` (OMP + Antigravity
inside a Boat VM created from the credential-free `omp-base-v1` golden snapshot).
"""

from __future__ import annotations

import contextlib
import hmac
import http.server
import json
import os
import queue
import re
import secrets
import shlex
import shutil
import signal
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Iterable, Iterator
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

HERE = os.path.dirname(os.path.realpath(__file__))
HOME = os.path.expanduser("~")
STATE = os.environ.get("MC_SPAWN_STATE") or os.path.join(HOME, ".local", "state", "mc-spawn")
BOAT_OFF_FLAG = os.path.join(STATE, "boat.off")
BOAT_BRIDGE_OFF_FLAG = os.path.join(STATE, "boat-bridge.off")
BOAT_LEAST_SECRETS_OFF_FLAG = os.path.join(STATE, "boat-least-secrets.off")
BOAT_LEDGER = os.path.join(STATE, "boat-sandboxes.jsonl")

# Card boat-sandbox-least-secrets (owner approval 2026-12-22): research jobs (`Risk: research`) run with a reduced
# credential profile (`--no-env`, no GitHub PAT, single active model provider only, read-only GitLab proxy, report-only
# mc bridge). Code/PR jobs stay on `full`.
CRED_PROFILE_FULL = "full"
CRED_PROFILE_RESEARCH = "research"
CRED_PROFILES = frozenset({CRED_PROFILE_FULL, CRED_PROFILE_RESEARCH})
_KNOWN_RISKS = frozenset({
    "code", "research", "service-deploy", "ingest-install", "kb-build",
    "orders", "arming", "engine-deploy", "secrets", "destructive",
    "risk-settings", "money", "paid-cost", "unknown",
})

# Shared fail-closed GitHub/third-party credential lockdown script run inside Boat VMs for rig-GitLab and research jobs.
VM_GITHUB_LOCKDOWN = (
    "set -uo pipefail\n"
    'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:$PATH"\n'
    "gh auth logout -h github.com >/dev/null 2>&1 </dev/null || true\n"
    'rm -f "$HOME/.config/gh/hosts.yml" "$HOME/.git-credentials" "$HOME/.config/git/credentials" '
    '"$HOME/.netrc" "$HOME/.aws/credentials" "$HOME/.npmrc" "$HOME/.docker/config.json" '
    '"$HOME/.config/boat/credentials.json"\n'
    "git config --global --unset-all credential.helper || true\n"
    "for h in https://github.com https://gist.github.com; do "
    "git config --global --unset-all credential.$h.helper || true; done\n"
    'mkdir -p "$HOME/.config/mc-boat"\n'
    "printf 'unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN\\n' "
    '> "$HOME/.config/mc-boat/no-github.sh"\n'
    'for rc in "$HOME/.bashrc" "$HOME/.profile"; do '
    'grep -q mc-boat/no-github.sh "$rc" 2>/dev/null || '
    'printf \'. "$HOME/.config/mc-boat/no-github.sh"\\n\' >> "$rc"; done\n'
    'for rc in "$HOME/.bash_profile" "$HOME/.bash_login"; do '
    'if [ -f "$rc" ] && ! grep -q mc-boat/no-github.sh "$rc" 2>/dev/null; then '
    'printf \'. "$HOME/.config/mc-boat/no-github.sh"\\n\' >> "$rc"; fi; done\n'
    "unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN\n"
    'for f in "$HOME/.config/gh/hosts.yml" "$HOME/.git-credentials" "$HOME/.config/git/credentials" '
    '"$HOME/.netrc" "$HOME/.aws/credentials" "$HOME/.npmrc" "$HOME/.docker/config.json" '
    '"$HOME/.config/boat/credentials.json"; do '
    'if [ -e "$f" ]; then echo "credential file still present: $f" >&2; exit 3; fi; done\n'
    "if git config --global --list 2>/dev/null | grep -qiE '^credential\\..*helper='; then "
    "echo 'git credential helper still configured' >&2; exit 3; fi\n"
    "if bash -lc 'test -n \"${GH_TOKEN:-}${GITHUB_TOKEN:-}${GH_ENTERPRISE_TOKEN:-}${GITHUB_ENTERPRISE_TOKEN:-}\"'; then "
    "echo 'GitHub token env var still set' >&2; exit 3; fi\n"
    "if command -v gh >/dev/null 2>&1; then "
    "if bash -lc 'export PATH=\"$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:$PATH\"; gh auth status' "
    ">/dev/null 2>&1; then echo 'gh still logged in' >&2; exit 3; fi; fi\n"
    "# Test the real effect too: a private GitHub repo must not be readable, and GitHub SSH must refuse us.\n"
    "if GIT_TERMINAL_PROMPT=0 timeout 15 bash -lc "
    "'git ls-remote https://github.com/owner/omp-discord-bot.git' >/dev/null 2>&1; then "
    "echo 'GitHub HTTPS still works' >&2; exit 3; fi\n"
    "if timeout 10 ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -T git@github.com 2>&1 "
    "| grep -q 'successfully authenticated'; then echo 'GitHub SSH still works' >&2; exit 3; fi\n"
)
BOAT_CLOUD_DIR = os.environ.get("MC_BOAT_CLOUD_DIR") or os.path.join(HOME, ".config", "boat-cloud")
DEFAULT_AUTH_TAR = os.environ.get("MC_BOAT_AUTH_TAR") or os.path.join(
    BOAT_CLOUD_DIR, "boat-antigravity-auth.tar.gz"
)
BOAT_ANTIGRAVITY_MAX_RAW_SCHEMA = 8  # Schema > 8 uses machine-encrypted credentials and must transfer via `omp auth import -`
BOAT_ENV_MAP_PATH = os.environ.get("MC_BOAT_ENV_MAP") or os.path.join(
    HOME, ".config", "omp-discord", "boat-envs.json"
)
BOAT_BIN = os.environ.get("MC_BOAT_BIN") or shutil.which("boat") or os.path.join(HOME, ".local", "bin", "boat")
WORKER_BIN = os.path.join(HERE, "mc-boat-worker")

DEFAULT_SNAPSHOT = os.environ.get("MC_BOAT_SNAPSHOT") or "omp-base-v1"
DEFAULT_TYPE = os.environ.get("MC_BOAT_TYPE") or "large"
DEFAULT_TTL = int(os.environ.get("MC_BOAT_TTL") or "14400")

# Verified Boat environments (from `boat env list`):
# - omp-public   -> owner/vertex-research-public
# - omp-exampleorg -> ExampleOrgAltAI/example-org-os and ExampleOrgAltAI/docs
DEFAULT_ENV_MAP: dict[str, str] = {
    "owner/vertex-research-public": "omp-public",
    "vertex-research-public": "omp-public",
    "ExampleOrgAltAI/example-org-os": "omp-exampleorg",
    "ExampleOrgAltAI/docs": "omp-exampleorg",
    "example-org-os": "omp-exampleorg",
    "example-org/os": "omp-exampleorg",
}

DEFAULT_REPO_SPECS: dict[str, tuple[str, str]] = {
    "omp-public": ("owner/vertex-research-public", "vertex/rebuild-darkfactory-20260921"),
    "omp-exampleorg": ("ExampleOrgAltAI/example-org-os", "main"),
}

# Card boat-default-routing (owner 2026-11-25, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001128267776):
# "We should be defaulting to doing work on the boat servers." In auto mode an unmapped repo with a GitHub origin
# goes to this generic Boat environment (the account default, `base`). It needs its own GitHub hosts file
# (gh_hosts_path(env)); without it the job stays local and the reason names the missing file.
DEFAULT_GENERIC_ENV = os.environ.get("MC_BOAT_DEFAULT_ENV", "base")
GENERIC_FALLBACK_GH_ENV = "omp-public"
# Card boat-skip-bootgate-upstream: only owner-controlled GitHub accounts route to the generic Boat env (`base`);
# third-party upstream GitHub repos (e.g. Zagitta/gpu-unlock) stay local unless explicitly mapped by exact owner/repo.
GENERIC_ENV_ALLOW_OWNERS = frozenset({"owner"})
# Private-org repos never go to the generic env: they need their own scoped env (Example Org code is never public and
# never shares a credential with other repos).
# The GitHub org ExampleOrgAI is ExampleOrgAltAI since 2026-12-11. The old name is free for anyone to register, so no map
# entry may use it (card boat-exampleorg-stale-gitlab).
GENERIC_ENV_DENY_OWNERS = frozenset({"exampleorgaltai", "exampleorgai"})
# Local parent/basename keys in DEFAULT_ENV_MAP that are not GitHub owner/repo slugs.
NON_GITHUB_LOCAL_ENV_KEYS = frozenset({"example-org/os"})
_GH_OWNER_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
# Rig-bound work stays local. Each pattern names something a Boat sandbox does not have.
_RIG_BOUND_PATTERNS: tuple[tuple[str, re.Pattern], ...] = (
    ("rig systemd user units", re.compile(r"\bsystemctl\s+--user\b|\bjournalctl\s+--user\b|\bsystemd-run\s+--user\b", re.I)),
    ("Herdr panes", re.compile(r"\bherdr\s+(?:pane|tab|agent|workspace)\b", re.I)),
    ("rig desktop/GPU/audio", re.compile(r"\b(?:hyprctl|hyprland|waybar|pipewire|wpctl|pactl|nvidia-smi|nvidia-settings|lspci|lsusb|dkms|modprobe|sunshine)\b", re.I)),
    ("rig boot/autostart check", re.compile(r"(?:~/|/home/[^/\s]+/)\.config/autostart/|\b(?:verify|check)\s+(?:at|after|on)\s+(?:the\s+)?next\s+(?:rig\s+)?(?:re)?boot\b|\bnext\s+rig\s+(?:re)?boot\b|\bwaits\s+for\s+the\s+next\s+(?:rig\s+)?(?:re)?boot\b", re.I)),
    ("ssh to rig hosts/Mac", re.compile(r"\bssh\s+(?:-\S+\s+)*(?:[a-z0-9._-]+@)?(?:omarchy-(?:rig|mac)|mac-dev)\b", re.I)),
    ("tailnet-only services", re.compile(r"\btailscale\s+\w+|\.ts\.net\b", re.I)),
    # No path pattern for ~/.config or ~/Documents: the standard task template names both in every task file
    # (flow.md, receipts, secret-drop --dest). Jobs that edit rig files declare `Host: rig`.
)
_HOST_RIG_RE = re.compile(r"^\s*(?:rig|omarchy-rig|local)\b", re.I)
# Card autogrind-rig-live-check-routing: a card whose title orders a live check ("Check PR #231 live on the rig ...") needs
# the rig when the title says so or the task names a systemd unit. Code cards that only name a unit, or that verify live
# in a later step, stay Boat-eligible (Boat first).
_UNIT_NAME = r"(?<![\w@.-])(?!(?:self|this)\.)\w[\w@-]{0,80}\.(?:service|timer)\b(?!\.\w|[(/=])"  # not auth.service.ts, self.timer
_UNIT_NAME_RE = re.compile(_UNIT_NAME, re.I)
_LIVE_CHECK_TITLE_RE = re.compile(
    r"^(?:[^\s:]+(?:\s+[^\s:]+){0,5}:\s+)?(?:"
    r"(?:(?:run|rerun|do|repeat|finish)\s+)?(?:(?:a|the)\s+)?(?:post-deploy\s+)?(?:live|rig)[- ]checks?"
    rf"(?=\s*[:(,]|\s+-|$|\s+(?:of|that|for|on|whether|if|after|the|pr|mr)\b|\s+{_UNIT_NAME})"
    r"|(?:re-?)?(?:check|verify|confirm)\b[^;\n]{0,120}?(?<![\w-])(?:live|on\s+(?:the\s+rig|omarchy-rig))(?![\w-])"
    # These verbs need "live on the rig" ("Measure the budget, widen the live tickers" is code work).
    r"|(?:measure|test|read)\b[^;\n]{0,120}?\blive\s+on\s+(?:the\s+rig|omarchy-rig)(?![\w-]))",
    re.I,
)
_ON_RIG_RE = re.compile(r"\bon\s+(?:the\s+rig|omarchy-rig)(?![\w-])", re.I)
_TASK_TITLE_LABEL_RE = re.compile(r"^(?:(?:auto-started|task):\s*)+", re.I)
_TASK_TITLE_CARD_RE = re.compile(r"\s*\(card [^()\s]+\)\s*$", re.I)
# The same card: a note that says a Boat job lacks the access ("needs the rig service and an admin login, which a Boat job
# does not have"). Only the present tense counts, and not reported speech, a condition or quoted text: those describe
# Boat itself or an older run. Rig GitLab is not a sign (Boat reaches it through the tunnel).
_BOAT_SUBJECT = (
    r"\bboat(?:\.dev)?(?:\s+cloud)?(?:\s+(?:jobs?|sandbox(?:es)?|workers?|sessions?|checkouts?))?"
)
_BOAT_NOT_STATED_RE = re.compile(
    r"\b(?:(?:says?|said)(?:\s+that)?|if|when|whether)\s+(?:(?:a|an|the|this|every|any)\s+)?$", re.I
)
_BOAT_LACKS = (
    r"(?:(?:has|have|with)\s+no|lacks?|(?:does|do)(?:\s+not|n['’]t)\s+have|(?:cannot|can\s+not|can['’]t)\s+(?:reach|access|open|see|read|use|connect\s+to|(?=ssh\b)))\b"
)
_RIG_ACCESS = (
    r"\b(?:(?:omarchy-)?rig(?!\s+gitlab|[\w-])|tailnet|tailscale|remote-?vps|ssh|systemd|admin\s+login|viewer\s+login"
    r"|omarchy-mac|the\s+mac)\b|" + _UNIT_NAME
)
_RIG_ACCESS = f"(?:{_RIG_ACCESS})"
_CLAUSE = r"(?:[^.;\n]|\.\w)"
_BOAT_LACKS_ACCESS_RE = re.compile(
    rf"{_BOAT_SUBJECT}\s+{_BOAT_LACKS}{_CLAUSE}{{0,80}}?{_RIG_ACCESS}"
    rf"|{_RIG_ACCESS}{_CLAUSE}{{0,80}}?,?\s+(?:which|that)\s+(?:(?:a|an|the|this|any|every)\s+)?{_BOAT_SUBJECT}\s+{_BOAT_LACKS}",
    re.I,
)
_QUOTED_RE = re.compile(r"\"[^\"\n]*\"|“[^”\n]*”|`[^`\n]*`")
# Read-only report links on the rig tailnet host appear in ordinary task files and do not require rig execution.
_TAILNET_REPORT_URL_RE = re.compile(r"https?://[A-Za-z0-9.-]+\.ts\.net(?::\d+)?/reports/[^\s)>`\"]*", re.I)
# Read-only rig GitLab :8446 MR/pipeline/issue/commit links (e.g. card `l` links injected by mc-autogrind)
# do not require rig execution; API/admin/other :8446 URLs still force rig.
_TAILNET_GITLAB_URL_RE = re.compile(
    r"https?://[A-Za-z0-9.-]+\.ts\.net:8446/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+/-/(?:merge_requests|pipelines|jobs|issues|commits?)(?:/[^\s)>`\"',]*)?",
    re.I,
)
# Card orphan-pr-boat-duplicate-mr-loop: rig-GitLab MR URLs and orphan-pr task headers.
# Boat restricts rig-GitLab pushes to mc-boat/<card>/* and has read-only GitLab API access, so it cannot push
# to an existing MR branch, merge/close the MR, or deploy rig services.
_RIG_GITLAB_MR_URL_RE = re.compile(
    r"https?://(?:omarchy-rig[\w.-]*(?::\d+)?|[A-Za-z0-9.-]+\.ts\.net:8446|(?:127\.0\.0\.1|localhost):\d+)/"
    r"[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+/-/merge_requests/\d+(?:/[^\s)>`\"',#]*)?(?:#[^\s)>`\"',]*)?",
    re.I,
)
_ORPHAN_PR_GITLAB_HEADER_RE = re.compile(
    r"(?im)^#\s+Task:\s+finish\s+PR\s+#\d+\s+\(gitlab:[^)\s]+\)"
)
ORPHAN_GITLAB_MR_LOCAL_REASON = "orphan-pr-* rig GitLab MR requires local rig"
# Card prguard-route-gitlab-gated-github-pr-to-rig: GitHub PR on a GitLab-gated repo (CI runs on rig GitLab,
# GitHub Actions disabled) must run on the local rig rather than a GitHub-only Boat sandbox.
_ORPHAN_GH_PR_URL_RE = re.compile(
    r"https?://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/pull/(\d+)(?:/[^\s)>`\"',#]*)?(?:#[^\s)>`\"',]*)?",
    re.I,
)
_NON_GH_MR_URL_RE = re.compile(
    r"https?://gitlab\.com/[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+/-/merge_requests/\d+",
    re.I,
)
_ORPHAN_PR_GH_HEADER_RE = re.compile(
    r"(?im)^#\s+Task:\s+finish\s+PR\s+#(\d+)\s+\(([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)\)"
)
ORPHAN_GITLAB_GATED_GH_LOCAL_REASON = "orphan-pr-* GitHub PR on GitLab-gated repo requires local rig"
_RIG_GITLAB_REMOTE_EXTRA_RE = re.compile(
    r"^(?:(?:git@)?gitlab-rig:|ssh://git@(?:127\.0\.0\.1|localhost|gitlab-rig|omarchy-rig[\w.-]*)(?::\d+)?/|"
    r"https?://(?:[^@/\s]+@)?(?:(?:127\.0\.0\.1|localhost):\d+|"
    r"omarchy-rig[\w.-]*(?::\d+)?|[A-Za-z0-9.-]+\.ts\.net:8446)/)"
    r"([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+?)(?:\.git)?/?$",
    re.I,
)
_GITLAB_PROJ_CACHE: dict[tuple[str, str], tuple[float, dict | None]] = {}
_GITLAB_PROJ_TTL_S = 60.0
_ACTIVE_GH_CI_STATES = frozenset({"ready", "ci-pending", "ci-failing"})


# Card boat-override-guard (owner 2026-11-27): Boat first. A rig override (`--boat off`, card host=rig/boat=off, task
# `Host: rig`) counts only when it names a rig need from the AGENTS.md list; a bare override logs a warning and the
# job routes to Boat. "Boat fallback" covers the rig-as-fallback cases (Boat lanes full, a Boat sandbox limitation).
# Card autogrind-desktop-job-sandbox: the ways a job names the owner's signed-in Chrome or the browser relay to it. Boat and
# the Mac have neither.
SIGNED_IN_CHROME = (
    r"\b(?:signed|logged)[- ]?in(?:to)?\b(?:\s+[\w'’-]+){0,3}?\s+(?:chrome|browser)\b"
    r"|\b(?:chrome|browser)\b(?:\s+[\w'’-]+){0,3}?\s+\(?(?:signed|logged)[- ]?in(?:to)?\b"
    r"|\b(?:owner['’]s|his|rig(?:['’]s)?)\s+(?:own\s+)?(?:google\s+)?(?:chrome|browser)\b(?!\s+tests?\b)"
    r"|\bchrome\s+(?:tab\s+|session\s+|window\s+)?on\s+(?:the\s+rig|omarchy-rig)(?![\w-])"
    r"|\b(?:browser|chrome|omp)[\s-]relay\b"
)
_DESKTOP_WORDS = r"\b(?:desktop|hyprland|hyprctl|waybar|wayland|omarchy menu|screenshots? of the rig|drive-screen)\b"
# Headless Chrome runs in each sandbox, so it is no need for the desktop or the signed-in Chrome.
_HEADLESS_RE = re.compile(
    r"(?<!non-)(?<!non )\bheadless(?:\s+(?!(?:and|then|the|with|owner|his|signed|logged)\b)[\w'’-]+){0,2}?\s+(?:chrome|chromium|browser)\b"
    r"(?:\s+on\s+(?:the\s+rig|omarchy-rig)(?![\w-]))?"
    # "rig Chrome, headless": the word ends the phrase, and it is not the owner's or the signed-in Chrome.
    r"|(?<!in )(?<!in google )(?<!s )\b(?:rig\s+)?(?:chrome|chromium|browser)(?:\s+on\s+(?:the\s+rig|omarchy-rig))?[\s,(]+headless(?=\s*(?:$|[,;.)]))", re.I)
RIG_NEEDS: tuple[tuple[str, re.Pattern], ...] = (
    ("GPU", re.compile(r"\b(?:gpu|cuda|nvidia|vram)\b", re.I)),
    ("desktop", re.compile(_DESKTOP_WORDS, re.I)),  # named_rig_needs adds the signed-in Chrome
    ("audio", re.compile(r"\b(?:audio|pipewire|tts|asr|whisper|cohere[- ]transcribe|speech[- ]to[- ]text|transcri(?:be|ption) (?:server|model|socket))\b", re.I)),
    ("Herdr", re.compile(r"\bherdr\b", re.I)),
    ("rig systemd units", re.compile(r"\b(?:systemd|systemctl|journalctl)\b|(?<![\w@-])\w[\w@-]*\.(?:service|timer)\b|\b(?:systemd |user |rig )(?:units?|timers?)\b", re.I)),
    ("rig files", re.compile(
        r"\brig files?\b|(?:~|\$HOME|\$\{HOME\}|/home/[\w.-]+)/(?:\.config|\.local|Documents)\b"
        r"|\bdotfiles?\b|(?:(?<=/)|(?<![\w.-]))(?:scripts/)?legacy-sync\.mjs(?!(?:[\w-]|\.\w))",
        re.I,
    )),
    ("tailnet-only", re.compile(r"\b(?:tailnet|tailscale|ts\.net|lan)\b", re.I)),
    ("RemoteVPS ssh", re.compile(r"remote-?vps", re.I)),
    ("local models", re.compile(r"\b(?:local (?:ai )?models?|ollama|llama|local llm)\b", re.I)),
    ("knowledge-base", re.compile(
        r"\b(?:knowledge[-_ ]?base(?:s|d)?|(?<![a-z0-9-])kb[-_](?:build(?:er|ing)?|chat|ingest(?:ion|ing)?|scrap(?:e|er|ing)|sync(?:ing)?|index(?:ing)?|updat(?:e|ing)|delta|refresh|extract(?:ion|ing)?|search|pipeline)|"
        r"(?<![a-z0-9-])kb\s+(?:build(?:er|ing)?|chat|ingest(?:ion|ing)?|scrap(?:e|er|ing)|sync(?:ing)?|index(?:ing)?|updat(?:e|ing)|delta|refresh|extract(?:ion|ing)?|search|pipeline|works?|jobs?|stack)|stack[=:\s]+kb)\b",
        re.I,
    )),
    ("ssh to rig/Mac", re.compile(r"\bssh\s+(?:\S+@)?(?:omarchy-(?:rig|mac)|mac-dev)\b|\bssh (?:to|into) (?:the )?(?:rig|mac)\b|\bomarchy-mac\b|\bmac-dev\b", re.I)),
    ("rig GitLab MR", re.compile(r"\brig\s+gitlab\s+mr\b|\bgitlab\s+mr\s+(?:merge|close|finish)\b", re.I)),
    ("rig GitLab CI", re.compile(r"\brig\s+gitlab\s+ci\b|\bgitlab[- ]gated\b", re.I)),
    ("rig-only GitLab repo", re.compile(
        r"\brig[- ]only\s+gitlab(?:\s+repo)?\b"
        r"|\bprotected\s+(?:rig[- ]only\s+)?gitlab\s+(?:ci[- ]config|repo)\b"
        r"|\bboat-gitlab\.allow\b"
        r"|\bci-config\b",
        re.I,
    )),
    ("second rig GitLab repo", re.compile(r"\bsecond rig gitlab repo\b", re.I)),
    ("Boat fallback", re.compile(r"\bboat fallback\b|\blanes? (?:full|closed)\b|\bsandbox(?:/local-network)? limitation\b"
                                 r"|\bitems\.json unreadable\b", re.I)),
)


_SIGNED_IN_CHROME_RE = re.compile(SIGNED_IN_CHROME, re.I)
DESKTOP_GUESS = "desktop: guess from the note"
_KB_SIZE_UNIT_RE = re.compile(r"\b\d+(?:\.\d+)?[\s-]*kb\b", re.I)


def _cut_no_need(text: str) -> str:
    """`text` without headless Chrome, page sizes and the things that it says are not needed."""
    return _NO_DESKTOP_RE.sub(" ¦ ", _NOT_WITHOUT_RE.sub(" needs ", _HEADLESS_RE.sub(" ¦ ", text)))


def named_rig_need(text: str | None) -> str | None:
    """Return the first rig need named in `text` (canonical label), else None."""
    return next(iter(named_rig_needs(text)), None)


def named_rig_needs(text: str | None) -> list[str]:
    """Every rig need named in `text` (named_rig_need gives only the first)."""
    t = _KB_SIZE_UNIT_RE.sub(" ", str(text or ""))
    return [name for name, rx in RIG_NEEDS if rx.search(t) or (name == "desktop" and _SIGNED_IN_CHROME_RE.search(_cut_no_need(t)))]


def note_rig_need(text: str | None) -> str | None:
    """named_rig_need for free text (`mc add` guesses host and rigNeed from the card note). Words about the signed-in Chrome or
    the relay do not count there: a note often only talks about them. A guessed `desktop` is marked, so it holds no card."""
    t = _SIGNED_IN_CHROME_RE.sub(" ¦ ", str(text or ""))
    need = named_rig_need(t)
    return DESKTOP_GUESS if need == "desktop" else need


def declared_rig_needs(card: dict | None = None, task_text: str = "", rig_need: str | None = None) -> list[str]:
    """Every text in which the job declares a rig need: the card fields rigNeed, boat ("off (...)") and host ("rig (...)"), the
    task header `Host: rig (...)`, and `rig_need` (mc-spawn --rig-need)."""
    c = card if isinstance(card, dict) else {}
    texts = [rig_need, c.get("rigNeed")]
    boat, host = str(c.get("boat") or "").strip(), str(c.get("host") or "").strip()
    texts += [boat[3:]] if boat.lower().startswith("off") else []
    for val in (host, *(m.group(1).strip().strip("*`") for m in _TASK_HOST_RE.finditer(task_header_lines(task_text)))):
        texts += [_HOST_RIG_RE.sub("", val, count=1)] if _HOST_RIG_RE.match(val) else []
    return [t for t in (str(t or "").strip(" ()[].,;:-") for t in texts) if t]


_HIDDEN_DESKTOP_RE = re.compile(r"(?<![\w./-])(?<!docker )" + _DESKTOP_WORDS + r"(?!-medic)", re.I)
# "cannot run without the signed-in Chrome" and "Boat has no signed-in Chrome" are needs, no negations.
_NOT_WITHOUT_RE = re.compile(
    r"\b(?:cannot|can['’]?t|not|nothing|won['’]t|doesn['’]t|don['’]t|impossible|fails?|useless|blocked)\s+(?:[\w'’-]+\s+){0,3}?without\b"
    r"|\b(?:boat|sandbox(?:es)?|cloud)\s+(?:jobs?\s+)?(?:(?:has|have)\s+no|do(?:es)?(?:n['’]t|\s+not)\s+have)\b", re.I)
_NO_DESKTOP_RE = re.compile(
    r"\bdesktop session, core dumps\b"  # Desktop Medic: its jobs read crash records, not the desktop session
    r"|\b(?:no|not|never|without)\s+(?:(?!\b(?:and|as|but|because|since|so|needs?|requires?|uses?)\b|\s-\s)[^,;:.()/+–—\n])*"
    r"|(?<![\w'’-])[\w'’-]+(?:\s+(?!(?:and|but|so|where|which|that|because|since|needs?)\b)[\w'’-]+){0,4}?\s+not\s+(?:needed|required|necessary|used)\b"
    r"|(?<!live )\bdesktop(?=\s*(?:(?:and|or|/|\+|&|,)\s*(?:phone|mobile|tablet)\b|\d|(?:view(?:port)?|width|size|layout|breakpoint)s?\b|screenshots\b))",
    re.I)


# Card sandbox-relay-hold-release: a sandboxed job drives the tabs of the signed-in Chrome through the browser relay
# (mc_relay_forwarder). "rig desktop: the owner's signed-in Chrome" only says where that Chrome runs. The words count as a place
# only when a phrase for Chrome follows them directly: "desktop: run the Omacut app" is a need for the desktop.
_CHROME_NEXT = (r"(?=(?:(?:the|his|owner['’]s|rig|google|live)\s+){0,4}(?:(?:signed|logged)[- ]?in\s+(?:[\w'’-]+\s+){0,5}?)?(?:chrome|browser)\b)")
_CHROME_PLACE_RE = re.compile(
    r"(?:^\W*|[,;(]\s*)(?:the\s+)?(?:live\s+)?(?:(?:omarchy-)?rig\s+)?desktop\s*[:(]\s*" + _CHROME_NEXT +
    r"|\bdesktop['’]s\s+" + _CHROME_NEXT + r"|(?<=chrome)\s+on\s+the\s+(?:rig\s+)?desktop\b(?!['’])", re.I)
# The rest of Chrome stays out of reach: JEV, the DevTools port, browser pages and extensions, a visible window, its process
# and files, and the relay itself.
_BEYOND_RELAY_RE = re.compile(
    r"\bjev\b|\b(?:non[- ]headless|headed|headful)\b|\bdevtools\b|\bremote[- ]debugging\b|\bchrome://|(?<!relay )\bextensions?\b|\bside ?panel\b"
    r"|\bload unpacked\b|\bfile (?:picker|chooser)\b|\b1password\b|\bpasskeys?\b|\bclipboard\b|\bkeyboard\b|\bmouse\b|\bwindow focus\b"
    r"|\bscreen[- ]?(?:record\w*|cast\w*|capture\w*)\b|\b(?:audio|pipewire|microphone)\b|\b(?:restart|relaunch|reopen)\w*|\brelay\.service\b"
    r"|\bvisible\b\W*(?:\w+\W+)?window\b|\b(?:ydotool|xdotool|wtype|grim)\b|\.config/(?:google-chrome|chromium)\b(?!-headless)"
    r"|\b(?:install|reload|update|remove|enable|disable)\b[^,;.]{0,40}\bextension\b|\b(?:arrange|move|resize)\b[^,;.]{0,40}\bwindows?\b"
    r"|\b(?:launch|quit|kill|close|stop)\s+(?:(?:the|his|owner['’]s|signed-in|google)\s+){0,3}chrome\b(?!\s+tabs?\b)"
    r"|\b(?:profile|cookie)\s+(?:folder|director(?:y|ies)|dir|files?|db|database|store|jar)\b", re.I)


def hidden_desktop_need(card: dict | None, task_text: str = "", relay: bool = False) -> str | None:
    """Card autogrind-desktop-job-sandbox: the words with which the job declares a need for the signed-in Chrome, the relay or
    the desktop, else None. Only declared needs count, no guess of `mc add` (DESKTOP_GUESS).
    `relay`: leave out a need that the browser relay covers, so the rest is what no job sandbox reaches."""
    for text in declared_rig_needs(card, task_text):
        if text == DESKTOP_GUESS:
            continue
        text = _cut_no_need(text)
        m = _SIGNED_IN_CHROME_RE.search(text)
        if m and relay:
            text = _CHROME_PLACE_RE.sub(" ", text)
            m = _BEYOND_RELAY_RE.search(text)
        m = m or _HIDDEN_DESKTOP_RE.search(text)
        if m:
            return m.group(0)
    return None


def is_boat_fallback_need(text: str | None) -> bool:
    """True for the rig need an automatic rig fallback writes ("Boat fallback: ..."; mc-autogrind, mc-spawn)."""
    return str(text or "").strip().lower().startswith("boat fallback")

def _task_host_rig_need(task_text: str) -> str | None:
    """Return the first named rig need declared on a task `Host: rig (...)` header line, else None."""
    header = task_header_lines(task_text)
    for m in _TASK_HOST_RE.finditer(header):
        val = m.group(1).strip().strip("*`")
        if _HOST_RIG_RE.match(val):
            need = named_rig_need(_HOST_RIG_RE.sub("", val, count=1))
            if need:
                return need
    return None

def boat_lacks_access(text: str | None) -> str | None:
    """Return the clause of a note that says a Boat job lacks rig access, else None.
    Headings and the title (a written task repeats it as its goal) do not count: they name the work, for example a
    fix for a Boat limit."""
    lines = str(text or "").splitlines()
    heads = [ln for ln in lines if ln.startswith("#")]
    for line in lines:
        if _NEGATED_LINE_RE.match(line) or any(line.strip() in h for h in heads):
            continue
        line = " ".join(_QUOTED_RE.sub(" ", line).split())
        for m in _BOAT_LACKS_ACCESS_RE.finditer(line):
            if not _BOAT_NOT_STATED_RE.search(line[max(0, m.start() - 40):m.start()]):
                return m.group(0).strip()
    return None


def note_rig_signs(note: str | None) -> str:
    """The parts of a card note that rig_bound_reason reads, one per line: the "Boat lacks access" clause and the systemd
    units. mc-autogrind adds them to the header of a task that is not written yet, so its lane choice is the later route."""
    units = [m.group(0) for ln in str(note or "").splitlines() if not _NEGATED_LINE_RE.match(ln)
             for m in _UNIT_NAME_RE.finditer(ln)]
    return "".join(f"{sign}\n" for sign in (boat_lacks_access(note), *dict.fromkeys(units)) if sign)


def _rig_live_check(task_text: str) -> bool:
    """True when the task title orders a live check on the rig, or a live check of a systemd unit the task names."""
    for m in _TASK_H1_RE.finditer(task_header_lines(task_text)):
        title = _TASK_TITLE_CARD_RE.sub("", _TASK_TITLE_LABEL_RE.sub("", " ".join(m.group(1).split())))
        if _LIVE_CHECK_TITLE_RE.match(title):
            return bool(_ON_RIG_RE.search(title)) or any(
                _UNIT_NAME_RE.search(ln) for ln in task_text.splitlines() if not _NEGATED_LINE_RE.match(ln)
            )
    return False


def rig_bound_reason(task_text: str = "", warnings: list | None = None, *, boat_only: bool = False) -> str | None:
    """Return why a task needs the rig (`Host: rig` header naming a rig need, rig-only resources, a live
    check on the rig, or a note that says Boat lacks the access), else None.
    A bare `Host: rig` without a named need is ignored and noted in `warnings`."""
    header = task_header_lines(task_text)
    for m in _TASK_HOST_RE.finditer(header):
        val = m.group(1).strip().strip("*`")
        if _HOST_RIG_RE.match(val):
            need = named_rig_need(_HOST_RIG_RE.sub("", val, count=1))
            if need == "Boat fallback" and boat_only:
                continue
            if need:
                return f"task Host: rig (rig need: {need})"
            if warnings is not None:
                warnings.append("task Host: rig names no rig need")
    for line in (task_text or "").splitlines():
        if _NEGATED_LINE_RE.match(line):
            continue
        for why, rx in _RIG_BOUND_PATTERNS:
            if why == "tailnet-only services":
                target = _TAILNET_GITLAB_URL_RE.sub("", _TAILNET_REPORT_URL_RE.sub("", line))
            else:
                target = line
            if rx.search(target):
                return f"task needs {why}"
    if _rig_live_check(task_text):
        return "task is a live check on the rig (rig systemd units)"
    # A boat-only card never uses the rig, so a sandbox-limit note must not hold it (as in local_only_reason).
    if not boat_only and boat_lacks_access(task_text):
        return "task says Boat lacks the access (rig systemd units or ssh to the rig)"
    return None

ENV_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
GH_SLUG_RE = re.compile(r"github\.com[:/]([^/\s]+/[^/\s]+?)(?:\.git)?/?$", re.I)
# Card mc-spawn-boat-launcher-and-resume: rig-only/owner-gated risks and RemoteVPS work stay local
# (Boat sandboxes have no Tailscale, RemoteVPS SSH, 1Password, or local systemd access).
LOCAL_ONLY_RISKS = frozenset({
    "service-deploy",
    "ingest-install",  # rig OpenBB ingest install: rig files, rig systemd units, ssh remotevps (card fm-isolate-rig-ingest-profile)
    "kb-build",  # owner standing rule 2026-12-07: knowledge-base work runs on omarchy-rig (card fm-boat-kb-rig-only)
    "orders",
    "arming",
    "engine-deploy",
    "secrets",
    "destructive",
    "risk-settings",
    "money",
    "paid-cost",
})
# Excludes path segments like `infra/remotevps/README.md` via `/` in the lookarounds, while matching
# `RemoteVPS`, `remote-vps`, `remotevps-deploy`, `root@remotevps`, `remotevps:vertex-web`, `vertex-status-b1-remotevps`.
REMOTEVPS_RE = re.compile(r"(?<![a-z0-9/])remote-?vps(?![a-z0-9/])", re.I)
HEADER_PREFIX = r"^\s*(?:[-*]\s+)?(?:\*\*)?"
_TASK_RISK_RE = re.compile(rf"(?im){HEADER_PREFIX}Risk(?:\*\*)?:\s*(?:\*\*)?\s*`?([a-z0-9_-]+)`?(?:\b|$)")
_TASK_DEPLOY_RE = re.compile(rf"(?im){HEADER_PREFIX}Deploy(?:\*\*)?:\s*(?:\*\*)?\s*(.+)$")
_TASK_HOST_RE = re.compile(rf"(?im){HEADER_PREFIX}Host(?:\*\*)?:\s*(?:\*\*)?\s*(.+)$")
_TASK_TAGS_RE = re.compile(rf"(?im){HEADER_PREFIX}Tags(?:\*\*)?:\s*(?:\*\*)?\s*(.+)$")
_TASK_STACK_RE = re.compile(rf"(?im){HEADER_PREFIX}Stack(?:\*\*)?:\s*(?:\*\*)?\s*`?([^`*,;\r\n]+)`?")
_TASK_REPO_RE = re.compile(rf"(?im){HEADER_PREFIX}Repo(?:\*\*)?:\s*(?:\*\*)?\s*(.+)$")
_TASK_H1_RE = re.compile(r"(?im)^#\s+(.+)$")
NO_DEPLOY_RE = re.compile(r"^(?:none|no\b|n/?a\b)", re.I)
_NEGATED_LINE_RE = re.compile(r"^\s*(?:[-*]\s+)?(?:\*\*)?(?:out of scope|non-?goals?|never\b|no\b)", re.I)
SSH_REMOTEVPS_RE = re.compile(
    r"(?i)(?:^|[\s`\"'(\[;|&])(?:[a-z0-9_./-]+/)?ssh(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+(?:[a-z0-9._-]+@)?remote-?vps(?![a-z0-9/])"
)
_DEPLOY_QVPS_SVC_RE = re.compile(r"\bvertex-(?:web|history)\b", re.I)
# Card autogrind-auto-resume-blocked: automatic fallback to local rig when a previous Boat run hit a sandbox or
# local-network limitation (no Tailscale, RemoteVPS/localhost unreachable, serialized rig-only merge inside Boat).
BOAT_FALLBACK_REASON = "previous Boat receipt hit sandbox/local-network limitation"
_BOAT_FALLBACK_QUOTA_RE = re.compile(
    r"\b(?:individual\s+quota|antigravity\s+quota|rate\s+limit|quota\s+reached|claude\s+limit|resource_exhausted|429|too\s+many\s+requests|usage\s+limit)\b",
    re.I,
)
_BOAT_FALLBACK_MARKER_RE = re.compile(
    r"\b(?:boat|bx_[a-z0-9]{6,}|(?:cloud\s+)?sandbox)\b|sandbox[- ]network|sandbox\s+limitation",
    re.I,
)
_BOAT_FALLBACK_LIMIT_RE = re.compile(
    r"\bblocked\b[^.\n]{0,80}\b(?:in|inside)\s+(?:a\s+)?(?:boat(?:\.dev)?\s+)?(?:cloud\s+)?sandbox\b"
    r"|\b(?:cannot|can['’]t|couldn['’]t|unable\s+to)\s+(?:reach|connect(?:\s+to)?|access)\s+(?:the\s+)?(?:https?://)?(?:remote-?vps|localhost|127\.0\.0\.1|tailscale|omarchy-rig|local\s+rig)\b"
    r"|\b(?:remote-?vps|localhost|127\.0\.0\.1|tailscale|omarchy-rig|local\s+rig)\b(?:[^.\n]|\.\d){0,80}\bunreachable\b"
    r"|\bno\s+tailscale\b"
    r"|\bno\s+ssh\s+(?:to|access|keys?|config|agent|tunnel)\b"
    # Card boat-fallback-rigfile-receipt: rig home files (~/.omp, ~/.config, ~/Documents, ~/.local) are not in the
    # Boat checkout, and the Mac is reachable only from the rig.
    r"|\b(?:cannot|can['’]t|can\s+not|could\s*n['’o]t|couldn['’]t|unable\s+to|failed\s+to)\s+(?:write|edit|modify|update|read|access)\b"
    r"(?:[^.\n]|\.\w){0,60}?(?:~|\$HOME|\$\{HOME\}|/home/owner)/(?:\.omp|\.config|\.local|Documents)\b"
    # Card autogrind-route-legacy-sync-to-rig: Boat sandbox lacks ~/Documents/reports/web/chief and scripts/legacy-sync.mjs inputs.
    r"|(?:~|\$HOME|\$\{HOME\}|/home/[\w.-]+)/(?:\.omp|\.config|\.local|Documents)(?:/[^\s`'\"<>()\[\],;]*)?[`'\"]?\s+(?:is\s+(?:absent|missing|unavailable)|does\s+not\s+exist|(?:was\s+)?not\s+found)\b"
    r"|\b(?:cannot|can['’]t|can\s+not|could\s*n['’o]t|couldn['’]t|unable\s+to|failed\s+to)\s+(?:run|execute|sync|deploy)\b"
    r"(?:[^.\n]|\.\w){0,60}?(?:scripts/)?legacy-sync\.mjs(?!(?:[\w-]|\.\w))"
    r"|\b(?:cannot|can['’]t|can\s+not|could\s*n['’o]t|couldn['’]t|unable\s+to|failed\s+to)\s+ssh\b[^.\n]{0,30}?\b(?:in)?to\s+(?:the\s+)?(?:mac(?:book)?|omarchy-mac|mac-dev|omarchy-rig|rig)\b"
    r"|\bno\s+(?:ssh\s+)?(?:route|access)\s+to\s+(?:the\s+)?(?:mac(?:book)?|omarchy-mac|mac-dev)\b"
    r"|\blocal[- ]network\s+limitation\b"
    r"|\bfinal\s+serialized\s+merge\s+inside\s+boat(?:\.dev)?\s+sandbox\b"
    # Card orphan-pr-boat-duplicate-mr-loop: rig-GitLab Boat push-prefix / read-only API restrictions.
    r"|\b(?:cannot|can['’]t|can\s+not|unable\s+to|refused|denied|forbids?)\s+(?:merge|close|update|push\s+to)\b[^.\n]{0,60}\b(?:gitlab\s+mr|mr\s*!\d+|existing\s+mr\s+branch)\b"
    r"|\b(?:push(?:es)?|writes?)\s+(?:are\s+)?(?:restricted|limited)\s+to\s+`?(?:refs/heads/)?(?:fm|mc)-boat/"
    r"|\bgitlab\s+api\s+(?:is\s+)?read[- ]only\b"
    # Card prguard-route-gitlab-gated-github-pr-to-rig: GitLab-gated GitHub checkout in Boat cannot reach rig GitLab CI.
    r"|\b(?:cannot|can['’]t|can\s+not|couldn['’]t|unable\s+to)\s+(?:reach|connect(?:\s+to)?|access|verify|run|trigger)\s+(?:the\s+)?(?:rig\s+gitlab(?:\s+ci)?|gitlab-rig)\b"
    r"|\bno\s+(?:rig\s+gitlab|gitlab-rig)\s+(?:access|remote|tunnel|ci)\b"
    r"|\bgitlab[- ]gated\b[^.\n]{0,60}\b(?:cannot|can['’]t|can\s+not|unable\s+to|no\s+(?:rig\s+)?gitlab|requires?\s+(?:the\s+)?(?:local\s+)?rig)\b",
    re.I,
)
_RIG_ONLY_BLOCKED_RE = re.compile(
    r"\bblocked\b[^.\n]{0,60}\brig[- ]only\b|\brequires?\s+(?:the\s+)?local\s+rig\b"
    r"|\bgitlab\s+api\s+(?:is\s+)?read[- ]only\b[^.\n]{0,80}\b(?:cannot|can['’]t|unable\s+to)\s+(?:merge|close|update)\b"
    r"|\b(?:push(?:es)?|writes?)\s+(?:are\s+)?(?:restricted|limited)\s+to\s+`?(?:refs/heads/)?(?:fm|mc)-boat/",
    re.I,
)
# Card retry-cause-vertex-option-twin-liquidity-result: the forms in which real receipts of Boat jobs say that the work
# needs the rig. They count only for a job that ran on Boat, and not in a negated clause ("no longer needs the rig").
# _RIG_ACCESS is too wide here (ssh, systemd, the Mac). Boat reaches the rig GitLab through the tunnel.
_RIG_NAME = r"(?:omarchy-)?rig(?!(?:['’]s)?\s+(?:ci\s+)?(?:gitlab|runners?|tunnel)\b|[\w-])"
_THE_RIG = rf"(?:the\s+)?{_RIG_NAME}"
# "Tests ran on the rig, not in a Boat" tells of a finished run.
_NOT_A_REPORT = "".join(f"(?<!{w} )" for w in ("ran", "was run", "were run", "been run", "passed"))
# "can be tested only on the rig" is a need, so the next words are no part of _NOT_A_REPORT. A store can "live on the rig" too.
_WORK_ON_THE_RIG = rf"{_NOT_A_REPORT}(?<!tested )(?<!checked )(?<!verified )(?<!verified live )\bon\s+{_THE_RIG}"
_THIS_BOAT = r"(?:this|the|a)\s+(?:(?:boat(?:\.dev)?|cloud|research|read-only)\s+){0,3}(?:sandbox|boat)\b"
_RIG_NEEDED_FORMS: dict[str, str] = {
    "only on the rig": rf"{_NOT_A_REPORT}\bonly\s+(?:on|from)\s+{_THE_RIG}|\bon\s+{_THE_RIG}\s+only\b",
    "on the rig, this Boat cannot read it": (
        rf"{_WORK_ON_THE_RIG}{_CLAUSE}{{0,40}}?\b(?:not\s+(?:in|on)\s+{_THIS_BOAT}"
        rf"|{_THIS_BOAT}\s+(?:cannot|can\s+not|can['’]t|could\s+not|couldn['’]t)\s+(?:read|reach|see|access|open|use)\b)"
    ),
    "on the rig, not reachable from this sandbox": (
        rf"(?<![\w-]){_RIG_NAME}{_CLAUSE}{{0,40}}?\bnot\s+reachable\s+from\s+{_THIS_BOAT}"
    ),
    "must run on the rig": rf"\b(?:must|has\s+to|have\s+to|needs?\s+to)\s+(?:be\s+(?:run|done|started)|be|run)\s+on\s+{_THE_RIG}",
    "no route to the rig": (
        rf"\bno\s+(?:[\w-]+\s+(?:or|and)\s+)?(?:ssh\s+)?(?:route|access|keys?|login)\s+to\s+{_THE_RIG}"
        r"|\bno\s+(?:omarchy-)?rig\s+access\b"
        rf"|\b(?:cannot|can\s+not|can['’]t|could\s+not|couldn['’]t)\s+(?:reach|access|connect\s+to)\s+{_THE_RIG}"
    ),
    "on the rig, not Boat": (
        rf"(?:{_WORK_ON_THE_RIG}|\bin\s+a\s+rig\s+(?:pane|session)\b){_CLAUSE}{{0,40}}?"
        r"\bnot\s+(?:(?:in|on|(?:re)?start|(?:re)?launch)\s+)?(?:(?:a|this|the)\s+)?boat\b"
    ),
    "needs the rig": rf"\bneeds?\s+(?:the\s+{_RIG_NAME}(?=\s*(?:$|[(.,;:])|\s+(?:to|for|because)\b)|rig\s+files\b)",
}
_RIG_NEEDED_RE = re.compile("|".join(_RIG_NEEDED_FORMS.values()), re.I)
# "does not run because the key is only on the rig": the negation ends at the conjunction.
_SAME_CLAUSE_WORD = r"(?:(?!(?:and|as|because|but|since|so|where|which|while)\b)[\w'’-]+\s+)"
_RIG_NEED_NEGATED_RE = re.compile(
    rf"\bno\s+longer\s+{_SAME_CLAUSE_WORD}{{0,6}}$|(?:\b(?:not|never|no|nothing|nobody|none)|n['’]t)\s+{_SAME_CLAUSE_WORD}{{0,3}}$", re.I)


def _says_rig_needed(text: str) -> bool:
    """True when `text` says, in one of _RIG_NEEDED_FORMS and without a negation before it, that the work needs the rig."""
    return any(not _RIG_NEED_NEGATED_RE.search(text[max(0, m.start() - 60):m.start()]) for m in _RIG_NEEDED_RE.finditer(text))


# Card boat-receipt-needs-rig-field (owner yes 2026-12-31): a Boat job says "this needs the rig" in the receipt field
# `needsRig` (mc receipt ... --needs-rig "<what>"|no). A blocked summary with one of these names must answer with it.
_NAMES_THE_RIG_RE = re.compile(
    rf"(?<!\w)(?<!\w-)(?:{_RIG_NAME}|rig[- ]only\b|remote-?vps\b|tailscale\b)"
    # The home folder in a sandbox is /home/user, so `~` can also be a sandbox path; /home/owner never is.
    r"|(?:~|\$HOME|\$\{HOME\})/(?:\.omp|\.config|\.local|Documents)\b|/home/owner\b",
    re.I,
)
NEEDS_RIG_MAX = 200
# "no", also with a reason ("no, only mentioned"); "no ssh key for the rig" is a need. The same pattern as in kit/bin/mc.
_NEEDS_RIG_NO_RE = re.compile(r"(?:no|none|false|n/a)\s*(?:$|[.,;:!(–—]|--? )", re.I)


def clean_needs_rig(val: object) -> str | bool | None:
    """The receipt field `needsRig`: one line of text (what the work needs), False ("no"), or None (not given, unusable)."""
    if val is False:
        return False
    # Without the leading dashes, which mc would read as a missing value: it would refuse the whole receipt.
    text = " ".join(val.split()).lstrip("- ")[:NEEDS_RIG_MAX] if isinstance(val, str) else ""
    return False if _NEEDS_RIG_NO_RE.match(text) else text or None


def needs_rig_args(rec: dict | None) -> list[str]:
    """The `mc receipt` arguments that keep the field of `rec` in a new receipt. mc takes them only with `blocked`."""
    need = clean_needs_rig((rec or {}).get("needsRig"))
    if need is None or (rec or {}).get("status") != "blocked":
        return []
    return ["--needs-rig", need or "no"]


def task_header_lines(task_text: str) -> str:
    """First 25 lines of task_text plus the first 25 lines after a leading `---` divider (mc-autogrind write_brief)."""
    if not task_text:
        return ""
    lines = task_text.splitlines()
    parts = list(lines[:25])
    for idx, ln in enumerate(lines[:50]):
        if ln.strip() == "---":
            parts.extend(lines[idx + 1 : idx + 26])
            break
    return "\n".join(parts)


def _iter_card_tags(card: dict | None) -> list[str]:
    raw = (card or {}).get("tags")
    if isinstance(raw, (list, tuple, set)):
        return [str(t).strip() for t in raw if str(t).strip()]
    if isinstance(raw, str):
        return [t.strip() for t in re.split(r"[,\s]+", raw) if t.strip()]
    return []


def boat_fallback_local_reason(
    *,
    card: dict | None = None,
    receipt: dict | None = None,
) -> str | None:
    """Return a local-fallback reason if a prior Boat run hit a sandbox/local-network limitation, else None."""
    c = card if isinstance(card, dict) else {}
    cid = str(c.get("id") or "").strip()
    host = ""
    if isinstance(receipt, dict) and receipt:
        host = str(receipt.get("host") or "").strip().lower()
        rcard = str(receipt.get("card") or "").strip()
        if cid and rcard and rcard != cid:
            return None
        if str(receipt.get("result") or "").strip().lower() == "done":
            return None
        # The field wins over the words of the summary, also over the quota words.
        need = clean_needs_rig(receipt.get("needsRig"))
        if need is not None:
            return BOAT_FALLBACK_REASON if need else None
        text = str(receipt.get("summary") or "")
    else:
        note = str(c.get("n") or "").lstrip()
        # Only inspect applied R11 non-done receipt notes when no receipt dict is supplied so prose notes on fresh
        # planned cards never trigger a false boat=off fallback.
        if not note.startswith("🧾 Receipt ") or note.startswith("🧾 Receipt done"):
            return None
        text = note
    if not text.strip():
        return None
    if _BOAT_FALLBACK_QUOTA_RE.search(text):
        return None
    marker = bool(_BOAT_FALLBACK_MARKER_RE.search(text))
    if (marker and _BOAT_FALLBACK_LIMIT_RE.search(text)) or _RIG_ONLY_BLOCKED_RE.search(text):
        return BOAT_FALLBACK_REASON
    # mc writes `host` into each new receipt. Without it (an old receipt, or only the card note) the text must name Boat.
    if (host == "boat" or (not host and marker)) and _says_rig_needed(text):
        return BOAT_FALLBACK_REASON
    return None


def orphan_gitlab_mr_local_reason(
    *,
    card: dict | None = None,
    card_id: str | None = None,
    task_text: str = "",
    repo_remote: str | None = None,
    cwd: str | None = None,
) -> str | None:
    """Card orphan-pr-boat-duplicate-mr-loop: keep orphan-pr-* rig-GitLab MR cards on the local rig.
    GitHub orphan-pr-* cards and ordinary non-orphan rig-GitLab cards return None (stay Boat-eligible)."""
    c = card if isinstance(card, dict) else {}
    cid = str(card_id or c.get("id") or "").strip()
    if not cid.startswith("orphan-pr-"):
        return None
    if _RIG_GITLAB_MR_URL_RE.search(str(c.get("l") or "")):
        return ORPHAN_GITLAB_MR_LOCAL_REASON
    header = task_header_lines(task_text)
    if header and (_RIG_GITLAB_MR_URL_RE.search(header) or _ORPHAN_PR_GITLAB_HEADER_RE.search(header)):
        return ORPHAN_GITLAB_MR_LOCAL_REASON
    remote = repo_remote if repo_remote is not None else (git_origin_url(cwd) if cwd else None)
    if gitlab_rig_path_from_remote(remote):
        return ORPHAN_GITLAB_MR_LOCAL_REASON
    return None


def _rig_gitlab_path_any(remote_url: str | None) -> str | None:
    """Return owner/repo project path if remote_url points to rig GitLab (any SSH/loopback/tailnet form), else None."""
    if not remote_url:
        return None
    m = _RIG_GITLAB_REMOTE_EXTRA_RE.match(str(remote_url).strip())
    if not m:
        return None
    path = m.group(1)
    if path.lower().endswith(".git"):
        path = path[:-4]
    segs = path.split("/")
    if len(segs) < 2 or any(not s or s in (".", "..") for s in segs):
        return None
    return path


def _is_own_github_slug(slug: str) -> bool:
    """True when owner/repo belongs to a controlled GitHub owner (same rule as mc_orphans.own_repo)."""
    if HERE not in sys.path:
        sys.path.insert(0, HERE)
    import mc_pr_owners  # noqa: PLC0415  shared with the PR tools (card gr-org-rename-pr-tools)

    return mc_pr_owners.own_repo(slug)


def _norm_gh_pr_url(url: str | None) -> str | None:
    if not url:
        return None
    m = _ORPHAN_GH_PR_URL_RE.search(str(url))
    if not m:
        return None
    return f"https://github.com/{m.group(1).lower()}/pull/{m.group(2)}"


def _configured_gitlab_gated_repos(
    *,
    gitlab_gated_repos: Iterable[str] | str | None = None,
    gitlab_gated_file: str | None = None,
    allow_host_default: bool = False,
) -> set[str]:
    """Explicit owner/repo slugs (lowercased) from args, MC_GITLAB_GATED_REPOS, and optional config file."""
    slugs: set[str] = set()
    if isinstance(gitlab_gated_repos, str):
        for tok in re.split(r"[,\s]+", gitlab_gated_repos.strip()):
            if tok:
                slugs.add(tok.lower())
    elif gitlab_gated_repos is not None:
        for tok in gitlab_gated_repos:
            s = str(tok or "").strip()
            if s:
                slugs.add(s.lower())
    raw = os.environ.get("MC_GITLAB_GATED_REPOS") or ""
    for tok in re.split(r"[,\s]+", raw.strip()):
        if tok:
            slugs.add(tok.lower())
    if gitlab_gated_file is not None:
        cfg = str(gitlab_gated_file)
    elif "MC_GITLAB_GATED_FILE" in os.environ:
        cfg = os.environ.get("MC_GITLAB_GATED_FILE") or ""
    elif allow_host_default:
        cfg = os.path.expanduser("~/.config/omp-discord/gitlab-gated-repos.txt")
    else:
        cfg = ""
    if cfg and cfg.strip().lower() not in ("", "off", "none"):
        p = os.path.expanduser(cfg.strip())
        if os.path.isfile(p):
            try:
                with open(p) as f:
                    for ln in f:
                        s = ln.split("#", 1)[0].strip()
                        if s:
                            slugs.add(s.lower())
            except OSError:
                pass
    return slugs


def _prstate_gh_ci_status(
    cid: str,
    pr_url: str | None,
    *,
    prstate_path: str | None = None,
    allow_host_default: bool = False,
) -> str | None:
    """Return prstate.json badge state for cid / normalized pr_url, or None when absent/unreadable."""
    if prstate_path is not None:
        raw = str(prstate_path).strip()
        if raw.lower() in ("", "off", "none"):
            return None
        path = os.path.expanduser(raw)
    elif "MC_PRWATCH_PRSTATE" in os.environ:
        raw = (os.environ.get("MC_PRWATCH_PRSTATE") or "").strip()
        if raw.lower() in ("", "off", "none"):
            return None
        path = os.path.expanduser(raw)
    elif allow_host_default:
        items_env = os.environ.get("MC_ITEMS")
        if items_env:
            path = os.path.join(os.path.dirname(os.path.expanduser(items_env)), "prstate.json")
        else:
            mc_dir = os.environ.get("MC_DIR") or os.path.join(
                os.environ.get("REPORTS_WEB_DIR") or os.path.expanduser("~/Documents/reports/web"),
                "chief",
            )
            path = os.path.join(os.path.expanduser(mc_dir), "prstate.json")
    else:
        return None
    try:
        with open(path) as f:
            data = json.load(f)
    except (OSError, ValueError):
        return None
    cards = data.get("cards") if isinstance(data, dict) else None
    if not isinstance(cards, dict):
        return None
    want_url = _norm_gh_pr_url(pr_url)
    if cid:
        ent = cards.get(cid)
        if isinstance(ent, dict):
            ent_url = _norm_gh_pr_url(ent.get("pr"))
            if not want_url or not ent_url or ent_url == want_url:
                st = str(ent.get("state") or "").strip().lower()
                if st:
                    return st
    if want_url:
        for v in cards.values():
            if isinstance(v, dict) and _norm_gh_pr_url(v.get("pr")) == want_url:
                st = str(v.get("state") or "").strip().lower()
                if st:
                    return st
    return None


def _gitlab_project_info_boat(project_path: str, *, allow_live_api: bool = False, timeout: float = 2.0) -> dict | None:
    """Return rig GitLab project dict for project_path, or None when absent/unreadable.
    Honors MC_ORPHAN_GITLAB_PROJECTS first; live loopback GET is gated on allow_live_api and MC_GITLAB_GATED_API."""
    if not project_path or ".." in project_path:
        return None
    fx = os.environ.get("MC_ORPHAN_GITLAB_PROJECTS")
    if fx is not None:
        if fx.strip().lower() in ("", "off", "none"):
            return None
        try:
            with open(os.path.expanduser(fx)) as f:
                data = json.load(f)
        except (OSError, ValueError):
            return None
        if not isinstance(data, dict):
            return None
        if project_path in data:
            v = data[project_path]
            return v if isinstance(v, dict) else None
        low = project_path.lower()
        for k, v in data.items():
            if str(k).lower() == low:
                return v if isinstance(v, dict) else None
        return None
    if not allow_live_api:
        return None
    if (os.environ.get("MC_GITLAB_GATED_API") or "").strip().lower() in ("off", "none", "0", "false"):
        return None
    api = (os.environ.get("MC_GITLAB_API") or f"http://127.0.0.1:{GITLAB_RIG_HTTP_PORT}/api/v4").rstrip("/")
    ckey = (api, project_path.lower())
    now = time.monotonic()
    hit = _GITLAB_PROJ_CACHE.get(ckey)
    if hit and now - hit[0] < _GITLAB_PROJ_TTL_S:
        return hit[1]
    tok_path = os.environ.get("OMP_GITLAB_TOKEN_FILE") or os.path.expanduser("~/.config/gitlab-rig/token")
    try:
        with open(tok_path) as f:
            tok = f.read().strip()
    except OSError:
        return None
    if not tok:
        return None
    u = f"{api}/projects/{urllib.parse.quote(project_path, safe='')}"
    try:
        with urllib.request.urlopen(urllib.request.Request(u, headers={"PRIVATE-TOKEN": tok}), timeout=timeout) as r:
            d = json.load(r)
        val = d if isinstance(d, dict) else None
        _GITLAB_PROJ_CACHE[ckey] = (now, val)
        return val
    except urllib.error.HTTPError as e:
        if e.code == 404:
            _GITLAB_PROJ_CACHE[ckey] = (now, None)
        return None
    except Exception:
        return None


def _has_active_gitlab_ci_boat(proj: dict | None, *, checkout_dir: str | None = None) -> str | None:
    """Return active CI config string if this non-archived rig GitLab project runs CI, else None."""
    if not isinstance(proj, dict) or proj.get("archived"):
        return None
    ci = str(proj.get("ci_config_path") or "").strip()
    if ci:
        low = ci.lower()
        if low == "no-ci.yml" or low.startswith("no-ci.yml@"):
            return None
        return ci
    if checkout_dir:
        p = os.path.expanduser(str(checkout_dir))
        if os.path.isfile(os.path.join(p, ".gitlab-ci.yml")):
            return ".gitlab-ci.yml"
    return None


def orphan_gitlab_gated_github_pr_local_reason(
    *,
    card: dict | None = None,
    card_id: str | None = None,
    task_text: str = "",
    repo_remote: str | None = None,
    cwd: str | None = None,
    allow_cwd_remotes: bool | None = None,
    gitlab_gated_repos: Iterable[str] | str | None = None,
    gitlab_gated_file: str | None = None,
    prstate_path: str | None = None,
) -> str | None:
    """Card prguard-route-gitlab-gated-github-pr-to-rig (Layer 3): keep unstamped orphan-pr-* GitHub PR cards on
    GitLab-gated repos on the local rig. Pure GitHub-CI orphan PRs and non-orphan cards return None."""
    c = card if isinstance(card, dict) else {}
    cid = str(card_id or c.get("id") or "").strip()
    if not cid.startswith("orphan-pr-"):
        return None
    allow_host = (repo_remote is None) if allow_cwd_remotes is None else bool(allow_cwd_remotes)

    slug: str | None = None
    pr_url: str | None = None
    l_val = str(c.get("l") or "")
    header = ""
    m_l = _ORPHAN_GH_PR_URL_RE.search(l_val)
    if m_l:
        slug = m_l.group(1)
        pr_url = f"https://github.com/{slug}/pull/{m_l.group(2)}"
    if not slug:
        header = task_header_lines(task_text)
        if header:
            m_h = _ORPHAN_GH_PR_URL_RE.search(header)
            if m_h:
                slug = m_h.group(1)
                pr_url = f"https://github.com/{slug}/pull/{m_h.group(2)}"
            else:
                m_t = _ORPHAN_PR_GH_HEADER_RE.search(header)
                if m_t:
                    slug = m_t.group(2)
                    pr_url = f"https://github.com/{slug}/pull/{m_t.group(1)}"
    if not slug and (_NON_GH_MR_URL_RE.search(l_val) or (header and _NON_GH_MR_URL_RE.search(header))):
        return None

    remotes: dict[str, list[str]] = git_remote_urls(cwd) if (allow_host and cwd) else {}
    if not slug:
        if repo_remote:
            slug = github_slug_from_remote(repo_remote)
        elif remotes:
            for u in remotes.get("origin", ()):
                slug = github_slug_from_remote(u)
                if slug:
                    break
    if not slug:
        return None

    # Check 1: Explicit config / env override (always honored, even for non-default owners).
    configured = _configured_gitlab_gated_repos(
        gitlab_gated_repos=gitlab_gated_repos,
        gitlab_gated_file=gitlab_gated_file,
        allow_host_default=allow_host,
    )
    if slug.lower() in configured:
        return ORPHAN_GITLAB_GATED_GH_LOCAL_REASON

    # Guard Checks 2-3 against third-party basename collisions (mirrors mc_orphans.own_repo).
    if not _is_own_github_slug(slug):
        return None

    # Check 2 (collect local checkout remotes when allowed): rig-GitLab origin is unconditional.
    alt_gl_paths: list[str] = []
    for rname, urls in remotes.items():
        for u in urls:
            gl_path = _rig_gitlab_path_any(u)
            if not gl_path:
                continue
            if rname == "origin":
                return ORPHAN_GITLAB_GATED_GH_LOCAL_REASON
            if gl_path not in alt_gl_paths:
                alt_gl_paths.append(gl_path)

    # Check prstate.json: active GitHub CI keeps the card Boat-eligible.
    pr_st = _prstate_gh_ci_status(cid, pr_url, prstate_path=prstate_path, allow_host_default=allow_host)
    if pr_st in _ACTIVE_GH_CI_STATES:
        return None
    confirmed_no_ci = pr_st == "no-ci"

    # Check 3: Rig GitLab active CI check (mirror Layer 1 candidate order).
    candidates: list[str] = [*alt_gl_paths, slug]
    if "/" in slug:
        gl_owner = (os.environ.get("MC_GITLAB_OWNER") or "owner").strip()
        if gl_owner:
            candidates.append(f"{gl_owner}/{slug.split('/', 1)[1]}")

    seen_paths: set[str] = set()
    alt_definitive_inactive = False
    alt_api_unknown: list[str] = []
    for cand in candidates:
        if not cand or cand.lower() in seen_paths:
            continue
        seen_paths.add(cand.lower())
        proj = _gitlab_project_info_boat(cand, allow_live_api=allow_host)
        if proj is not None:
            ci = _has_active_gitlab_ci_boat(proj, checkout_dir=(cwd if allow_host else None))
            if ci:
                return ORPHAN_GITLAB_GATED_GH_LOCAL_REASON
            if cand in alt_gl_paths:
                alt_definitive_inactive = True
        elif cand in alt_gl_paths:
            alt_api_unknown.append(cand)

    # Non-origin rig-GitLab remote fallback ONLY when GitLab API was absent/unreachable (never override
    # a definitive archived or no-ci.yml project dict) and prstate confirms no-ci.
    if alt_api_unknown and not alt_definitive_inactive and confirmed_no_ci:
        return ORPHAN_GITLAB_GATED_GH_LOCAL_REASON
    return None


# Card autogrind-route-ci-config-to-rig: protected CI-config repos (Design §4) and any `!pattern`
# project excluded in boat-gitlab.allow never route to Boat.
DEFAULT_RIG_ONLY_GITLAB_PROJECTS: tuple[str, ...] = ("owner/ci-config",)
_EXCL_GENERIC_BASENAMES = frozenset({
    "docs", "test", "tests", "tools", "scripts", "config", "main", "work", "data", "app", "api", "web", "src", "lib",
})
_EXCL_BARE_ALLOWED_AFTER = frozenset({
    "repo", "repository", "branch", "main", "master", "and", "or", "for", "with", "from", "so", "to", "on", "in",
    "at", "via", "using", "when", "if", "after", "before", "without", "as", "because", "then", "first", "too",
    "only", "instead", "since", "while",
})
_EXCL_META_MOD_WORDS = frozenset({
    "card", "cards", "routing", "detection", "handling", "matching", "parsing", "filtering",
    "exclusion", "exclusions", "rule", "rules", "policy", "logic", "check", "checks",
    "guard", "guards", "helper", "helpers", "test", "tests", "support", "docs",
})
_EXCL_META_OF_PRE_RE = re.compile(
    r"\b(?:routing|detection|handling|matching|parsing|filtering|exclusions?|mentions?|"
    r"recognition|classification|treatment|guarding|blocking|skipping|support|coverage|testing|tests)\s*$",
    re.I,
)
_EXCL_COMPOUND_MOD_RE = re.compile(
    r"^\s+(?:and|or)\b(?:(?!\.\s)[^;,\n]){0,40}\b(?:cards?|routing|detection|helpers?|guards?|tests?|handling|rules?|policy|exclusions?|logic|checks?|docs?)\b",
    re.I,
)
_EXCL_FENCE_RE = re.compile(r"(?s)```.*?```")
_EXCL_QUOTED_RE = re.compile(r"""(?:"[^"\n]{1,200}"|(?<!\w)'[^'\n]{1,200}'(?!\w))""")
_EXCL_RECEIPT_RE = re.compile(
    r"(?:🧾\s*Receipt\b|(?:^|\n|\|)\s*Receipt\s+(?:done|blocked|failed)\b|(?:^|\n|\.\s+|\|\s*)\s*Receipt(?:\s+(?:done|blocked|failed))?\s*[:(]).*$",
    re.I | re.S,
)
_EXCL_FOLLOWUP_RE = re.compile(
    r"\b(?:filed|created|opened|logged|added)\s+(?:a\s+)?(?:rig\s+)?follow-?up(?:\s+(?:card|ticket|issue|task))?\b(?:(?!\.\s)[^\n;])*",
    re.I,
)
_EXCL_DESTRUCTIVE_VERB = r"(?:remove|removing|delete|deleting|drop|dropping)"
_EXCL_EDIT_VERB = (
    r"(?:wire|wiring|add|adding|edit|editing|update|updating|fix|fixing|change|changing|"
    r"modify|modifying|patch|patching|commit|committing|push|pushing|sync|syncing|move|moving|"
    r"copy|copying|port|porting|remove|removing|delete|deleting|drop|dropping|harden|hardening|"
    r"populate|populating|enable|enabling|disable|disabling|protect|protecting|configure|configuring|"
    r"bump|bumping|create|creating|migrate|migrating|write|writing|include|including)"
)
_EXCL_SEG = r"[a-z0-9]+(?:[._-]+[a-z0-9]+)*"
_EXCL_QUAL_SLUG = rf"{_EXCL_SEG}(?:/{_EXCL_SEG})+"
_EXCL_PROJ_SLUG = rf"`?(?P<proj>{_EXCL_QUAL_SLUG}|[a-z][a-z0-9_-]{{3,}})`?"
_EXCL_NEG_SPAN_RE = re.compile(
    r"\b(?:"
    r"(?:no|without)\s+access\s+to\b(?:(?!\.\s)[^\n;])*"
    r"|(?:cannot|can['’]t|could\s+not|couldn['’]t|do\s+not|don['’]t|does\s+not|doesn['’]t|"
    r"did\s+not|didn['’]t|will\s+not|won['’]t|never|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|unable\s+to)\s+"
    rf"(?:reach|access|touch|{_EXCL_EDIT_VERB})\b(?:(?!\.\s)[^\n;])*"
    r"|(?:outside|not\s+in|rather\s+than|instead\s+of|(?:this|current)\s+job['’]?s\s+scope\s+is)\s+"
    r"(?:the\s+)?(?:current\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?"
    rf"`?{_EXCL_SEG}(?:/{_EXCL_SEG})*`?"
    r")",
    re.I,
)
_EXCL_EDIT_CLAUSE_RE = re.compile(
    rf"(?i)\b(?:into|{_EXCL_EDIT_VERB})\b(?:(?!\.\s)[^\n;(]|\([^)\n]{{0,80}}\)|\((?=[^)\n]{{81}}|[^)\n]*$)){{0,240}}"
)
_EXCL_DESTRUCTIVE_START_RE = re.compile(rf"(?i)^{_EXCL_DESTRUCTIVE_VERB}\b")
_EXCL_CLAUSE_VERB_RE = re.compile(
    rf"(?i)\b(?:{_EXCL_EDIT_VERB}|read|reading|fetch|fetching|pull|pulling|clone|cloning|load|loading|inherit|inheriting|mirror|mirroring)\b"
)
_EXCL_PREP_PROJ_RE = re.compile(
    rf"(?i)\b(?P<prep>in|into|to|on|of|under|inside)\s+(?:the\s+)?(?:external\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?"
    rf"{_EXCL_PROJ_SLUG}(?!(?:[\w-]|\.[a-z0-9]))(?P<after>\s+[a-z][a-z0-9_-]*)?"
)
_EXCL_FROM_PROJ_RE = re.compile(
    rf"(?i)\b(?P<prep>from)\s+(?:the\s+)?(?:external\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?"
    rf"{_EXCL_PROJ_SLUG}(?!(?:[\w-]|\.[a-z0-9]))(?P<after>\s+[a-z][a-z0-9_-]*)?"
)
_EXCL_DIRECT_QUAL_RE = re.compile(
    rf"(?i)\b{_EXCL_EDIT_VERB}\s+(?:the\s+)?(?:external\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?"
    rf"`?(?P<proj>{_EXCL_QUAL_SLUG})`?(?!(?:[\w-]|\.[a-z0-9]))(?P<after>\s+[a-z][a-z0-9_-]*)?"
)
_EXCL_ALLOWLIST_AFTER_RE = re.compile(r"^\s+(?:to|from|in|into)\s+(?:the\s+)?`?boat-gitlab\.allow\b", re.I)
_EXCL_DIRECT_FILE_RE = re.compile(
    rf"(?i)\b{_EXCL_EDIT_VERB}\s+(?:the\s+)?(?:external\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?"
    rf"{_EXCL_PROJ_SLUG}\s+`?(?<![\w./-])[\w./-]*\.(?:ya?ml|json|toml|py|ts|js|sh|md)`?(?![\w-])"
)
_EXCL_AT_SPEC_RE = re.compile(
    rf"(?i)`?(?<![\w.-])[\w.-]*\.ya?ml@(?P<proj>{_EXCL_QUAL_SLUG})`?(?![\w-])"
)
_EXCL_CODE_FILE_PRE_RE = re.compile(r"(?<![\w./-])[\w./-]+\.(?:py|ts|js|sh|md)`?\s*$", re.I)
_EXCL_PAREN_QUAL_RE = re.compile(
    rf"(?i)\(\s*(?:(?:the|external|rig[- ]only|gitlab|repo)\s+)*`?(?P<proj>{_EXCL_QUAL_SLUG})`?"
    r"(?:(?:\s*[,;]\s*|\s+)(?:on\s+(?:the\s+)?(?:rig|omarchy-rig)|repo|repository|branch|main|master|only|host\s*:\s*rig))*\s*\)"
)
_EXCL_FILE_PAREN_PROJ_RE = re.compile(
    rf"(?i)`?(?<![\w./-])[\w./-]+\.(?:ya?ml|json|toml)`?\s*\(\s*"
    rf"(?:(?:the|external|rig[- ]only|gitlab|repo)\s+)*{_EXCL_PROJ_SLUG}"
    r"(?:(?:\s*[,;]\s*|\s+)(?:on\s+(?:the\s+)?(?:rig|omarchy-rig)|repo|repository|branch|main|master|only|host\s*:\s*rig))*\s*\)"
)
_EXCL_SUBPATH_RE = re.compile(
    rf"(?i)(?<![\w/.@!-])`?(?P<proj>{_EXCL_SEG}(?:/{_EXCL_SEG})*)/(?:[\w.-]+/)*[\w.-]*\.(?:ya?ml|json|toml|py|ts|js|sh|md)`?(?![\w-])"
)
_EXCL_DECL_RE = re.compile(
    r"(?i)(?:\btarget\s+repo(?:\s+is|\s*:)?|(?:^|\n)\s*[-*]?\s*repo\s*:|\b(?:lives?|sits?)\s+in|\bbelongs?\s+(?:in|to)|\bwork\s+in|\bscope(?:\s+is|\s*:))\s+"
    rf"(?:the\s+)?(?:rig[- ]only\s+)?(?:gitlab\s+)?(?:repo\s+)?{_EXCL_PROJ_SLUG}(?!(?:[\w-]|\.[a-z0-9]))(?P<after>\s+[a-z][a-z0-9_-]*)?"
)
_EXCL_FILE_EXT_RE = re.compile(r"\.(?:ya?ml|json|toml|py|ts|js|sh|md)$", re.I)
_EXCL_PREFIX_RE = re.compile(
    rf"(?i)^`?(?P<proj>{_EXCL_SEG}(?:/(?:[\w.-]+))*)`?\s*:"
)
_EXCL_H1_PREFIX_RE = re.compile(
    rf"(?im)^#\s*(?:(?:Task|Auto-started):\s*)?`?(?P<proj>{_EXCL_SEG}(?:/(?:[\w.-]+))*)`?\s*:"
)
_TASK_REPO_PATH_RE = re.compile(r"(?im)^\s*[-*]?\s*repo\s*:\s*`?([~/][^\s`]+)")


def gitlab_allow_file(gitlab_flag: str | None = None, allow_file: str | None = None) -> str:
    """Path to boat-gitlab.allow next to `gitlab_flag` (or explicit `allow_file`); empty when disabled (`""`)."""
    if allow_file is not None:
        return allow_file
    path = GITLAB_TUNNEL_FLAG if gitlab_flag is None else gitlab_flag
    if not path:
        return ""
    return os.path.join(os.path.dirname(path), "boat-gitlab.allow")


def gitlab_excluded_patterns(gitlab_flag: str | None = None, allow_file: str | None = None) -> list[str]:
    """Return `!pattern` exclusions from boat-gitlab.allow plus built-in protected CI-config projects."""
    af = gitlab_allow_file(gitlab_flag, allow_file)
    pats: list[str] = []
    if af:
        if HERE not in sys.path:
            sys.path.insert(0, HERE)
        import mc_boat_gitlab
        pats = list(mc_boat_gitlab.excluded_projects(af))
    seen = {p.lower() for p in pats}
    for d in DEFAULT_RIG_ONLY_GITLAB_PROJECTS:
        if d.lower() not in seen:
            pats.append(d)
            seen.add(d.lower())
    return pats


def _match_excluded_project_token(token: str, patterns: list[str]) -> str | None:
    """Match an explicit `owner/repo` slug or exact bare repo name against excluded GitLab patterns."""
    import fnmatch
    tok = str(token or "").strip().strip("`").strip("/").rstrip(".")
    if not tok:
        return None
    tok_l = tok.lower()
    if "/" in tok:
        for pat in patterns:
            if fnmatch.fnmatch(tok, pat) or fnmatch.fnmatch(tok_l, pat.lower()):
                return tok
        return None
    if len(tok_l) < 4 or tok_l in _EXCL_GENERIC_BASENAMES:
        return None
    for pat in patterns:
        if "/" not in pat:
            continue
        base = pat.rsplit("/", 1)[-1]
        if any(ch in base for ch in "*?["):
            continue
        if base.lower() == tok_l:
            return pat
    return None


_EXCL_GITHUB_URL_RE = re.compile(
    r"(?i)(?:https?://(?:[^@\s/]+@)?(?:www\.)?github\.com/[^\s`'\"<>()\[\],;]+"
    r"|(?:git@github[A-Za-z0-9._-]*:|ssh://git@github[A-Za-z0-9._-]*(?::\d+)?/)[A-Za-z0-9._/-]+)"
)
_EXCL_GITHUB_QUAL_RE = re.compile(
    r"(?i)(?:\bgithub(?:\.com)?\s+(?:repo\s+)?`?(?P<p1>[A-Za-z0-9._/-]+)`?"
    r"|(?<![A-Za-z0-9._/-])`?(?P<p2>[A-Za-z0-9._/-]+)`?\s*\(\s*github(?:\.com)?\s*\))"
)
_EXCL_GITHUB_STOPWORDS = frozenset({
    "in", "into", "to", "on", "of", "for", "from", "with", "at", "by", "as", "and", "or",
    "is", "are", "was", "were", "the", "a", "an", "that", "this", "not", "no",
})


# Card autogrind-ciconfig-route: a clone URL of a rig GitLab project in card or task text. Web links (merge requests,
# pipelines) are evidence and never match.
_RIG_GITLAB_URL_IN_TEXT_RE = re.compile(
    r"(?i)(?<![\w./@-])<?(?:(?:git@)?gitlab-rig:|ssh://git@(?:127\.0\.0\.1|localhost|gitlab-rig|omarchy-rig[\w.-]*)(?::\d+)?/)"
    rf"({_EXCL_QUAL_SLUG})/?>?(?![\w/-]|\.\w)"
)


# Orders that only the second-project search knows: a `Repo:` value at the start of a line or sentence (a quoted one in
# running text is evidence), or an order at the start of a clause.
_SECOND_REPO_VALUE_RE = re.compile(
    r"(?im)(?:^[ \t]{0,20}(?:[-*][ \t]+)?|[.;][ \t]+)(?:\*\*)?(?:target[ \t]+)?repo"
    r"\s*(?:\*\*)?:\s*(?:\*\*\s*)?(?:rig[- ]gitlab\s+)?[`\"']*(?=<?(?:(?:git@)?gitlab-rig:|ssh://git@))")
_SECOND_QUOTED_RE = re.compile(r"`[^`\n]*`|\"[^\"\n]*\"")
_SECOND_ORDER = (
    r"(?im)(?:^[ \t]{0,20}(?:[-*]|\d+[.)])?[ \t]{0,8}|[.;:,][ \t]+|\b(?:and|then|to|must|please)[ \t]+)"
    r"(?:(?:open|create|file)[ \t]+(?:(?:an?|the)[ \t]+)?(?:\w+[ \t]+)?(?:[mp]r|(?:merge|pull)[ \t]request)|merge|apply|replace|release)\b"
    r"(?:(?!\.\s)[^\n;]){0,200}?\b(?:in|into|on|to|for|against)[ \t]+(?:the[ \t]+)?`?"
)
# The same orders with the project in another place: "in <project>, update x", "clone <project>, change x and push it",
# "update both repos: a and <project>" (also as a list below that line), "add x to the project <project>".
_SECOND_EDIT = r"(?:add|change|commit|edit|fix|patch|push|remove|sync|update|wire)"
_SECOND_CLAUSE_START = r"(?im)(?:^[ \t]{0,20}(?:[-*]|\d+[.)])?[ \t]{0,8}|[.;][ \t]+)"
_SECOND_LEAD = _SECOND_CLAUSE_START + r"(?:in|clone|check[ \t]out)[ \t]+(?:the[ \t]+)?(?:repo[ \t]+|project[ \t]+)?`?"
_SECOND_LEAD_AFTER = rf"`?[ \t]*(?:[,:]|and\b|then\b)(?:(?!\.\s)[^\n;]){{0,200}}?(?<!\bthe\s)\b{_SECOND_EDIT}\b(?![ \t]+(?:fails|is|was|hangs|breaks)\b)"
_SECOND_LEAD_AFTER += r"(?!(?:(?<=push|sync)|(?<=commit))[ \t]+fail)"  # "the push failed" reports, "fix failing CI" orders
_SECOND_GROUP = (
    _SECOND_CLAUSE_START + rf"{_SECOND_EDIT}\b(?:(?!\.\s)[^\n;]){{0,80}}?\b(?:(?:repo|project|repositorie)s\b"
    r"(?:(?:(?!\.\s)[^\n;]){0,200}?|[ \t]*:[ \t]*\n(?:[ \t]*[-*][^\n]*\n){0,10}[ \t]*[-*][ \t]+)"
    r"|(?:to|into|in)[ \t]+(?:the[ \t]+)?(?:repo|project)[ \t]+)`?"
)
_SECOND_SKIP_RE = re.compile(
    r"(?i)\b(?:do\s+not|don['’]t|never|must\s+not|should\s+not|cannot|can['’]t)\s+(?:open|create|file|merge|apply|replace|release)\b[^\n;,.]*"
    r"(?:\.\w[^\n;,.]*)*|\b(?:(?:clones?|cop(?:y|ies))\s+of|no\s+(?:edits?|changes?)\s+(?:in|to))\s+(?:the\s+)?`?[\w./-]+"
)


def _text_gitlab_slug(m: re.Match) -> str:
    return re.sub(r"\.git$", "", m.group(1), flags=re.I)


def _clean_excl_text(text: str, *, strip_receipt: bool = False, patterns: list[str] | None = None) -> str:
    """Strip fences, quoted snippets, receipt notes, follow-up mentions, negated spans, and GitHub URLs/qualifiers."""
    s = str(text or "")
    if not s.strip():
        return ""
    s = _RIG_GITLAB_URL_IN_TEXT_RE.sub(_text_gitlab_slug, s)
    s = _EXCL_FENCE_RE.sub(" ", s)
    if strip_receipt:
        s = _EXCL_RECEIPT_RE.sub("", s)
    kept = [ln for ln in s.splitlines() if not _NEGATED_LINE_RE.match(ln)]
    # One blank line at most: the target patterns below are slow on long runs of blank lines.
    s = "\n".join(ln for k, ln in enumerate(kept) if ln.strip() or (k and kept[k - 1].strip()))
    s = _EXCL_QUOTED_RE.sub(" ", s)
    s = _EXCL_FOLLOWUP_RE.sub(" ", s)
    s = _EXCL_NEG_SPAN_RE.sub(" ", s)
    if "github" in s.lower():
        s = _EXCL_GITHUB_URL_RE.sub(" ", s)

        def _strip_gh_qual(m: re.Match) -> str:
            tok = (m.group("p1") or m.group("p2") or "").strip().strip("`").rstrip(".,;:!?")
            if not tok:
                return m.group(0)
            if patterns is not None:
                return " " if _match_excluded_project_token(tok, patterns) else m.group(0)
            tl = tok.lower()
            if tl in _EXCL_GITHUB_STOPWORDS or ("/" not in tl and len(tl) < 4):
                return m.group(0)
            return " "

        s = _EXCL_GITHUB_QUAL_RE.sub(_strip_gh_qual, s)
    return s


def _bare_modifier_blocked(raw_proj: str, after: str | None, tail: str = "") -> bool:
    """True when a repo token is used as a modifier of meta/card nouns (e.g. `ci-config cards` or `owner/ci-config cards`)."""
    nxt = str(after or "").strip().lower()
    tail_s = str(tail or "").lstrip("`")
    if "/" in (raw_proj or ""):
        if nxt in _EXCL_META_MOD_WORDS:
            return True
        if nxt in ("and", "or") and tail_s and _EXCL_COMPOUND_MOD_RE.match(tail_s):
            return True
        return False
    if nxt and nxt not in _EXCL_BARE_ALLOWED_AFTER:
        return True
    if nxt in ("and", "or") and tail_s and _EXCL_COMPOUND_MOD_RE.match(tail_s):
        return True
    return False


def _match_path_prefixes(raw_dir: str, patterns: list[str]) -> str | None:
    parts = [p for p in str(raw_dir or "").strip("`/").split("/") if p]
    for k in range(len(parts), 0, -1):
        hit = _match_excluded_project_token("/".join(parts[:k]), patterns)
        if hit:
            return hit
    return None


def _find_excluded_target_in_text(chunk: str, patterns: list[str], *, allow_plain_prefix: bool = False) -> str | None:
    """Find an excluded GitLab project targeted in cleaned card/task text."""
    if not chunk.strip():
        return None
    # 1. Edit-verb clauses: inspect direct-object targets, preposition targets, @owner/repo specs, parentheticals, and subpaths.
    for m_cl in _EXCL_EDIT_CLAUSE_RE.finditer(chunk):
        cl = m_cl.group(0)
        for md in _EXCL_DIRECT_QUAL_RE.finditer(cl):
            raw = md.group("proj")
            tail = cl[md.end("proj"):].lstrip("`")
            if not _bare_modifier_blocked(raw, md.group("after"), tail) and not _EXCL_ALLOWLIST_AFTER_RE.match(tail):
                hit = _match_excluded_project_token(raw, patterns)
                if hit:
                    return hit
        for mdf in _EXCL_DIRECT_FILE_RE.finditer(cl):
            hit = _match_excluded_project_token(mdf.group("proj"), patterns)
            if hit:
                return hit
        for prx in (_EXCL_PREP_PROJ_RE, _EXCL_FROM_PROJ_RE):
            for m in prx.finditer(cl):
                prep = (m.group("prep") or "").lower()
                if prep == "of" and _EXCL_META_OF_PRE_RE.search(cl[:m.start()]):
                    continue
                if prep == "from":
                    verbs = list(_EXCL_CLAUSE_VERB_RE.finditer(cl[:m.start()]))
                    if not verbs or not _EXCL_DESTRUCTIVE_START_RE.match(verbs[-1].group(0)):
                        continue
                raw = m.group("proj")
                if _bare_modifier_blocked(raw, m.group("after"), cl[m.end("proj"):]):
                    continue
                hit = _match_excluded_project_token(raw, patterns)
                if hit:
                    return hit
        for m in _EXCL_AT_SPEC_RE.finditer(cl):
            hit = _match_excluded_project_token(m.group("proj"), patterns)
            if hit:
                return hit
        for m in _EXCL_PAREN_QUAL_RE.finditer(cl):
            if _EXCL_CODE_FILE_PRE_RE.search(cl[:m.start()]):
                continue
            hit = _match_excluded_project_token(m.group("proj"), patterns)
            if hit:
                return hit
        for m in _EXCL_FILE_PAREN_PROJ_RE.finditer(cl):
            hit = _match_excluded_project_token(m.group("proj"), patterns)
            if hit:
                return hit
        for m in _EXCL_SUBPATH_RE.finditer(cl):
            hit = _match_path_prefixes(m.group("proj"), patterns)
            if hit:
                return hit
    # 2. Explicit target-repo declarations ("target repo: ...", "lives in ...").
    for m in _EXCL_DECL_RE.finditer(chunk):
        raw = m.group("proj")
        if _bare_modifier_blocked(raw, m.group("after"), chunk[m.end("proj"):]):
            continue
        hit = _match_excluded_project_token(raw, patterns)
        if hit:
            return hit
    # 3. Title or H1 task header prefix ("owner/ci-config: ...", "ci-config/oil.yml: ...").
    prefix_res = (_EXCL_PREFIX_RE, _EXCL_H1_PREFIX_RE) if allow_plain_prefix else (_EXCL_H1_PREFIX_RE,)
    for prx in prefix_res:
        for m in prx.finditer(chunk):
            raw = m.group("proj").strip("`/")
            hit = _match_excluded_project_token(raw, patterns)
            if hit:
                return hit
            if "/" in raw and _EXCL_FILE_EXT_RE.search(raw):
                hit = _match_path_prefixes(raw.rsplit("/", 1)[0], patterns)
                if hit:
                    return hit
    return None

def _excluded_project_from_path(raw_path: str | None, patterns: list[str]) -> str | None:
    """Match a local checkout path basename (stripped of `-wt-*`) against exact excluded GitLab project basenames."""
    if not raw_path:
        return None
    base = os.path.basename(str(raw_path).strip().rstrip("/.,);:"))
    base = re.sub(r"-wt-.*$", "", base)
    return _match_excluded_project_token(base, patterns)


def _remote_repo_basename(remote: str | None) -> str:
    if not remote:
        return ""
    s = str(remote).strip().rstrip("/")
    if s.endswith(".git"):
        s = s[:-4]
    m = re.search(r"[:/]([^/:\s]+)$", s)
    return m.group(1).lower() if m else ""


def rig_only_gitlab_project(
    *,
    card: dict | None = None,
    task_text: str = "",
    repo_remote: str | None = None,
    cwd: str | None = None,
    gitlab_flag: str | None = None,
    allow_file: str | None = None,
    check_remote: bool = True,
) -> str | None:
    """Return the excluded rig-only GitLab project path targeted by the repo/card/task, else None."""
    pats = gitlab_excluded_patterns(gitlab_flag=gitlab_flag, allow_file=allow_file)
    if not pats:
        return None
    resolved_remote = None
    if check_remote:
        resolved_remote = repo_remote if repo_remote is not None else (git_origin_url(cwd) if cwd else None)
        gl = gitlab_rig_path_from_remote(resolved_remote)
        if gl:
            hit = _match_excluded_project_token(gl, pats)
            if hit:
                return hit
    remote_base = _remote_repo_basename(resolved_remote)
    c = card if isinstance(card, dict) else {}
    repo_gl = rig_gitlab_target(c.get("repo")) or _rig_gitlab_path_any(c.get("repo"))
    if repo_gl:  # the repo field is a rig GitLab URL: the whole path decides, never only its last part
        hit = _match_excluded_project_token(repo_gl, pats)
        if hit:
            return hit
    elif c.get("repo"):
        repo_base = re.sub(r"-wt-.*$", "", os.path.basename(str(c["repo"]).strip().rstrip("/.,);:"))).lower()
        if not (remote_base and repo_base == remote_base):
            hit = _excluded_project_from_path(str(c["repo"]), pats)
            if hit:
                return hit
    for src_text in (str(c.get("n") or ""), task_text or ""):
        for m in _TASK_REPO_PATH_RE.finditer(src_text):
            repo_base = re.sub(r"-wt-.*$", "", os.path.basename(str(m.group(1)).strip().rstrip("/.,);:"))).lower()
            if not (remote_base and repo_base == remote_base):
                hit = _excluded_project_from_path(m.group(1), pats)
                if hit:
                    return hit
    chunks = [
        (_clean_excl_text(str(c.get("t") or ""), strip_receipt=False, patterns=pats), True),
        (_clean_excl_text(str(c.get("n") or ""), strip_receipt=True, patterns=pats), False),
        (_clean_excl_text(str(task_text or ""), strip_receipt=True, patterns=pats), False),
    ]
    for chunk, allow_plain_prefix in chunks:
        hit = _find_excluded_target_in_text(chunk, pats, allow_plain_prefix=allow_plain_prefix)
        if hit:
            return hit
    return None


def rig_only_gitlab_need(project: str) -> str:
    """Canonical rigNeed value for a protected or boat-gitlab.allow-excluded GitLab repo."""
    return f"rig-only GitLab repo: {project} (not in boat-gitlab.allow)"


def second_rig_gitlab_project(
    *,
    card: dict | None = None,
    task_text: str = "",
    repo_remote: str | None = None,
    cwd: str | None = None,
    use_host: bool = True,
    only: str = "",
) -> str | None:
    """Return the rig GitLab project the job must change besides its own repo, else None (card autogrind-ciconfig-route).

    The Boat GitLab tunnel serves only the project of the job's checkout, so a second one needs the rig, also when
    boat-gitlab.allow lists it. Only clone URLs (`gitlab-rig:group/project`) count: the card's repo field, or a card/task
    text that names the project as its target or orders an edit or push there. When the card or task asks for the rig
    without a reason (`Host: rig`, host=rig, boat=off), each such URL that is not in a negated text is the reason;
    `use_host=False` skips that rule. `only` limits the search of the texts to one `group/project`. None when the job's checkout is unknown."""
    if repo_remote is None and not cwd:
        return None
    origin = repo_remote if repo_remote is not None else git_origin_url(cwd)
    own = (_rig_gitlab_path_any(origin) or "").lower()
    own_base = own.rsplit("/", 1)[-1] or _remote_repo_basename(origin)
    c = card if isinstance(card, dict) else {}

    def _is_other(slug):  # a path below the job's own project is a file in it; the same name on a GitHub origin is its mirror
        low = slug.lower()
        return not f"{low}/".startswith(f"{own}/") if own else own_base not in low.split("/")

    field = rig_gitlab_target(c.get("repo"))
    if field and _is_other(field):
        return field
    texts = [str(c.get("t") or ""), str(c.get("n") or ""), str(task_text or "")]
    pats = list(dict.fromkeys(
        slug for t in texts for slug in map(_text_gitlab_slug, _RIG_GITLAB_URL_IN_TEXT_RE.finditer(t))
        if _is_other(slug) and only.lower() in ("", slug.lower())
    ))
    if not pats:
        return None
    wants_rig = use_host and (
        str(c.get("boat") or "").strip().lower().startswith("off")
        or bool(_HOST_RIG_RE.match(str(c.get("host") or "")))
        or any(_HOST_RIG_RE.match(m.group(1).strip().strip("*`")) for m in _TASK_HOST_RE.finditer(task_header_lines(task_text)))
    )
    # A `[x]` in the last part stops the match of the bare name: "add a card to dashboard" names no project here.
    globs = [re.sub(r"([^/])([^/]*)$", r"[\1]\2", p) for p in pats]
    for i, t in enumerate(texts):
        plain = _EXCL_FENCE_RE.sub(" ", _EXCL_RECEIPT_RE.sub("", t) if i == 1 else t)
        # A quote that holds the whole `Repo: x` is evidence, never the target.
        plain = _SECOND_QUOTED_RE.sub(lambda q: " " if re.search(r"(?i)\brepo\s*:", q.group()) else q.group(), plain)
        for m in _SECOND_REPO_VALUE_RE.finditer(plain):
            url = _RIG_GITLAB_URL_IN_TEXT_RE.match(plain, m.end())
            if url and _text_gitlab_slug(url) in pats:
                return _text_gitlab_slug(url)
        chunk = _SECOND_SKIP_RE.sub(" ", _clean_excl_text(t, strip_receipt=i > 0, patterns=globs))
        hit = _find_excluded_target_in_text(chunk, globs, allow_plain_prefix=i == 0)
        if not hit:
            ends = r"(?![\w/-]|\.\w)"
            forms = [(r"(?<![\w./-])", "")] if wants_rig else [
                (_SECOND_ORDER, ""), (_SECOND_LEAD, _SECOND_LEAD_AFTER), (_SECOND_GROUP + r"(?<![\w./-])", "")]
            hit = next((p for p in pats for pre, post in forms if re.search(f"{pre}{re.escape(p)}{ends}{post}", chunk)), None)
        if hit:
            return hit
    return None


def second_rig_gitlab_need(project: str) -> str:
    """Canonical rigNeed value for a job that must change a second rig GitLab project."""
    return f"second rig GitLab repo: {project} (the Boat tunnel serves only the job's own repo)"


def rig_gitlab_need(
    *, card: dict | None = None, task_text: str = "", cwd: str | None = None,
    gitlab_flag: str | None = None, allow_file: str | None = None,
) -> str | None:
    """The rigNeed value when a card targets a rig GitLab project that its Boat job cannot push, else None."""
    proj = rig_only_gitlab_project(
        card=card, task_text=task_text, cwd=cwd, gitlab_flag=gitlab_flag, allow_file=allow_file)
    if proj:
        return rig_only_gitlab_need(proj)
    proj = second_rig_gitlab_project(card=card, task_text=task_text, cwd=cwd)
    return second_rig_gitlab_need(proj) if proj else None


def _format_rig_gitlab_excluded_reason(project: str) -> str:
    return f"GitLab repo {project}: not in boat-gitlab.allow (rig-only GitLab repo)"


def rig_gitlab_excluded_local_reason(
    *,
    card: dict | None = None,
    task_text: str = "",
    repo_remote: str | None = None,
    cwd: str | None = None,
    gitlab_flag: str | None = None,
    allow_file: str | None = None,
) -> str | None:
    """Local-only routing reason when repo/card/task targets ci-config or a boat-gitlab.allow-excluded project."""
    proj = rig_only_gitlab_project(
        card=card, task_text=task_text, repo_remote=repo_remote, cwd=cwd,
        gitlab_flag=gitlab_flag, allow_file=allow_file,
    )
    return _format_rig_gitlab_excluded_reason(proj) if proj else None
# Card autogrind-route-legacy-sync-to-rig: scripts/legacy-sync.mjs (and mc-dashboard legacy-app.js sync)
# and ~/Documents/reports/web/chief sync/deploy cards require rig home files and cross-repo access that Boat
# sandboxes lack.
_SYNC_BOILERPLATE_LINE_RE = re.compile(
    r"^\s*(?:[-*]\s+)?(?:\*\*)?(?:Task\s+file|Process|Contract|Out\s+of\s+scope|Non-?goals?)(?:\*\*)?\s*:",
    re.I,
)
_SYNC_URL_RE = re.compile(r"https?://\S+", re.I)
_SYNC_BOAT_SUBJ_PRE_RE = re.compile(
    r"\bboat(?:\.dev)?(?:\s+(?:cloud|sandbox|worker|runner|env|environment|job)){0,2}(?:\s+(?:is|was|are|were))?\s*$"
    r"|\bsandbox(?:\s+(?:is|was|are|were))?\s*$",
    re.I,
)
_SYNC_NEG_SPAN_RE = re.compile(
    r"(?<![\w.-])(?:"
    r"(?:(?P<cap>cannot|can['’]t|could\s+not|couldn['’]t|unable\s+to)|"
    r"do\s+not|don['’]t|does\s+not|doesn['’]t|did\s+not|didn['’]t|will\s+not|won['’]t|"
    r"never|must\s+not|mustn['’]t|should\s+not|shouldn['’]t|skip(?:ping)?|avoid(?:ing)?)\s+"
    r"(?:run(?:ning)?|execute|executing|sync(?:ing)?|resync(?:ing)?|deploy(?:ing)?|redeploy(?:ing)?|"
    r"rebuild(?:ing)?|pull(?:ing)?|push(?:ing)?|copy(?:ing)?|install(?:ing)?|publish(?:ing)?|"
    r"refresh(?:ing)?|update|updating|edit(?:ing)?|hand-?edit(?:ing)?|modify(?:ing)?|write|writing|"
    r"overwrite|overwriting|stage|staging|ship(?:ping)?|verify|verifying|touch(?:ing)?)\b"
    r"(?:(?!\.\s)(?!--\s)[^\n;:,—–])*"
    r"|without\s+(?:running|executing|syncing|resyncing|deploying|redeploying|rebuilding|"
    r"pulling|pushing|copying|installing|publishing|refreshing|updating|editing|touching)\b"
    r"(?:(?!\.\s)(?!--\s)[^\n;:,—–])*"
    r"|no\s+(?:need\s+to\s+)?(?:run(?:ning)?|sync(?:ing)?|deploy(?:ing)?|legacy-sync)\b"
    r"(?:(?!\.\s)(?!--\s)[^\n;:,—–])*"
    r")",
    re.I,
)
_SYNC_FOLLOWUP_RE = re.compile(
    r"\b(?:see|defer(?:red)?\s+to|left\s+for|in\s+a\s+(?:separate\s+)?|a\s+separate\s+|separate\s+)"
    r"(?:rig\s+)?follow-?up(?:\s+(?:card|ticket|issue|task))?\b(?:(?!\.\s)[^\n;])*"
    r"|\bfollow-?up\s+(?:card|ticket|issue|task)\s+(?:will|to|can|should)\b(?:(?!\.\s)[^\n;])*",
    re.I,
)
_LEGACY_SYNC_SCRIPT_RE = re.compile(
    r"(?:(?<=/)|(?<![\w.-]))`?(?:scripts/)?legacy-sync\.mjs`?(?!(?:[\w-]|\.\w))",
    re.I,
)
_LEGACY_APP_JS_RE = re.compile(
    r"(?:(?<=/)|(?<![\w.-]))`?(?:public/)?legacy-app\.js`?(?!(?:[\w-]|\.\w))",
    re.I,
)
_LEGACY_APP_STRONG_SYNC_RE = re.compile(
    r"(?<![\w.-])(?:sync(?:s|ing|ed)?|resync(?:s|ing|ed)?|pull(?:s|ing|ed)?|refresh(?:es|ing|ed)?)(?![\w.-])",
    re.I,
)
_LEGACY_APP_DIRECT_PRE_RE = re.compile(
    r"(?<![\w.-])(?:update(?:s|d)?|updating|copy(?:ing)?|copied|rebuild(?:s|ing)?|rebuilt|"
    r"deploy(?:s|ing|ed)?|redeploy(?:s|ing|ed)?)(?:\s+(?:the|latest|v4|firstmate-dashboard|mc-dashboard|dashboard|to|into))*\s+$",
    re.I,
)
_WEB_DIR_RE = re.compile(r"documents/reports/web/(?:firstmate|chief)", re.I)
_CHIEF_WEB_PATH_RE = re.compile(
    r"(?<![\w/~.-])`?(?:~|\$HOME|\$\{HOME\}|/home/[\w.-]+)/Documents/reports/web/(?:firstmate|chief)(?:(?P<subpath>/[^\s`'\"<>()\[\],;]*)|(?!(?:[\w-]|\.\w)))`?",
    re.I,
)
_CHIEF_META_SUBPATH_RE = re.compile(
    r"^/(?:(?:tasks|receipts|archive|logs?|handoffs)(?:/|$)|"
    r"[^/\s]+/[^/\s]+\.md(?!(?:[\w-]|\.\w))|"
    r"[^/\s]+-task\.md(?!(?:[\w-]|\.\w))|"
    r"[^/\s]+\.log(?!(?:[\w-]|\.\w))|"
    r"(?:flow\.md|task-template\.md|items\.json|running\.json|reports\.json|changes\.json|"
    r"limits\.json|providers\.json|held-release-context[^\s]*)(?!(?:[\w-]|\.\w)))",
    re.I,
)
_CHIEF_SYNC_DEPLOY_VERB_RE = re.compile(
    r"(?<![\w.-])(?:sync(?:s|ing|ed)?|resync(?:s|ing|ed)?|deploy(?:s|ing|ed)?|redeploy(?:s|ing|ed)?|"
    r"copy(?:ing)?|copied|cp|rsync(?:ing|ed)?|pull(?:s|ing|ed)?|push(?:es|ing|ed)?|"
    r"install(?:s|ing|ed)?|publish(?:es|ing|ed)?|refresh(?:es|ing|ed)?|mirror(?:s|ing|ed)?|"
    r"update(?:s|d)?|updating|rebuild(?:s|ing)?|rebuilt|overwrite(?:s|d)?|overwriting|"
    r"stage(?:s|d)?|staging|ship(?:s|ping|ped)?)(?![\w.-])",
    re.I,
)
_CHIEF_READ_REF_PRE_RE = re.compile(
    r"(?:\b(?:live\s+copy\s+(?:at|in)|served\s+(?:at|from|by)|compare(?:d|s)?\s+(?:against|with|to)|against|"
    r"around|wrapper\s+around|see|read(?:ing)?|check(?:ing)?|inspect(?:ing)?|"
    r"cite|citing|reference|referencing|e\.g\.|for\s+example|i\.e\.)\s*)$",
    re.I,
)
_SYNC_META_PRE_RE = re.compile(
    r"(?<![\w.-])(?:"
    r"(?<!\bthe )(?<!\ba )(?<!\ban )(?<!\bthis )(?<!\bthat )(?:routes?|routing|reroutes?|rerouting|detects?|detecting|"
    r"match(?:es|ing)?|classif(?:y|ies|ying)|guards?|guarding|filters?|filtering|recognizes?|recognizing|flags?|flagging|"
    r"stamps?|stamping)(?![\w.-])"
    r"|(?:false[- ]positives?\s+(?:on|for|with)|(?:routing|detection|handling|matching|coverage|support|tests?)\s+(?:of|for))(?![\w.-]))",
    re.I,
)
_SYNC_EXEC_VERB_RE = re.compile(
    r"(?:,\s*|(?<![\w.-])(?:and|then)\s+)"
    r"(?:run|execute|invoke|call|sync|resync|deploy|redeploy|copy|cp|rsync|"
    r"pull|push|install|publish|refresh|update|rebuild)(?![\w./-])"
    r"(?!\s+(?:cards?|jobs?|tasks?|routing|detection|handling|rules?|policy|guards?|helpers?|tests?)\b)",
    re.I,
)
_SYNC_META_AFTER_DIRECT_RE = re.compile(
    r"^\s*(?:(?:sync|deploy|redeploy)(?:/(?:sync|deploy|redeploy))?\s+)?"
    r"(?:cards?|jobs?|tasks?|routing|detection|handling|matching|parsing|filtering|"
    r"rules?|policy|policies|logic|guards?|helpers?|false[- ]positives?|rigNeed)(?![\w.-])",
    re.I,
)
_SYNC_META_AFTER_COMPOUND_RE = re.compile(
    r"^\s+(?:and|or)\s+(?P<bridge>(?:(?!\.\s)[^,;\n]){0,100}?)"
    r"(?<![\w.-])(?:cards?|jobs?|tasks?|routing|detection|handling|guards?|rules?|policy|policies|false[- ]positives?|rigNeed)(?![\w.-])",
    re.I,
)
_SYNC_COMPOUND_CLAUSE_BREAK_RE = re.compile(
    r"(?<![\w.-])(?:so|that|when|where|which|while|if|because|until|then|to|from|into|"
    r"run|execute|verify|confirm|inspect|open|visit|validate|assert|sync|resync|deploy|redeploy|"
    r"rebuild|push|commit|check|test|restart|update|pull|publish|install|copy|refresh|"
    r"show|shows|render|renders|display|displays|load|loads|fix|fixes)(?![\w.-])",
    re.I,
)
_SYNC_META_TO_RIG_RE = re.compile(
    r"^\s*(?:(?:sync|deploy|redeploy)(?:/(?:sync|deploy|redeploy))?\s+)?"
    r"(?:(?:cards?|jobs?|tasks?)\s+)?to\s+(?:the\s+)?rig\s+with\s+rigNeed(?![\w.-])",
    re.I,
)
_SYNC_CLAUSE_SPLIT_RE = re.compile(r"[;]|(?<!\be\.g)(?<!\bi\.e)\.\s+", re.I)


def strip_rejected_chief_sync_tokens(text: str) -> str:
    """Strip rejected legacy-sync.mjs tokens and meta-context ~/Documents/reports/web/chief tokens from `text`
    when rig_chief_sync_kind already returned None, while preserving legitimate explicit rig-file edits."""
    raw = str(text or "")
    if not raw.strip():
        return raw
    s = _LEGACY_SYNC_SCRIPT_RE.sub(" ", raw)
    if not _WEB_DIR_RE.search(s):
        return s
    out_lines = []
    for ln in s.splitlines():
        if not _WEB_DIR_RE.search(ln):
            out_lines.append(ln)
            continue
        parts = _SYNC_CLAUSE_SPLIT_RE.split(ln)
        seps = _SYNC_CLAUSE_SPLIT_RE.findall(ln)
        rebuilt = []
        for idx, cl in enumerate(parts):
            if _WEB_DIR_RE.search(cl):
                is_meta = _clause_meta_checker(cl)
                cl = _CHIEF_WEB_PATH_RE.sub(
                    lambda m, _im=is_meta: " " if _im(m.start(), m.end()) else m.group(0),
                    cl,
                )
            rebuilt.append(cl)
            if idx < len(seps):
                rebuilt.append(seps[idx])
        out_lines.append("".join(rebuilt))
    return "\n".join(out_lines)


def _clean_chief_sync_text(text: str, *, strip_receipt: bool = False) -> str:
    """Clean card/task text before matching legacy-sync or ~/Documents/reports/web/chief sync/deploy targets."""
    s = str(text or "")
    if not s.strip():
        return ""
    s = _EXCL_FENCE_RE.sub(" ", s)
    if strip_receipt:
        s = _EXCL_RECEIPT_RE.sub("", s)
    kept = [ln for ln in s.splitlines() if not _SYNC_BOILERPLATE_LINE_RE.match(ln)]
    s = "\n".join(kept)
    s = _SYNC_URL_RE.sub(" ", s)
    s = _EXCL_QUOTED_RE.sub(" ", s)
    s = _EXCL_FOLLOWUP_RE.sub(" ", s)
    s = _SYNC_FOLLOWUP_RE.sub(" ", s)

    def _drop_neg(m: re.Match) -> str:
        if m.group("cap") and _SYNC_BOAT_SUBJ_PRE_RE.search(s[max(0, m.start() - 60):m.start()]):
            return m.group(0)
        return " "

    s = _SYNC_NEG_SPAN_RE.sub(_drop_neg, s)
    return s

def _clause_meta_checker(clause: str):
    """Build an O(N)-total meta-context predicate for matches scanned left-to-right in `clause`."""
    meta_ends = [m.end() for m in _SYNC_META_PRE_RE.finditer(clause)]
    exec_spans = [(m.start(), m.end()) for m in _SYNC_EXEC_VERB_RE.finditer(clause)]
    mi = 0
    ei = 0
    last_meta_end = -1
    last_exec_start = -1

    def is_meta(start: int, end: int) -> bool:
        nonlocal mi, ei, last_meta_end, last_exec_start
        while mi < len(meta_ends) and meta_ends[mi] <= start:
            last_meta_end = meta_ends[mi]
            mi += 1
        while ei < len(exec_spans) and exec_spans[ei][1] <= start:
            last_exec_start = exec_spans[ei][0]
            ei += 1
        if last_meta_end >= 0 and last_exec_start < last_meta_end:
            return True
        post = clause[end : end + 160].lstrip("`'\"")
        if _SYNC_META_AFTER_DIRECT_RE.match(post) or _SYNC_META_TO_RIG_RE.match(post):
            return True
        mc = _SYNC_META_AFTER_COMPOUND_RE.match(post)
        if mc and not _SYNC_COMPOUND_CLAUSE_BREAK_RE.search(mc.group("bridge") or ""):
            return True
        return False

    return is_meta


def _find_chief_sync_in_text(chunk: str) -> str | None:
    """Return 'legacy-sync' or 'chief-web-sync' when cleaned text targets those rig operations, else None."""
    if not chunk.strip():
        return None
    clauses = [cl for ln in chunk.splitlines() for cl in _SYNC_CLAUSE_SPLIT_RE.split(ln) if cl.strip()]
    # 1. Explicit scripts/legacy-sync.mjs (or bare legacy-sync.mjs).
    for clause in clauses:
        if "legacy-sync.mjs" not in clause.lower():
            continue
        is_meta = _clause_meta_checker(clause)
        for m in _LEGACY_SYNC_SCRIPT_RE.finditer(clause):
            if is_meta(m.start(), m.end()):
                continue
            before_win = clause[max(0, m.start() - 120):m.start()]
            if _CHIEF_READ_REF_PRE_RE.search(before_win):
                continue
            return "legacy-sync"
    # 2. ~/Documents/reports/web/chief sync/deploy targets (excluding tracker/template metadata paths).
    for clause in clauses:
        if not _WEB_DIR_RE.search(clause):
            continue
        is_meta = _clause_meta_checker(clause)
        for m in _CHIEF_WEB_PATH_RE.finditer(clause):
            subpath = (m.group("subpath") or "").rstrip(".:")
            if subpath and _CHIEF_META_SUBPATH_RE.match(subpath):
                continue
            if is_meta(m.start(), m.end()):
                continue
            before_win = clause[max(0, m.start() - 120):m.start()]
            if _CHIEF_READ_REF_PRE_RE.search(before_win):
                continue
            after_win = clause[m.end():m.end() + 80]
            if _CHIEF_SYNC_DEPLOY_VERB_RE.search(before_win) or _CHIEF_SYNC_DEPLOY_VERB_RE.search(after_win):
                return "chief-web-sync"
    # 3. mc-dashboard legacy-app.js sync (e.g. "Sync mc-dashboard v4 legacy-app.js").
    for clause in clauses:
        if "legacy-app.js" not in clause.lower():
            continue
        is_meta = _clause_meta_checker(clause)
        for m in _LEGACY_APP_JS_RE.finditer(clause):
            if is_meta(m.start(), m.end()):
                continue
            before_win = clause[max(0, m.start() - 100):m.start()]
            after_win = clause[m.end():m.end() + 40]
            if _CHIEF_READ_REF_PRE_RE.search(before_win):
                continue
            if (
                _LEGACY_APP_STRONG_SYNC_RE.search(before_win)
                or _LEGACY_APP_STRONG_SYNC_RE.search(after_win)
                or _LEGACY_APP_DIRECT_PRE_RE.search(before_win)
            ):
                return "legacy-sync"
    return None


def rig_chief_sync_kind(
    *,
    card: dict | None = None,
    task_text: str = "",
) -> str | None:
    """Return 'legacy-sync' or 'chief-web-sync' when card/task requires rig legacy-sync or chief web sync/deploy."""
    c = card if isinstance(card, dict) else {}
    chunks = (
        _clean_chief_sync_text(str(c.get("t") or ""), strip_receipt=False),
        _clean_chief_sync_text(str(c.get("n") or ""), strip_receipt=True),
        _clean_chief_sync_text(str(task_text or ""), strip_receipt=True),
    )
    for chunk in chunks:
        hit = _find_chief_sync_in_text(chunk)
        if hit:
            return hit
    return None

def rig_chief_sync_need(kind: str) -> str:
    """Canonical rigNeed value for scripts/legacy-sync.mjs or ~/Documents/reports/web/chief sync/deploy cards."""
    if kind == "chief-web-sync":
        return "rig files: ~/Documents/reports/web/chief sync/deploy"
    return "rig files: scripts/legacy-sync.mjs (~/Documents/reports/web/chief)"


def _format_rig_chief_sync_reason(kind: str) -> str:
    if kind == "chief-web-sync":
        return "~/Documents/reports/web/chief sync/deploy requires rig files"
    return "scripts/legacy-sync.mjs requires rig files (~/Documents/reports/web/chief)"


def rig_chief_sync_local_reason(
    *,
    card: dict | None = None,
    task_text: str = "",
) -> str | None:
    """Local-only routing reason when card/task runs scripts/legacy-sync.mjs or syncs/deploys ~/Documents/reports/web/chief."""
    kind = rig_chief_sync_kind(card=card, task_text=task_text)
    return _format_rig_chief_sync_reason(kind) if kind else None

# Card fm-boat-kb-rig-only (owner standing rule 2026-12-07, msg 1450000001451229184):
# "No, any knowledge-based stuff do on the rig."
# Route all knowledge-base jobs to omarchy-rig (never Boat): KB stack/area, repo/cwd/remote under
# knowledge-bases or named kb-*, KB card id/label/tags, or card/task text declaring KB work.
KB_LOCAL_REASON_PREFIX = "knowledge-base work runs on rig"
_KB_STACK_VALUES = frozenset({
    "kb",
    "knowledge-base",
    "knowledge-bases",
    "knowledgebase",
    "knowledgebases",
})
_KB_DIR_ROOT_SEG_RE = re.compile(r"^knowledge[-_]?bases?(?:-wt-[a-z0-9._-]+)?$", re.I)
_KB_NAMED_REPO_SEG_RE = re.compile(r"^kb[-_][a-z0-9._-]+$", re.I)
_KB_EXACT_REPO_SEG_RE = re.compile(
    r"^(?:knowledge[-_]?bases?(?:-wt-[a-z0-9._-]+)?|kb(?:[-_][a-z0-9._-]+)?)$",
    re.I,
)
_KB_ID_RE = re.compile(
    r"^(?:kb(?:chat)?[-_]|knowledge[-_]bases?(?:[-_]|$)|orphan-pr-(?:knowledge[-_]bases?|kb[-_][a-z0-9_-]+)-\d+$)",
    re.I,
)
_KB_TAG_RE = re.compile(r"^(?:kb(?:[-_][a-z0-9_-]+)?|kbchat|knowledge[-_]?bases?)$", re.I)
_KB_RECEIPT_LINE_RE = re.compile(
    r"^\s*(?:[-*]\s+)?(?:🧾\s*Receipt\b|Receipt\s+(?:done|blocked|failed)\b|Receipt\s*[:(])",
    re.I,
)
_KB_INLINE_RECEIPT_RE = re.compile(
    r"(?:🧾\s*Receipt\b|\|\s*Receipt(?:\s+(?:done|blocked|failed))?\b|\.\s+Receipt(?:\s+(?:done|blocked|failed))?\s*[:(]).*$",
    re.I,
)
_KB_REMOTE_WEB_SUBPATH_RE = re.compile(
    r"^([^/]+(?:/[^/]+)+?)/(?:tree|blob|pull|pulls|issues|commits?|releases|compare|raw|edit|wiki|actions|settings|-)(?:/.*)?$",
    re.I,
)
_KB_TEXT_RE = re.compile(
    r"\b(?:"
    r"knowledge[-_ ]?base(?:s|d)?"
    r"|(?<![a-z0-9-])kb[-_](?:build(?:er|ing)?|chat|ingest(?:ion|ing)?|scrap(?:e|er|ing)|sync(?:ing)?|index(?:ing)?|updat(?:e|ing)|delta|refresh|extract(?:ion|ing)?|search|pipeline|allowlist|audit|clean(?:up)?|media)"
    r"|kbchat"
    r"|(?<![a-z0-9-])kb\s+(?:build(?:er|ing)?|chat|ingest(?:ion|ing)?|scrap(?:e|er|ing)|sync(?:ing)?|index(?:ing)?|updat(?:e|ing)|delta|refresh|extract(?:ion|ing)?|search|pipeline|allowlist|works?|jobs?|stack)"
    r"|(?:build(?:ing)?|ingest(?:ing)?|scrap(?:e|ing)|sync(?:ing)?|updat(?:e|ing)|rebuild(?:ing)?|refresh(?:ing)?|index(?:ing)?|extract(?:ing)?|transcrib(?:e|ing))\s+"
    r"(?:(?:a|an|the|all|new|existing|youtube|instagram|ig|yt|tiktok|podcast|x|twitter|trading|macro|options|real[- ]estate)\s+){0,3}kbs?"
    r"|(?<![a-z0-9-])kb\s+@[a-z0-9_.-]+"
    r"|stack[=:\s]+kb"
    r")\b",
    re.I,
)


def _is_kb_stack(val: str | None) -> bool:
    s = str(val or "").strip().strip("*`'\"")
    if not s:
        return False
    norm = re.sub(r"[\s_-]+", "-", s.lower())
    return norm in _KB_STACK_VALUES or norm.startswith(("kb-", "kb/"))


def _kb_repo_segment(raw: str | None) -> str | None:
    s = str(raw or "").strip().strip("*`'\"")
    if not s or NO_DEPLOY_RE.match(s) or s == "-":
        return None
    tok = s.split()[0].strip("*`'\"()[]<>,;.")
    tok = re.sub(r"[?#].*$", "", tok)
    if not tok or NO_DEPLOY_RE.match(tok) or tok == "-":
        return None
    is_remote = False
    path_part = tok
    m_scheme = re.match(r"^([a-z][a-z0-9+.-]*)://(.*)$", tok, re.I)
    if m_scheme:
        if m_scheme.group(1).lower() == "file":
            path_part = m_scheme.group(2)
        else:
            is_remote = True
            rest = m_scheme.group(2)
            path_part = rest.split("/", 1)[1] if "/" in rest else ""
    elif re.match(r"^(?:[^/\s@]+@)?[^/\s:]+:", tok) and not re.match(r"^[A-Za-z]:[\\/]", tok):
        is_remote = True
        path_part = tok.split(":", 1)[1]
    cleaned = path_part.replace("\\", "/").rstrip("/")
    if is_remote:
        cleaned = _KB_REMOTE_WEB_SUBPATH_RE.sub(r"\1", cleaned.lstrip("/")).rstrip("/")
    if cleaned.lower().endswith(".git"):
        cleaned = cleaned[:-4]
    segs = [seg.strip() for seg in cleaned.split("/") if seg.strip() and seg.strip() not in (".", "..", "~")]
    if not segs:
        return None
    if is_remote:
        for seg in segs[:-1]:
            if _KB_DIR_ROOT_SEG_RE.match(seg):
                return seg
        if _KB_EXACT_REPO_SEG_RE.match(segs[-1]):
            return segs[-1]
        return None
    if len(segs) == 2 and not tok.startswith(("/", "~", ".", "$")):
        if _KB_DIR_ROOT_SEG_RE.match(segs[0]):
            return segs[0]
        if _KB_EXACT_REPO_SEG_RE.match(segs[1]):
            return segs[1]
        return None
    if len(segs) == 1 and _KB_EXACT_REPO_SEG_RE.match(segs[0]):
        return segs[0]
    for seg in segs:
        if _KB_DIR_ROOT_SEG_RE.match(seg) or _KB_NAMED_REPO_SEG_RE.match(seg):
            return seg
    return None


def _kb_text_hit(text: str | None) -> bool:
    s = _EXCL_FENCE_RE.sub("\n", str(text or ""))
    for line in s.splitlines():
        if _NEGATED_LINE_RE.match(line) or _KB_RECEIPT_LINE_RE.match(line):
            continue
        cleaned = _KB_SIZE_UNIT_RE.sub(" ", _KB_INLINE_RECEIPT_RE.sub("", line))
        if _KB_TEXT_RE.search(cleaned):
            return True
    return False

def rig_kb_local_reason(
    *,
    card: dict | None = None,
    card_id: str | None = None,
    risk: str | None = None,
    stack: str | None = None,
    task_text: str = "",
    label: str = "",
    repo_remote: str | None = None,
    cwd: str | None = None,
    allow_cwd_remotes: bool | None = None,
) -> str | None:
    """Return a rig-only reason when the job is knowledge-base work (owner standing rule 2026-12-07), else None."""
    c = card if isinstance(card, dict) else {}
    if _is_kb_stack(stack):
        return f"{KB_LOCAL_REASON_PREFIX} (stack={str(stack).strip()})"
    c_stack = str(c.get("stack") or "").strip()
    if _is_kb_stack(c_stack):
        return f"{KB_LOCAL_REASON_PREFIX} (card stack={c_stack})"
    c_area = str(c.get("area") or "").strip()
    if _is_kb_stack(c_area):
        return f"{KB_LOCAL_REASON_PREFIX} (card area={c_area})"
    rk = str(risk or c.get("risk") or "").strip().lower()
    if rk == "kb-build":
        return f"{KB_LOCAL_REASON_PREFIX} (risk=kb-build)"
    seg = _kb_repo_segment(cwd)
    if seg:
        return f"{KB_LOCAL_REASON_PREFIX} (cwd repo {seg})"
    seg = _kb_repo_segment(c.get("repo"))
    if seg:
        return f"{KB_LOCAL_REASON_PREFIX} (card repo {seg})"
    seg = _kb_repo_segment(repo_remote)
    if seg:
        return f"{KB_LOCAL_REASON_PREFIX} (remote repo {seg})"
    if repo_remote is None and cwd and allow_cwd_remotes is not False and os.path.isdir(cwd):
        seg = _kb_repo_segment(git_origin_url(cwd))
        if seg:
            return f"{KB_LOCAL_REASON_PREFIX} (origin repo {seg})"
    cid = str(card_id or c.get("id") or "").strip()
    if cid and _KB_ID_RE.match(cid):
        return f"{KB_LOCAL_REASON_PREFIX} (card id {cid})"
    lbl = str(label or "").strip()
    if lbl and (_KB_ID_RE.match(lbl) or _kb_text_hit(lbl)):
        return f"{KB_LOCAL_REASON_PREFIX} (label declares KB work)"
    if any(_KB_TAG_RE.match(t) for t in _iter_card_tags(c)):
        return f"{KB_LOCAL_REASON_PREFIX} (card tag declares KB work)"
    if _kb_text_hit(c.get("t")):
        return f"{KB_LOCAL_REASON_PREFIX} (card title declares KB work)"
    note = _EXCL_RECEIPT_RE.sub("", str(c.get("n") or ""))
    if _kb_text_hit(note):
        return f"{KB_LOCAL_REASON_PREFIX} (card note declares KB work)"
    header = task_header_lines(task_text)
    if header:
        for m in _TASK_RISK_RE.finditer(header):
            if m.group(1).strip().lower() == "kb-build":
                return f"{KB_LOCAL_REASON_PREFIX} (task Risk: kb-build)"
        for m in _TASK_STACK_RE.finditer(header):
            st = m.group(1).strip().strip("*`")
            if _is_kb_stack(st):
                return f"{KB_LOCAL_REASON_PREFIX} (task Stack: {st})"
        for m in _TASK_REPO_RE.finditer(header):
            seg = _kb_repo_segment(m.group(1))
            if seg:
                return f"{KB_LOCAL_REASON_PREFIX} (task Repo {seg})"
        for m in _TASK_TAGS_RE.finditer(header):
            for tok in re.split(r"[,\s#`\[\]'\"*]+", m.group(1).strip()):
                if tok and _KB_TAG_RE.match(tok):
                    return f"{KB_LOCAL_REASON_PREFIX} (task Tags declares KB work)"
        for m in _TASK_H1_RE.finditer(header):
            if _kb_text_hit(m.group(1)):
                return f"{KB_LOCAL_REASON_PREFIX} (task heading declares KB work)"
    if _kb_text_hit(task_text):
        return f"{KB_LOCAL_REASON_PREFIX} (task text declares KB work)"
    return None


def rig_kb_need(reason: str | None = None) -> str:
    """Canonical rigNeed value for knowledge-base cards."""
    r = str(reason or "").strip()
    return r if r and named_rig_need(r) else f"{KB_LOCAL_REASON_PREFIX}"


def local_only_reasons(
    *,
    card: dict | None = None,
    card_id: str | None = None,
    risk: str | None = None,
    stack: str | None = None,
    task_text: str = "",
    label: str = "",
    receipt: dict | None = None,
    warnings: list | None = None,
    repo_remote: str | None = None,
    cwd: str | None = None,
    allow_cwd_remotes: bool | None = None,
    gitlab_gated_repos: Iterable[str] | str | None = None,
    gitlab_gated_file: str | None = None,
    prstate_path: str | None = None,
    gitlab_flag: str | None = None,
    allow_file: str | None = None,
) -> Iterator[tuple[str, str]]:
    """Every (kind, short reason) why this job must stay local on the rig (never Boat), the first one first. The kind is for
    mc_mac: the Mac has ssh access to the rig, so most kinds do not hold there (card mac-takes-file-jobs)."""
    c = card if isinstance(card, dict) else {}
    # Card boat-override-guard: card boat=off / host=rig hold only with a named rig need (card field rigNeed, or text
    # in the boat/host value such as "rig (GPU)"); a bare override is ignored with a warning.
    card_need = named_rig_need(c.get("rigNeed"))
    if card_need and card_boat_only(c) and is_boat_fallback_need(c.get("rigNeed")):
        # Card boat-only-guard-and-watchdog: an automatic "Boat fallback: ..." need (written before boatOnly was set)
        # never holds a boat-only card on the rig; a real rig need (GPU, RemoteVPS ssh ...) still does (exit 10).
        card_need = None
    excl_gl_proj = None
    excl_gl_checked = False

    def _excl_gl():
        nonlocal excl_gl_proj, excl_gl_checked
        if not excl_gl_checked:
            excl_gl_proj = rig_only_gitlab_project(
                card=c, task_text=task_text, repo_remote=repo_remote, cwd=cwd,
                gitlab_flag=gitlab_flag, allow_file=allow_file,
            )
            excl_gl_checked = True
        return excl_gl_proj

    def _second_gl():
        return second_rig_gitlab_project(card=c, task_text=task_text, repo_remote=repo_remote, cwd=cwd)
    mc_sync_kind = None
    mc_sync_checked = False

    def _mc_sync():
        nonlocal mc_sync_kind, mc_sync_checked
        if not mc_sync_checked:
            mc_sync_kind = rig_chief_sync_kind(card=c, task_text=task_text)
            mc_sync_checked = True
        return mc_sync_kind
    kb_why = None
    kb_checked = False

    def _kb_reason():
        nonlocal kb_why, kb_checked
        if not kb_checked:
            kb_why = rig_kb_local_reason(
                card=c, card_id=card_id, risk=risk, stack=stack, task_text=task_text, label=label,
                repo_remote=repo_remote, cwd=cwd, allow_cwd_remotes=allow_cwd_remotes,
            )
            kb_checked = True
        return kb_why

    task_host_need = _task_host_rig_need(task_text)
    if task_host_need == "Boat fallback" and card_boat_only(c):
        task_host_need = None

    boat_val = str(c.get("boat") or "").strip().lower()
    if boat_val.startswith("off"):
        need = (
            card_need
            or named_rig_need(boat_val[3:])
            or task_host_need
            or ("rig-only GitLab repo" if _excl_gl() else None)
            or ("second rig GitLab repo" if _second_gl() else None)
            or ("rig files" if _mc_sync() else None)
            or ("knowledge-base" if _kb_reason() else None)
        )
        if need:
            yield "need", f"card boat=off (rig need: {need})"
        if warnings is not None:
            warnings.append("card boat=off names no rig need")
    # Card parked-card-trace-autostart (2026-11-26): a follow-up card filed for another host (mc add --host rig, or
    # derived from "run this card on the rig") stays local, like a task `Host: rig` header.
    host = str(c.get("host") or "").strip().lower()
    if host and host not in ("boat", "any"):
        hname = host.split()[0].split("(")[0]
        if hname not in ("rig", "omarchy-rig", "local"):
            yield "host", f"card host={hname}"  # another machine (mac, ...): never Boat
        need = (
            card_need
            or named_rig_need(host[len(hname):])
            or task_host_need
            or ("rig-only GitLab repo" if _excl_gl() else None)
            or ("second rig GitLab repo" if _second_gl() else None)
            or ("rig files" if _mc_sync() else None)
            or ("knowledge-base" if _kb_reason() else None)
        )
        if need:
            yield "need", f"card host={hname} (rig need: {need})"
        if warnings is not None:
            warnings.append(f"card host={hname} names no rig need")
    # Card sandbox-relay-hold-release: a rigNeed alone (no host, no boat=off) does not hold, and an explicit Boat env passes the
    # task header by. Boat has no way to this Chrome, so both count here.
    if hidden_desktop_need({"rigNeed": c.get("rigNeed")}, task_text):
        yield "need", "signed-in Chrome or desktop (rig need: desktop)"
    # Card boat-skip-bootgate-upstream: bootGate cards wait for an omarchy-rig reboot and verify rig state locally.
    bg = c.get("bootGate")
    if bg is not False and str(bg or "").strip():
        yield "boot", "card bootGate"
    orphan_gl = orphan_gitlab_mr_local_reason(
        card=c, card_id=card_id, task_text=task_text, repo_remote=repo_remote, cwd=cwd
    )
    if orphan_gl:
        yield "gitlab", orphan_gl
    orphan_gl_gated = orphan_gitlab_gated_github_pr_local_reason(
        card=c,
        card_id=card_id,
        task_text=task_text,
        repo_remote=repo_remote,
        cwd=cwd,
        allow_cwd_remotes=allow_cwd_remotes,
        gitlab_gated_repos=gitlab_gated_repos,
        gitlab_gated_file=gitlab_gated_file,
        prstate_path=prstate_path,
    )
    if orphan_gl_gated:
        yield "gitlab", orphan_gl_gated
    excl_gl = _excl_gl()
    if excl_gl:
        yield "gitlab", _format_rig_gitlab_excluded_reason(excl_gl)
    second_gl = _second_gl()
    if second_gl:
        yield "gitlab", f"GitLab repo {second_gl}: the Boat tunnel serves only the job's own repo (rig need: second rig GitLab repo)"
    mc_sync = _mc_sync()
    if mc_sync:
        yield "files", _format_rig_chief_sync_reason(mc_sync)
    kb_local = _kb_reason()
    if kb_local:
        yield "kb", kb_local
    # Card boat-only-guard-and-watchdog: the sandbox-limit receipt only picks the rig, which a boat-only card never
    # uses; keeping it would hold the card forever with no new receipt (EGM design review). It retries on Boat instead
    # (mc-autogrind's maxTries bounds the retries).
    fb = None if card_boat_only(c) else boat_fallback_local_reason(card=c, receipt=receipt)
    if fb:
        yield "boat-limit", fb
    rk = str(risk or c.get("risk") or "").strip().lower()
    if rk in LOCAL_ONLY_RISKS:
        yield "risk", f"risk={rk}"
    header = task_header_lines(task_text)
    if header:
        for m in _TASK_RISK_RE.finditer(header):
            trk = m.group(1).strip().lower()
            if trk in LOCAL_ONLY_RISKS:
                yield "risk", f"task Risk: {trk}"
    if REMOTEVPS_RE.search(str(c.get("window") or "")):
        yield "remotevps", "card window mentions RemoteVPS"
    if REMOTEVPS_RE.search(str(card_id or c.get("id") or "")):
        yield "remotevps", "card id mentions RemoteVPS"
    if REMOTEVPS_RE.search(str(c.get("t") or "")):
        yield "remotevps", "card title mentions RemoteVPS"
    if REMOTEVPS_RE.search(str(c.get("area") or "")) or REMOTEVPS_RE.search(str(c.get("stack") or "")):
        yield "remotevps", "card area/stack mentions RemoteVPS"
    if any(REMOTEVPS_RE.search(t) for t in _iter_card_tags(c)):
        yield "remotevps", "card tag mentions RemoteVPS"
    if REMOTEVPS_RE.search(str(label or "")):
        yield "remotevps", "label mentions RemoteVPS"
    if header:
        for m in _TASK_DEPLOY_RE.finditer(header):
            val = m.group(1).strip().strip("*`")
            if val and not NO_DEPLOY_RE.match(val) and (REMOTEVPS_RE.search(val) or _DEPLOY_QVPS_SVC_RE.search(val)):
                yield "remotevps", "task Deploy targets RemoteVPS"
        for m in _TASK_HOST_RE.finditer(header):
            if REMOTEVPS_RE.search(m.group(1)):
                yield "remotevps", "task Host targets RemoteVPS"
        for m in _TASK_TAGS_RE.finditer(header):
            if REMOTEVPS_RE.search(m.group(1)):
                yield "remotevps", "task Tags mentions RemoteVPS"
        for m in _TASK_H1_RE.finditer(header):
            if REMOTEVPS_RE.search(m.group(1)):
                yield "remotevps", "task heading mentions RemoteVPS"
    for line in (task_text or "").splitlines():
        if _NEGATED_LINE_RE.match(line):
            continue
        if SSH_REMOTEVPS_RE.search(line):
            yield "remotevps", "task runs ssh to RemoteVPS"


def local_only_reason(**kw) -> str | None:
    """Return a short reason why this job must stay local on the rig (never Boat), or None if Boat-eligible.
    Arguments: local_only_reasons."""
    return next((why for _, why in local_only_reasons(**kw)), None)


def load_env_map(path: str | None = None) -> dict[str, str]:
    """Load default + optional user-configured repo -> Boat env map."""
    merged = dict(DEFAULT_ENV_MAP)
    cfg = path or BOAT_ENV_MAP_PATH
    if cfg and os.path.isfile(cfg):
        try:
            with open(cfg, encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                for k, v in raw.items():
                    if isinstance(k, str) and isinstance(v, str) and k.strip() and v.strip():
                        merged[k.strip()] = v.strip()
        except Exception:
            pass
    return merged


def gh_hosts_path(env_name: str, cloud_dir: str | None = None) -> str:
    """Path to the 0600 per-environment GitHub CLI hosts.yml on the rig."""
    return os.path.join(cloud_dir or BOAT_CLOUD_DIR, f"gh-hosts-{env_name}.yml")


def resolve_gh_hosts_path(
    env_name: str,
    cloud_dir: str | None = None,
    repo_slug: str | None = None,
    *,
    gitlab: bool = False,
) -> str:
    """Resolve the 0600 GitHub CLI hosts.yml to inject for `env_name`.

    Rig-GitLab tunnel jobs (`gitlab=True`) never receive GitHub credentials.
    Named envs always use `gh-hosts-<env>.yml`. For the generic env (`base`),
    `gh-hosts-base.yml` wins when present; otherwise, because `--from omp-base-v1`
    boots with `holdsCreatorLogins: false`, allowed personal repos
    (`GENERIC_ENV_ALLOW_OWNERS`, never `ExampleOrgAI/*` or unknown orgs) fall back
    to `gh-hosts-omp-public.yml` when present.
    """
    if gitlab:
        return ""
    primary = gh_hosts_path(env_name, cloud_dir)
    if os.path.isfile(primary) or env_name != DEFAULT_GENERIC_ENV:
        return primary
    slug = (repo_slug or "").strip()
    if (
        slug
        and "/" in slug
        and github_slug_refusal_reason(slug, env_name=env_name) is None
        and slug.split("/", 1)[0].lower() in GENERIC_ENV_ALLOW_OWNERS
    ):
        fallback = gh_hosts_path(GENERIC_FALLBACK_GH_ENV, cloud_dir)
        if os.path.isfile(fallback):
            return fallback
    return primary


def repo_spec_for_env(env_name: str) -> tuple[str, str] | None:
    """Return (owner/repo, base_branch) for a known Boat environment, or None."""
    return DEFAULT_REPO_SPECS.get(env_name)


def github_slug_from_remote(remote_url: str | None) -> str | None:
    if not remote_url:
        return None
    m = GH_SLUG_RE.search(remote_url.strip())
    return m.group(1) if m else None


def git_origin_url(cwd: str) -> str | None:
    """Return `git remote get-url origin` for cwd, or None."""
    if not cwd or not os.path.isdir(cwd):
        return None
    try:
        r = subprocess.run(
            ["git", "-C", cwd, "remote", "get-url", "origin"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return r.stdout.strip() if r.returncode == 0 and r.stdout.strip() else None
    except Exception:
        return None
def git_remote_urls(cwd: str) -> dict[str, list[str]]:
    """Return {remote_name: [url, ...]} for a local git checkout (local config only), or {} on error."""
    if not cwd:
        return {}
    path = os.path.expanduser(str(cwd))
    if not os.path.isdir(path) or not os.path.exists(os.path.join(path, ".git")):
        return {}
    try:
        r = subprocess.run(
            ["git", "-C", path, "config", "--local", "--null", "--get-regexp", r"^remote\..*\.url$"],
            capture_output=True,
            text=True,
            timeout=5,
        )
    except Exception:
        return {}
    if r.returncode != 0:
        return {}
    out: dict[str, list[str]] = {}
    for entry in r.stdout.split("\0"):
        if not entry:
            continue
        key, sep, url = entry.partition("\n")
        if not sep or not key.startswith("remote.") or not key.endswith(".url"):
            continue
        rname = key[len("remote.") : -len(".url")]
        u = url.strip()
        if rname and u:
            out.setdefault(rname, []).append(u)
    return out


# Card boat-gitlab-tunnel: GitLab-origin repos may run on Boat through a reverse tunnel to the rig GitLab.
# Default OFF until the owner approves the per-job token design and the live e2e passes (security gate).
GITLAB_TUNNEL_FLAG = os.path.join(STATE, "boat-gitlab.on")
# Owner pick 2026-11-27 (https://discord.com/channels/1450000000033554432/1450000001195376640/1450000001199570944):
# Example Org GitLab repos get their own Boat env (no GitHub, secrets or Boat CLI credentials injected), never `base`.
EXAMPLEORG_GITLAB_ENV = os.environ.get("MC_BOAT_EXAMPLEORG_GITLAB_ENV", "omp-exampleorg-gl")
# Card boat-exampleorg-stale-gitlab: rig GitLab projects that are only a copy of a GitHub repo (work merges on GitHub).
# No job starts from them: one got code that was 923 commits old. scripts/gitlab-github-ff-sync keeps them current.
# Keys: GitLab path in lowercase. The GitLab group keeps the old spelling.
GITLAB_COPIES = {
    "exampleorgai/example-org-os": "ExampleOrgAltAI/example-org-os",
    "exampleorgai/docs": "ExampleOrgAltAI/docs",
}


def gitlab_copy_source(remote_url: str | None) -> str | None:
    """GitHub owner/repo to use instead when a remote is one of GITLAB_COPIES (any rig GitLab address), else None."""
    return GITLAB_COPIES.get((_rig_gitlab_path_any(remote_url) or "").lower())


def rig_gitlab_target(url: str | None) -> str | None:
    """Project path when a repo value (`gitlab-rig:g/p`, `**gitlab-rig:g/p.git** (note)`) has the clone URL of one rig
    GitLab project that a job can work in, else None (a GITLAB_COPIES project is only a copy: the work belongs in its
    GitHub repo). It needs no local clone (card autogrind-ciconfig-route)."""
    paths = {_text_gitlab_slug(m) for m in _RIG_GITLAB_URL_IN_TEXT_RE.finditer(str(url or ""))}
    path = paths.pop() if len(paths) == 1 else ""
    return None if not path or path.lower() in GITLAB_COPIES else path


_EXAMPLEORG_RE = re.compile(r"example-?org|exampleorg", re.I)


def is_exampleorg_repo(project: str | None, cwd: str | None = None) -> bool:
    """True when a GitLab project path or checkout path names Example Org (any spelling)."""
    return any(_EXAMPLEORG_RE.search(x or "") for x in (project, cwd))
GITLAB_RIG_HTTP_PORT = int(os.environ.get("MC_BOAT_GITLAB_HTTP_PORT", "8080"))
_GITLAB_RIG_RE = re.compile(
    r"^(?:gitlab-rig:|ssh://git@(?:127\.0\.0\.1|localhost):2222/|https?://(?:127\.0\.0\.1|localhost):\d+/)"
    r"([A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+?)(?:\.git)?/?$"
)


def gitlab_rig_path_from_remote(remote_url: str | None) -> str | None:
    """Project path (owner/repo) of a rig-GitLab origin (`gitlab-rig:owner/repo.git` or loopback URL), else None."""
    if not remote_url:
        return None
    m = _GITLAB_RIG_RE.match(remote_url.strip())
    if not m or ".." in m.group(1):
        return None
    path = m.group(1)
    return path[:-4] if path.endswith(".git") else path


# mc-boat-worker --gitlab-project wires GitLabProxy/lease/teardown (owner approval 2026-11-26). The route stays off
# until the flag file AND the project allowlist name it.
GITLAB_WORKER_READY = True


def gitlab_tunnel_enabled(flag: str | None = None, project: str | None = None, allow_file: str | None = None) -> bool:
    """True when the GitLab-tunnel flag file exists and (when `project` is given) the project is allowlisted
    in boat-gitlab.allow next to the flag (fnmatch globs, `!pattern` excludes; missing file = nothing allowed)."""
    path = flag if flag is not None else GITLAB_TUNNEL_FLAG
    if not (bool(path) and os.path.exists(path)):
        return False
    if project is None:
        return True
    af = gitlab_allow_file(path, allow_file)
    if HERE not in sys.path:
        sys.path.insert(0, HERE)
    import mc_boat_gitlab
    return mc_boat_gitlab.allowlisted(project, af)


def _normalize_repo_keys(cwd: str | None, remote_url: str | None) -> list[str]:
    """Candidate lookup keys (owner/repo, repo basename, parent/basename) for a cwd/remote."""
    keys: list[str] = []
    if remote_url:
        raw_r = remote_url.strip().rstrip("/")
        m = re.search(r"(?:^|[:/])([^/:\s]+/[^/:\s]+?)(?:\.git)?$", raw_r)
        if m:
            slug = m.group(1)
            keys.append(slug)
            keys.append(slug.split("/", 1)[-1])
    if cwd:
        p = Path(os.path.expanduser(cwd))
        name = p.name
        base_name = re.sub(r"-wt-.*$", "", name)
        parent = p.parent.name
        for cand in (
            f"{parent}/{base_name}" if parent else "",
            f"{parent}/{name}" if parent else "",
            base_name,
            name,
        ):
            if cand and cand not in keys:
                keys.append(cand)
    return keys


def _exact_github_env_map(mapping: dict[str, str]) -> dict[str, str]:
    return {
        k.lower(): v
        for k, v in mapping.items()
        if "/" in k and k.lower() not in NON_GITHUB_LOCAL_ENV_KEYS
    }


def _env_dedicated_owners(env_name: str, exact_github_map: dict[str, str]) -> set[str]:
    owners: set[str] = set()
    spec = DEFAULT_REPO_SPECS.get(env_name)
    if spec and "/" in spec[0]:
        owners.add(spec[0].split("/", 1)[0].lower())
    for slug_key, mapped_env in exact_github_map.items():
        if mapped_env == env_name and "/" in slug_key:
            owners.add(slug_key.split("/", 1)[0].lower())
    return owners


def github_slug_refusal_reason(
    slug: str | None,
    *,
    env_name: str | None = None,
    env_map: dict[str, str] | None = None,
    generic_env: str | None = None,
) -> str | None:
    """Return why a GitHub owner/repo slug must not be cloned into Boat, or None if allowed."""
    s = (slug or "").strip()
    if not s:
        return None
    if not _GH_OWNER_REPO_RE.match(s) or s.lower().endswith(".git"):
        return f"{s}: invalid GitHub repo slug"
    owner_raw, repo_part = s.split("/", 1)
    if owner_raw in (".", "..") or repo_part in (".", ".."):
        return f"{s}: invalid GitHub repo slug"
    owner = owner_raw.lower()
    mapping = env_map if env_map is not None else load_env_map()
    g_env = generic_env if generic_env is not None else DEFAULT_GENERIC_ENV
    exact_map = _exact_github_env_map(mapping)
    mapped_env = exact_map.get(s.lower())
    if mapped_env and (env_name is None or env_name == mapped_env):
        return None
    if owner in GENERIC_ENV_ALLOW_OWNERS:
        if env_name and (_env_dedicated_owners(env_name, exact_map) & GENERIC_ENV_DENY_OWNERS):
            return f"{s}: cannot use private-org Boat env {env_name}"
        return None
    if owner in GENERIC_ENV_DENY_OWNERS:
        if env_name is None or env_name == g_env or env_name == "base":
            return f"{s}: private org needs its own Boat env"
        # Its own env is not enough: the org also has archived projects, so each repo needs a map entry.
        return f"{s}: private org repo is not mapped to Boat env {env_name}"
    return f"{s}: third-party upstream GitHub repo (owner {owner_raw} not in Boat allowlist)"


_ROUTE_LINE_RE = re.compile(r"^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) boat: (Boat env \S+|local) for (.+?) \((.*)\)\s*$")


def routing_counts(lines, since: str = "") -> dict:
    """Count mc-spawn.log route lines (`boat: Boat env X|local for <card> (<reason>)`) at or after `since`
    ("YYYY-MM-DD HH:MM:SS"). Returns {"boat": n, "rig": n, "reasons": {reason head: n}, "warnings": n}.
    Card boat-override-guard: the daily autogrind log line."""
    out: dict = {"boat": 0, "rig": 0, "reasons": {}, "warnings": 0}
    for ln in lines:
        if " boat: WARNING " in ln and ln[:19] >= since:
            out["warnings"] += 1  # mc-spawn's own --boat off guard line
            continue
        mm = _ROUTE_LINE_RE.match(ln.rstrip("\n"))
        if not mm or mm.group(1) < since:
            continue
        why = mm.group(4)
        if "WARNING" in why:
            out["warnings"] += 1
        if mm.group(2).startswith("Boat"):
            out["boat"] += 1
            continue
        out["rig"] += 1
        head = re.sub(r"\s*\(.*$|;.*$", "", why).strip()[:60] or "?"
        need = re.search(r"rig need: ([^:;)]+)", why)
        if need:
            head = f"{head} [{need.group(1).strip()}]"
        out["reasons"][head] = out["reasons"].get(head, 0) + 1
    return out


def guard_boat_off(mode: str | None, rig_need: str | None) -> tuple[str, str | None]:
    """Card boat-override-guard: return (mode to use, warning or None). `--boat off` keeps `off` only when
    `rig_need` names a rig need (RIG_NEEDS); otherwise the spawn routes as `auto` and a warning is returned.
    A need for the signed-in Chrome or the desktop gives `off` for each mode: Boat has neither."""
    if hidden_desktop_need({"rigNeed": rig_need}):
        return "off", None
    m = (mode or "").strip()
    if m and m.lower() != "off":
        return m, None
    if named_rig_need(rig_need):
        return "off", None
    extra = f" ({str(rig_need).strip()[:60]!r})" if rig_need else ""
    return "auto", f"WARNING --boat off names no rig need{extra}; routing as auto (Boat first)"


# Card boat-only-guard-and-watchdog (owner 2026-11-28, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001207959552:
# "Boat servers ONLY"): a boat-only job (card field boatOnly 1, or mc-spawn --boat-only) never falls back to the rig.
# mc-spawn refuses it with EXIT_BOAT_ONLY when it has no Boat route, mc-autogrind waits for a Boat slot instead of
# taking the rig Claude lane, and mc-boatguard (mc-tick, every minute) closes a boat-only job that runs on the rig.
EXIT_BOAT_ONLY = 10
BOAT_ONLY_TRUE = frozenset({"1", "true", "yes", "on"})


def card_boat_only(card: dict | None) -> bool:
    """True when the card's boatOnly field asks for Boat only (1/true/yes/on; mc field stores "1")."""
    if not isinstance(card, dict):
        return False
    v = card.get("boatOnly")
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return v == 1
    return str(v or "").strip().lower() in BOAT_ONLY_TRUE


def boat_only_refusal(env: str | None, why: str, card_id: str | None = None) -> str | None:
    """None when a boat-only job has a Boat env; else the fail-closed refusal text (first line goes to refused.jsonl)."""
    if env:
        return None
    who = f"card {card_id}" if card_id else "job"
    return (f"mc-spawn: refused: boat-only {who} has no Boat route ({str(why or 'unknown')[:200]}); "
            "a boat-only job never falls back to the rig. Nothing was created.\n"
            "Fix the Boat route (kill switch boat.off, repo env map, a local-only card field) and start it again. "
            f"Only the owner lifts the rule (`mc field {card_id or '<id>'} boatOnly -`; a sandboxed job cannot).")


def explain_boat_route(
    mode: str | None,
    cwd: str | None,
    *,
    repo_remote: str | None = None,
    env_map: dict[str, str] | None = None,
    off_flag: str | None = None,
    card: dict | None = None,
    card_id: str | None = None,
    risk: str | None = None,
    stack: str | None = None,
    task_text: str = "",
    label: str = "",
    receipt: dict | None = None,
    cloud_dir: str | None = None,
    generic_env: str | None = None,
    gitlab_flag: str | None = None,
    rig_need: str | None = None,
    gitlab_gated_repos: Iterable[str] | str | None = None,
    gitlab_gated_file: str | None = None,
    prstate_path: str | None = None,
) -> tuple[str | None, str]:
    """Return (Boat env or None for local Herdr, routing reason for the mc-spawn log).

    Card boat-override-guard: a mode of `off` is taken as is (callers normalize it first with guard_boat_off);
    card and task rig overrides without a named rig need are ignored and the reason carries `WARNING: ...`."""
    warns: list[str] = []
    m = (mode or "").strip()
    if not m or m.lower() == "off":
        need = named_rig_need(rig_need)
        if need:
            detail = str(rig_need).strip()[:120]
            if detail.lower().startswith(f"{need.lower()}:"):
                return None, f"--boat off (rig need: {detail})"
            return None, f"--boat off (rig need: {need}: {detail})"
        return None, "--boat off"
    env, why = _explain_boat_route(
        m, cwd, repo_remote=repo_remote, env_map=env_map, off_flag=off_flag, card=card,
        card_id=card_id, risk=risk, stack=stack, task_text=task_text, label=label, receipt=receipt,
        cloud_dir=cloud_dir, generic_env=generic_env, gitlab_flag=gitlab_flag, warns=warns,
        gitlab_gated_repos=gitlab_gated_repos, gitlab_gated_file=gitlab_gated_file, prstate_path=prstate_path,
    )
    if warns:
        why = f"{why}; WARNING override ignored: {'; '.join(warns)}"
    return env, why


def _gitlab_tunnel_off_reason(gl: str, gitlab_flag: str | None) -> str:
    flag_path = gitlab_flag if gitlab_flag is not None else GITLAB_TUNNEL_FLAG
    if not (bool(flag_path) and os.path.exists(flag_path)):
        return f"GitLab repo {gl}: rig GitLab tunnel off (boat-gitlab.on missing)"
    return f"GitLab repo {gl}: not in boat-gitlab.allow"


def _explain_boat_route(m, cwd, *, repo_remote, env_map, off_flag, card, card_id, risk, stack, task_text, label, receipt,
                        cloud_dir, generic_env, gitlab_flag, warns,
                        gitlab_gated_repos=None, gitlab_gated_file=None, prstate_path=None):
    flag = off_flag if off_flag is not None else BOAT_OFF_FLAG
    if flag and os.path.exists(flag):
        af = _auto_flag(_read_flag(flag))
        if af and af[0] == AUTO_BILLING_TOKEN:
            return None, f"kill switch {flag} (Boat usage_depleted -> rig default)"
        return None, f"kill switch {flag}"
    remote_resolved = False
    remote_val = repo_remote

    def _remote():
        nonlocal remote_resolved, remote_val
        if not remote_resolved:
            if remote_val is None and cwd:
                remote_val = git_origin_url(cwd)
            remote_resolved = True
        return remote_val

    why = local_only_reason(
        card=card, card_id=card_id, risk=risk, stack=stack, task_text=task_text, label=label, receipt=receipt,
        warnings=warns, repo_remote=_remote(), cwd=cwd,
        allow_cwd_remotes=(repo_remote is None),
        gitlab_gated_repos=gitlab_gated_repos, gitlab_gated_file=gitlab_gated_file, prstate_path=prstate_path,
        gitlab_flag=gitlab_flag,
    )
    if why:
        return None, why
    source = gitlab_copy_source(_remote())
    if source:
        return None, f"origin is only a GitLab copy; start the job in a checkout whose origin is GitHub {source}"
    # Example Org rig-GitLab repos: only their own env, before any name map or explicit env (review 2026-11-27).
    gr_remote = _remote()
    gr_gl = gitlab_rig_path_from_remote(gr_remote)
    if gr_gl and is_exampleorg_repo(gr_gl, cwd):
        if m.lower() == "auto":
            rig = rig_bound_reason(task_text, boat_only=card_boat_only(card))
            if rig:
                return None, rig
        elif m != EXAMPLEORG_GITLAB_ENV:
            return None, f"GitLab repo {gr_gl}: Example Org cannot use Boat env {m}"
        env = EXAMPLEORG_GITLAB_ENV
        if not (env and ENV_NAME_RE.match(env)) or env in (DEFAULT_GENERIC_ENV, "base"):
            return None, f"GitLab repo {gr_gl}: Example Org needs its own Boat env"
        if not gitlab_tunnel_enabled(gitlab_flag, project=gr_gl):
            return None, _gitlab_tunnel_off_reason(gr_gl, gitlab_flag)
        return env, f"GitLab repo {gr_gl} -> Example Org Boat env {env} via rig GitLab tunnel"
    if m.lower() != "auto":
        if not ENV_NAME_RE.match(m):
            raise ValueError(f"invalid --boat environment name: {m!r}")
        remote = _remote()
        slug = github_slug_from_remote(remote)
        if slug:
            refuse = github_slug_refusal_reason(slug, env_name=m, env_map=env_map, generic_env=generic_env)
            if refuse:
                return None, refuse
        return m, f"explicit --boat {m}"
    rig = rig_bound_reason(task_text, warnings=warns, boat_only=card_boat_only(card))
    if rig:
        return None, rig
    mapping = env_map if env_map is not None else load_env_map()
    lower_map = {k.lower(): v for k, v in mapping.items()}
    exact_map = _exact_github_env_map(mapping)
    remote = _remote()
    slug = github_slug_from_remote(remote)
    if slug:
        # When a GitHub slug is known, match only its exact owner/repo key so third-party or private-org repos
        # with colliding basenames cannot match bare-name entries in DEFAULT_ENV_MAP.
        hit = exact_map.get(slug.lower())
        if hit:
            return hit, f"repo {slug} mapped to Boat env {hit}"
        env = generic_env if generic_env is not None else DEFAULT_GENERIC_ENV
        refuse = github_slug_refusal_reason(slug, env_name=env or None, env_map=mapping, generic_env=env)
        if refuse:
            return None, refuse
        if not env or not ENV_NAME_RE.match(env):
            return None, "no generic Boat env configured"
        # Note: booting `base` with `--from omp-base-v1` sets `holdsCreatorLogins: false` (no Boat passGithub),
        # so mc-boat-worker resolves `gh-hosts-base.yml` -> `gh-hosts-omp-public.yml` via `resolve_gh_hosts_path`.
        return env, f"GitHub repo {slug} -> default Boat env {env}"
    for key in _normalize_repo_keys(cwd, remote):
        hit = lower_map.get(key.lower())
        if hit:
            return hit, f"repo {key} mapped to Boat env {hit}"
    gl = gitlab_rig_path_from_remote(remote)
    if gl:
        if gitlab_tunnel_enabled(gitlab_flag, project=gl):
            env = generic_env if generic_env is not None else DEFAULT_GENERIC_ENV
            if env and ENV_NAME_RE.match(env):
                # Card boat-gitlab-tunnel: the worker reaches the rig GitLab through `boat forward --reverse`
                # with a per-job project token; a tunnel failure falls back to the rig (worker exit code).
                return env, f"GitLab repo {gl} -> Boat env {env} via rig GitLab tunnel"
            return None, f"GitLab repo {gl}: no valid generic Boat env configured"
        return None, _gitlab_tunnel_off_reason(gl, gitlab_flag)
    # Non-GitHub, non-rig-GitLab repos stay local.
    return None, ("origin is not GitHub (" + remote.split(":", 1)[0] + ")") if remote else "no GitHub origin remote"


def resolve_boat_env(mode: str | None, cwd: str | None, **kw) -> str | None:
    """Resolve the Boat environment name for a spawn, or None to use local Herdr.

    mode:
      - "off" or "" -> None (always local Herdr)
      - "auto"      -> mapped env for the repo, else the generic env for any GitHub repo; local when rig-bound
      - "<env>"     -> explicit Boat environment name (e.g. "omp-public", "omp-exampleorg", "base")
    """
    return explain_boat_route(mode, cwd, **kw)[0]


def sanitize_sandbox_name(label: str, card: str | None = None) -> str:
    """Build a clean Boat sandbox name (<= 120 chars, ASCII-safe)."""
    raw = f"{card}-{label}" if card else (label or "mc-job")
    cleaned = re.sub(r"[^A-Za-z0-9._ -]+", " ", raw)
    cleaned = re.sub(r"\s+", "-", cleaned).strip("-.")
    return (cleaned or "mc-job")[:120]


def least_secrets_disabled(
    env: dict[str, str] | None = None,
    flag_path: str | None = None,
) -> tuple[bool, str]:
    """Return (True, reason) when the research least-secrets profile is disabled by kill-switch file or env."""
    fp = BOAT_LEAST_SECRETS_OFF_FLAG if flag_path is None else flag_path
    if fp and os.path.exists(fp):
        return True, f"kill switch present ({fp})"
    src = os.environ if env is None else env
    raw = str(src.get("MC_BOAT_RESEARCH_LEAST_SECRETS", "")).strip().lower()
    if raw in MC_BRIDGE_FALSY:
        return True, f"MC_BOAT_RESEARCH_LEAST_SECRETS={raw}"
    return False, ""


def _task_header_risks(task_text: str) -> list[str]:
    """Extract valid `mc_gates.RISKS` values from task header lines, stopping at the first `## ` body heading."""
    if not task_text:
        return []
    header = task_header_lines(task_text)
    out: list[str] = []
    for ln in header.splitlines():
        if re.match(r"^\s*##\s+", ln):
            break
        m = _TASK_RISK_RE.match(ln)
        if m:
            rk = m.group(1).strip().lower()
            if rk in _KNOWN_RISKS:
                out.append(rk)
    return out


def resolve_cred_profile(
    *,
    card: dict | None = None,
    risk: str | None = None,
    task_text: str = "",
    explicit: str | None = None,
    env: dict[str, str] | None = None,
    flag_path: str | None = None,
) -> str:
    """Resolve the Boat sandbox credential profile (`"research"` or `"full"`).

    - Explicit `"research"` or `"full"` overrides automatic resolution (invalid non-empty values raise ValueError).
    - Kill switch (`boat-least-secrets.off` or `MC_BOAT_RESEARCH_LEAST_SECRETS=0`) returns `"full"`.
    - Structured `card.risk == "research"` (or `risk="research"`) is monotonic: task markdown cannot escalate it to `"full"`.
    - Otherwise, valid `Risk:` header lines (before the first `## ` heading) select `"research"` iff every matched
      header risk equals `"research"`.
    """
    exp = str(explicit or "").strip().lower()
    if exp and exp != "auto":
        if exp not in CRED_PROFILES:
            raise ValueError(f"invalid Boat credential profile: {explicit!r}")
        return exp
    if least_secrets_disabled(env=env, flag_path=flag_path)[0]:
        return CRED_PROFILE_FULL
    c = card if isinstance(card, dict) else {}
    card_rk = str(risk or c.get("risk") or "").strip().lower()
    if card_rk == "research":
        return CRED_PROFILE_RESEARCH
    header_risks = _task_header_risks(task_text)
    if header_risks:
        return CRED_PROFILE_RESEARCH if all(r == "research" for r in header_risks) else CRED_PROFILE_FULL
    return CRED_PROFILE_FULL


def render_research_claude_overlay(model: str) -> str:
    """YAML `--config` overlay for Claude-only research sandboxes so `omp-base-v1`'s Neon advisor is disabled."""
    m = str(model or "").strip()
    if not m or "\n" in m or "\r" in m:
        raise ValueError(f"invalid model for research Claude overlay: {model!r}")
    qm = json.dumps(m)
    return (
        "advisor:\n"
        "  enabled: false\n"
        "modelRoles:\n"
        f"  default: {qm}\n"
        f"  advisor: {qm}\n"
        "retry:\n"
        "  fallbackChains: {}\n"
    )


def build_boat_new_cmd(
    env_name: str,
    name: str,
    *,
    snapshot: str | None = None,
    machine_type: str | None = None,
    ttl: int | None = None,
    task_file: str | None = None,
    boat_bin: str | None = None,
    no_env: bool = False,
) -> list[str]:
    cmd = [
        boat_bin or BOAT_BIN,
        "new",
        "--json",
        "--no-update",
    ]
    if no_env:
        cmd.append("--no-env")
    cmd += [
        "--environment",
        env_name,
        "--name",
        name,
        "--type",
        machine_type or DEFAULT_TYPE,
        "--ttl",
        str(int(ttl if ttl is not None else DEFAULT_TTL)),
    ]
    snap = snapshot if snapshot is not None else DEFAULT_SNAPSHOT
    if snap:
        cmd += ["--from", snap]
    if task_file:
        cmd += ["--file", f"/tmp/mc-task.md={task_file}"]
    return cmd


def build_worker_cmd(
    env_name: str,
    *,
    label: str,
    task_file: str,
    card: str | None = None,
    stack: str | None = None,
    repo_slug: str | None = None,
    base_branch: str | None = None,
    branch: str | None = None,
    pane: str | None = None,
    snapshot: str | None = None,
    machine_type: str | None = None,
    ttl: int | None = None,
    worker_bin: str | None = None,
    model: str | None = None,
    gitlab_project: str | None = None,
    boat_only: bool = False,
    cred_profile: str | None = None,
) -> list[str]:
    if cred_profile is not None:
        cp = str(cred_profile).strip().lower()
        if cp not in CRED_PROFILES:
            raise ValueError(f"invalid Boat credential profile: {cred_profile!r}")
    else:
        cp = None
    cmd = [
        worker_bin or WORKER_BIN,
        "--env",
        env_name,
        "--name",
        sanitize_sandbox_name(label, card),
        "--task",
        task_file,
        "--snapshot",
        snapshot if snapshot is not None else DEFAULT_SNAPSHOT,
        "--type",
        machine_type or DEFAULT_TYPE,
        "--ttl",
        str(int(ttl if ttl is not None else DEFAULT_TTL)),
    ]
    if card:
        cmd += ["--card", card]
    if stack:
        cmd += ["--stack", stack]
    if repo_slug:
        cmd += ["--repo-slug", repo_slug]
    if base_branch:
        cmd += ["--base-branch", base_branch]
    if branch:
        cmd += ["--branch", branch]
    if pane:
        cmd += ["--pane", pane]
    if model:
        cmd += ["--model", model]
    if gitlab_project:
        cmd += ["--gitlab-project", gitlab_project]
    if boat_only:
        cmd += ["--boat-only"]  # card boat-only-guard-and-watchdog: no rig fallback on a GitLab tunnel failure
    if cp is not None:
        cmd += ["--cred-profile", cp]
    return cmd


def worker_arg(argv: list[str] | None, flag: str) -> str | None:
    """Extract `--flag value` or `--flag=value` from a saved boat_worker argv list."""
    if not isinstance(argv, list) or not flag:
        return None
    for i, tok in enumerate(argv):
        if not isinstance(tok, str):
            continue
        if tok == flag and i + 1 < len(argv) and isinstance(argv[i + 1], str):
            return argv[i + 1]
        if tok.startswith(flag + "="):
            return tok.split("=", 1)[1]
    return None


def is_valid_branch_ref(name: str | None) -> bool:
    """True when `name` is a safe git branch ref (no glob/control/whitespace/leading-dash/`..`)."""
    if not isinstance(name, str) or not name:
        return False
    if name.startswith(("-", "/", ".")) or name.endswith(("/", ".", ".lock")):
        return False
    if ".." in name or "//" in name or "@{" in name or "/." in name:
        return False
    if any(ch in name for ch in ("~", "^", ":", "?", "*", "[", "\\", " ", "\t", "\n", "\r", "\x7f")):
        return False
    return all(ord(ch) >= 0x20 for ch in name)


def _default_slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", (text or "").lower()).strip("-")
    return (s[:40].strip("-")) or "session"


def saved_boat_branches(spawned_rows: list[dict] | None, card: str | None) -> list[str]:
    """Unique valid branch names recorded for `card` in spawned.jsonl rows (newest first)."""
    if not card or not isinstance(spawned_rows, list):
        return []
    out: list[str] = []
    for row in reversed(spawned_rows):
        if not isinstance(row, dict) or row.get("card") != card:
            continue
        br = worker_arg(row.get("boat_worker"), "--branch") or row.get("boat_branch") or row.get("branch")
        if isinstance(br, str):
            br = br.strip()
            if is_valid_branch_ref(br) and br not in out:
                out.append(br)
    return out


def write_worker_launcher(launch_dir: str, pane: str, cmd: list[str]) -> str:
    """Atomically write worker argv to a mode-0700 launcher script so `herdr pane run` sends only `bash <file>`."""
    if not isinstance(cmd, list) or not cmd or not all(isinstance(x, str) for x in cmd):
        raise ValueError("write_worker_launcher requires a non-empty list[str] cmd")
    os.makedirs(launch_dir, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", pane or "").strip(".") or "pane"
    path = os.path.join(launch_dir, f"{safe}.sh")
    tmp_path = ""
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=launch_dir, prefix=f".{safe}.", suffix=".tmp", delete=False
        ) as f:
            tmp_path = f.name
            f.write("#!/usr/bin/env bash\nexec " + shlex.join(cmd) + "\n")
        os.chmod(tmp_path, 0o700)
        os.replace(tmp_path, path)
    except Exception:
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise
    return path


def is_local_remote(remote_url: str | None) -> bool:
    """True when a git remote URL points to a local filesystem path or file:// URL."""
    u = (remote_url or "").strip()
    if not u:
        return False
    if u.startswith(("file://", "/", "./", "../", "~/")):
        return True
    return os.path.isdir(u)


def remote_heads_exist(
    repo_cwd: str | None,
    branches: list[str],
    *,
    run_fn=subprocess.run,
    allow_network: bool = True,
) -> set[str]:
    """Return the subset of `branches` that exist as heads on `origin` (read-only `git ls-remote`)."""
    if not repo_cwd or not os.path.isdir(repo_cwd):
        return set()
    cands: list[str] = []
    for b in branches or []:
        if is_valid_branch_ref(b) and b not in cands:
            cands.append(b)
    if not cands:
        return set()
    origin_url = git_origin_url(repo_cwd)
    if not origin_url:
        return set()
    if not allow_network and not is_local_remote(origin_url):
        return set()
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}
    try:
        r = run_fn(
            ["git", "-C", repo_cwd, "ls-remote", "--heads", "origin", "--", *(f"refs/heads/{b}" for b in cands)],
            capture_output=True,
            text=True,
            timeout=15,
            env=env,
        )
    except Exception:
        return set()
    if getattr(r, "returncode", 1) != 0:
        return set()
    found: set[str] = set()
    for line in (getattr(r, "stdout", "") or "").splitlines():
        parts = line.split("\t", 1)
        if len(parts) == 2 and parts[1].startswith("refs/heads/"):
            found.add(parts[1][len("refs/heads/"):])
    return found


def resolve_boat_branch(
    repo_cwd: str | None,
    *,
    card: str | None = None,
    planned_branch: str | None = None,
    spawned_rows: list[dict] | None = None,
    explicit_slug: str | None = None,
    slug_fn=None,
    remote_heads_fn=None,
    allow_network: bool = True,
) -> tuple[str | None, bool]:
    """Choose the Boat work branch and whether it reuses an existing pushed remote branch.

    When `card` is set, remote reuse candidates are strictly card-attributed (`spawned.jsonl` prior branch
    for `card`, then `ws/<card>` / `ws/<slug(card)>`), never a label-derived `planned_branch` (which can collide
    across unrelated cards sharing a truncated 29-char label). New branches for a card are card-scoped.
    """
    mk_slug = slug_fn or _default_slug
    check_remote = remote_heads_fn or (
        lambda cwd, brs: remote_heads_exist(cwd, brs, allow_network=allow_network)
    )
    if card:
        cands: list[str] = []
        for b in saved_boat_branches(spawned_rows, card):
            if b not in cands:
                cands.append(b)
        for b in (f"ws/{card}", f"ws/{mk_slug(card)}"):
            if is_valid_branch_ref(b) and b not in cands:
                cands.append(b)
        existing = check_remote(repo_cwd, cands) if (repo_cwd and cands) else set()
        for b in cands:
            if b in existing:
                return b, True
        if explicit_slug:
            new_br = f"ws/{mk_slug(explicit_slug)}"
        else:
            new_br = f"ws/{mk_slug(card)}"
        if not is_valid_branch_ref(new_br):
            new_br = planned_branch
        return new_br, False
    # Cardless Boat spawn: never silently hijack an existing remote branch with the same label slug.
    if not planned_branch or not is_valid_branch_ref(planned_branch):
        return planned_branch, False
    if not repo_cwd:
        return planned_branch, False
    existing = check_remote(repo_cwd, [planned_branch])
    if planned_branch not in existing:
        return planned_branch, False
    probes = [f"{planned_branch}-{n}" for n in range(2, 100)]
    taken = check_remote(repo_cwd, probes)
    for cand in probes:
        if cand not in taken:
            return cand, False
    return f"{planned_branch}-100", False


def extract_sandbox_id(stdout: str) -> str:
    """Extract sandbox id from `boat new --json` output."""
    text = (stdout or "").strip()
    if not text:
        return ""
    for line in reversed(text.splitlines()):
        line = line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if isinstance(obj, dict):
            sid = obj.get("id") or (obj.get("sandbox") or {}).get("id") or (obj.get("data") or {}).get("id")
            if isinstance(sid, str) and sid.strip():
                return sid.strip()
    return ""


def parse_boat_receipt(raw: str) -> dict[str, str | bool] | None:
    """Parse `/tmp/mc-boat-receipt.json` written by a Boat worker OMP run."""
    text = (raw or "").strip()
    if not text:
        return None
    try:
        obj = json.loads(text)
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    status = str(obj.get("status") or "").strip().lower()
    if status not in ("done", "blocked", "failed"):
        return None
    summary = str(obj.get("summary") or "").strip()
    if not summary:
        return None
    out: dict[str, str | bool] = {"status": status, "summary": summary[:400]}
    for key in ("verified", "evidence", "pr"):
        val = obj.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val.strip()[:400]
    need = clean_needs_rig(obj.get("needsRig"))
    if need is not None and status == "blocked":
        out["needsRig"] = need
    return out


# Card boat-worker-silent-exit (2026-11-22): `omp -p` in the sandbox printed the Antigravity banner
# "Individual quota reached ... Resets in 30m13s." and exited 0 in 20-70 s, so 40+ jobs ended with no receipt.
FAST_EXIT_S = int(os.environ.get("MC_BOAT_FAST_EXIT_S") or "120")
FAST_FAIL_LIMIT = 3
FAST_FAIL_STATE = os.path.join(STATE, "boat-fastfail.json")
FAST_FAIL_PAUSE_MIN = 60
AUTO_QUOTA_TOKEN = "auto-neon-quota"  # same token mc-autogrind writes and clears after the reset time
AUTO_FASTFAIL_TOKEN = "auto-boat-fastfail"  # cleared by mc-autogrind after its until time, like the quota token
# Card fm-spawn-rig-default-mac-overflow (owner 2026-12-08): Boat billing depletion (`usage_depleted`, `canStart: false`)
# defaults jobs to omarchy-rig until the next billing cycle (`subscriptionCurrentPeriodEnd`) or until `boat billing`
# reports `canStart: true` again, then clears boat.off automatically.
AUTO_BILLING_TOKEN = "auto-boat-depleted"
BILLING_STATE = os.path.join(STATE, "boat-billing.json")
BILLING_CHECK_MIN = int(os.environ.get("MC_BOAT_BILLING_CHECK_MIN") or "30")
BILLING_DEFAULT_PAUSE_H = 24
# Card boat-out-of-hours-rig-fallback: the documented refusal code of `boat new` is `402 billing_required`
# (https://docs.boat.dev/limits#errors-and-what-to-do); `usage_depleted` is the reason word of `boat billing`.
BILLING_BLOCK_REASONS = frozenset({"usage_depleted", "billing_required"})
# Documented refusals for a full start or sandbox limit. They end by themselves and say nothing about the paid time.
START_LIMIT_REASONS = frozenset({"rate_limited", "limit_reached", "member_limit_reached"})
USAGE_DEPLETED_RE = re.compile(
    r"\b(?:usage_depleted|billing_required|billingStatus[\"']?\s*[:=]\s*[\"']?depleted"
    r"|credit[s]?\s+(?:are\s+)?(?:depleted|exhausted)"
    r"|no\s+(?:plan\s+)?credits?\s+(?:left|remaining))\b",
    re.I,
)
# Only a line that starts with the banner counts (review: a job's own grep or diff can show the words).
QUOTA_RE = re.compile(r"(?im)^[^\w\n]*(Individual quota reached[^\n]*)")
FAST_FAIL_STALE_MS = 6 * 3600_000  # fast failures further apart than this are not "in a row"
# Each unit must end the word ('30m13s', '1h30m', '~52 min', '2 hrs', '45 seconds'), so job output such as
# 'resets in 3 steps' or 'presets in 5 mo...' is not a reset time (card boat-autoflag-extend review).
RESET_HMS_RE = re.compile(
    r"\bresets? in ~?\s*(?:(\d+)\s*h(?:rs?|ours?)?(?![a-z])\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?(?![a-z])\s*)?"
    r"(?:(\d+)\s*s(?:ecs?|econds?)?(?![a-z]))?",
    re.I,
)
ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07")  # \r becomes a line break in redact()
_KW = r"(?:token|password|passwd|secret|api[_-]?key|access[_-]?key|credential|cookie|auth)"
_KEYS = rf"[A-Za-z0-9_.-]*{_KW}[A-Za-z0-9_.-]*"
# (pattern, replacement); \1 keeps the key and its separator. Separators never cross a line break.
SECRET_RES = (
    (re.compile(r"\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})"), "[REDACTED]"),
    (re.compile(r"(?<![\w/-])(sk-[A-Za-z0-9_-]{16,}|ya29\.[A-Za-z0-9._-]{16,}|AIza[A-Za-z0-9_-]{20,}|xox[abpors]-[A-Za-z0-9-]{10,}"
                r"|1//0[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?)"), "[REDACTED]"),
    (re.compile(r"(?i)\b(bearer[ \t]+)[A-Za-z0-9._~+/-]{16,}=*"), r"\1[REDACTED]"),
    (re.compile(r"\b([Bb]asic[ \t]+)(?=[A-Za-z0-9+/]*[0-9+/])[A-Za-z0-9+/]{8,}=*"), r"\1[REDACTED]"),
    # KEY=value, "key": "value", Authorization: Basic xyz (a bare number such as input_tokens: 1234 stays)
    (re.compile(rf"(?i)([\"']?{_KEYS}[\"']?[ \t]*[:=][ \t]*)(?!\d+\b)(?:(?:basic|bearer)[ \t]+)?(?:\"[^\"\n]*\"|'[^'\n]*'|\S+)"),
     r"\1[REDACTED]"),
    # CLI flags: --password X, --token X
    (re.compile(rf"(?i)((?:^|(?<=\s))--?{_KEYS}[ \t]+)(?!-)\S+", re.M), r"\1[REDACTED]"),
    (re.compile(r"https?://[^\s/:@]+:[^\s/@]+@"), "[REDACTED]@"),
)


def _clean(text: str) -> str:
    """ANSI codes removed; \r (a spinner redraw) counts as a line break."""
    return ANSI_RE.sub("", text or "").replace("\r\n", "\n").replace("\r", "\n")


def redact(text: str) -> str:
    """Remove ANSI codes and token-like strings from sandbox output before it goes to a receipt or Discord."""
    out = _clean(text)
    for rx, repl in SECRET_RES:
        out = rx.sub(repl, out)
    return out


def tail_lines(text: str, n: int = 20) -> str:
    """The last n distinct non-empty lines (repeated spinner frames collapse), redacted."""
    lines: list[str] = []
    for ln in redact(text).splitlines():
        ln = ln.rstrip()
        if ln.strip() and (not lines or lines[-1] != ln):
            lines.append(ln)
    return "\n".join(lines[-n:])


def quota_reset_ms(text: str, now_ms: int, default_min: int = 60) -> int:
    """Reset time from 'Resets in 30m13s' (+2 min margin), else now + default_min."""
    best = None
    for m in RESET_HMS_RE.finditer(text or ""):
        if any(m.groups()):
            best = m
    if not best:
        return now_ms + default_min * 60_000
    return hms_match_ms(best, now_ms)


def hms_match_ms(m: re.Match, now_ms: int) -> int:
    """Until time for one RESET_HMS_RE match: the reset time + 2 min margin (shared with mc-autogrind reset_ms)."""
    h, mi, s = (int(g or 0) for g in m.groups())
    return now_ms + ((h * 60 + mi + 2) * 60 + s) * 1000


# Card boat-exit-at-start-1228: the error is often the last line but three, after 20 lines of MCP noise, and a receipt or a
# card note is cut before it. So the cause names it first. `{"error":"ssh command exited ...` is boat's own end line.
API_ERROR_RE = re.compile(r'^[^\w\n]*(\d{3}) (\{.*"type":\s*"error".*\})\s*$')
PLAIN_ERROR_RE = re.compile(r"^[^\w\n]*((?:fatal |uncaught )?error: .+|Model .+ not found.*)$", re.I)


def start_error(output: str) -> tuple[str, str]:
    """(kind, one line) of the last error OMP printed: ("not_found_error", "404 not_found_error (model: claude-x)") for a
    provider answer, ("", text) for another error line, ("", "") when there is none."""
    for ln in reversed(_clean(output).splitlines()[-40:]):
        if m := API_ERROR_RE.match(ln):
            try:
                err = json.loads(m.group(2)).get("error") or {}
                kind, text = str(err.get("type") or ""), str(err.get("message") or "")
            except (ValueError, AttributeError):
                continue
            return kind, redact(f"{m.group(1)} {kind} ({text})")[:200]  # no colon: "authentication_error: x" reads as a secret
        if m := PLAIN_ERROR_RE.match(ln):
            return "", redact(m.group(1).strip())[:200]
    return "", ""


def classify_no_receipt(elapsed_s: float, output: str) -> tuple[str, str]:
    """Why a run ended without a receipt: ("quota"|"fast"|"slow", one-line cause). Quota only on a fast exit.
    The banner search uses the cleaned (not redacted) last 40 lines, so redaction can never hide it; only the
    banner line itself goes into the cause."""
    m = None
    for m in QUOTA_RE.finditer("\n".join(_clean(output).splitlines()[-40:])):
        pass
    if m and elapsed_s < FAST_EXIT_S:
        return "quota", f"Antigravity quota reached in the sandbox: {m.group(1).strip()[:160]}"
    kind, err = start_error(output)
    err = f"; error: {err}" if err and (kind or elapsed_s < FAST_EXIT_S) else ""  # a long job's own output has "error:" lines
    if elapsed_s < FAST_EXIT_S:
        return "fast", f"omp exited after {int(elapsed_s)} s (< {FAST_EXIT_S} s) without /tmp/mc-boat-receipt.json{err}"
    return "slow", f"omp exited after {int(elapsed_s)} s without /tmp/mc-boat-receipt.json{err}"


def record_fast_fail(fast: bool, path: str | None = None, now_ms: int = 0, reset: bool = False) -> int:
    """Count fast failures in a row (a good or slow run, `reset`, or a gap > FAST_FAIL_STALE_MS resets it).
    Locked, so workers that end together never lose a count. Returns the new count."""
    import fcntl

    path = path or FAST_FAIL_STATE
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                st = json.load(open(path, encoding="utf-8")) or {}
                n, at = int(st.get("count") or 0), int(st.get("atMs") or 0)
            except Exception:
                n, at = 0, 0
            if now_ms and at and now_ms - at > FAST_FAIL_STALE_MS:
                n = 0
            n = 0 if (reset or not fast) else n + 1
            tmp = f"{path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"count": n, "atMs": now_ms}, f)
            os.replace(tmp, path)
            return n
    except OSError:
        return 0


AUTO_TOKENS = (AUTO_QUOTA_TOKEN, AUTO_FASTFAIL_TOKEN, AUTO_BILLING_TOKEN)
# Card boat-autoflag-extend: the flag always holds the latest until time, but the caller alerts only for a new pause
# (no flag, or the old one already ended), a token change, or an extension of at least this much. Several quota
# workers that end together compute resets a few seconds apart; they extend the flag quietly and alert once.
AUTO_EXTEND_MIN_MS = 5 * 60_000


def _read_flag(path: str) -> list[str] | None:
    """Words of boat.off; None when it does not exist. Bad bytes never raise (a garbled flag reads as manual)."""
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read().split()
    except FileNotFoundError:
        return None


def _auto_flag(words: list[str] | None) -> tuple[str, int] | None:
    """(token, until_ms) of an auto flag; None for a manual flag or an unreadable one."""
    if not words or len(words) < 2 or words[0] not in AUTO_TOKENS or not (words[1].isascii() and words[1].isdigit()):
        return None
    return words[0], int(words[1])


def write_auto_boat_off(token: str, until_ms: int, why: str, path: str | None = None, now_ms: int | None = None) -> bool:
    """Write boat.off with an auto reason (mc-autogrind clears it at its until time). Line: `<token> <until_ms> <why>`.
    Returns True when the caller should alert (and reset its fast-fail count); False when nothing new happened.
    - A manual flag (first word not an auto token, or second word not ASCII digits; also an empty file) is kept.
    - A running quota flag is kept against a fast-fail pause: the quota already explains the fast exits.
    - Else an auto flag is replaced when the new until time is later (so a 60 min fast-fail pause never hides a
      longer quota reset). True only when the old flag had ended, the token changed, or it is AUTO_EXTEND_MIN_MS later.
    A new flag is created with os.link, so a manual flag written meanwhile without the lock is never overwritten.
    Same lock as clear_auto_boat_off, so a clear never removes a flag that was just extended."""
    # Owner 2026-11-25 (https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001111490560):
    # Model-quota / fast-fail auto pauses no longer write boat.off unless MC_BOAT_AUTO_OFF=1; per-lane pauses apply.
    # Owner 2026-12-08 (card fm-spawn-rig-default-mac-overflow): Boat billing depletion (AUTO_BILLING_TOKEN) is a
    # platform-level credit exhaustion (`canStart: false`), so it always writes boat.off until the billing cycle resets.
    if token != AUTO_BILLING_TOKEN and os.environ.get("MC_BOAT_AUTO_OFF") != "1":
        return False
    import fcntl
    import time

    path = path or BOAT_OFF_FLAG
    until_ms = int(until_ms)
    now_ms = int(time.time() * 1000) if now_ms is None else int(now_ms)
    line = f"{token} {until_ms} {' '.join(why.split())[:150]}\n"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            old = _read_flag(path)
            alert = True
            if old is not None:
                prev = _auto_flag(old)
                if prev is None or until_ms <= prev[1]:
                    return False
                ptok, puntil = prev
                running = puntil > now_ms
                if running and ptok == AUTO_QUOTA_TOKEN and token == AUTO_FASTFAIL_TOKEN:
                    return False
                if running and ptok == AUTO_BILLING_TOKEN and token != AUTO_BILLING_TOKEN:
                    return False
                alert = not running or ptok != token or until_ms - puntil >= AUTO_EXTEND_MIN_MS
            tmp = f"{path}.{os.getpid()}.tmp"
            try:
                with open(tmp, "w", encoding="utf-8") as f:
                    f.write(line)
                if old is None:
                    os.link(tmp, path)  # a new flag never overwrites a manual flag written without the lock just now
                else:
                    os.replace(tmp, path)
            except FileExistsError:
                return False
            finally:
                with contextlib.suppress(OSError):
                    os.unlink(tmp)
            return alert
    except OSError:
        return False


def clear_auto_boat_off(
    now_ms: int,
    path: str | None = None,
    quota_ok: bool = False,
    billing_ok: bool | None = None,
) -> str | None:
    """Remove boat.off at or after an auto flag's until time (now_ms >= until). Returns the cleared token, else None
    (also on an OSError). Manual flags stay. Same lock as write_auto_boat_off.
    quota_ok=True (card agy-fleet-fallback): the caller read the Antigravity account pool and one account has quota,
    so a running auto-neon-quota flag is cleared before its until time. Fast-fail and manual flags still wait.
    billing_ok (card fm-spawn-rig-default-mac-overflow): for auto-boat-depleted, True clears immediately (`canStart: true`),
    False keeps the flag even at/after until_ms (still depleted), and None clears at now_ms >= until_ms."""
    import fcntl

    path = path or BOAT_OFF_FLAG
    try:
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            prev = _auto_flag(_read_flag(path))
            if prev is None:
                return None
            tok, until = prev
            if tok == AUTO_BILLING_TOKEN:
                if billing_ok is False:
                    return None
                if billing_ok is None and now_ms < until:
                    return None
            elif now_ms < until and not (quota_ok and tok == AUTO_QUOTA_TOKEN):
                return None
            os.remove(path)
            return tok
    except OSError:
        return None


def parse_iso_ms(ts: str | None) -> int | None:
    """Parse an ISO-8601 UTC timestamp (e.g. '2026-12-22T00:22:09.000Z') into epoch milliseconds, else None."""
    from datetime import datetime, timezone

    raw = str(ts or "").strip()
    if not raw:
        return None
    if raw.endswith(("Z", "z")):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(dt.timestamp() * 1000)


def parse_boat_billing(raw: str | dict | None) -> dict | None:
    """Normalize `boat billing --json` output into {canStart, billingStatus, blockedReason, depleted, periodEnd, periodEndMs}."""
    doc = None
    if isinstance(raw, dict):
        doc = raw
    elif isinstance(raw, str):
        text = raw.strip()
        if not text:
            return None
        try:
            doc = json.loads(text)
        except ValueError:
            # Skip any non-JSON preamble lines before the JSON object.
            idx = text.find("{")
            if idx >= 0:
                try:
                    doc = json.loads(text[idx:])
                except ValueError:
                    return None
    if not isinstance(doc, dict):
        return None
    limits = doc.get("limits") if isinstance(doc.get("limits"), dict) else doc
    can_start = limits.get("canStart")
    if not isinstance(can_start, bool):
        can_start = None
    billing_status = str(limits.get("billingStatus") or "").strip().lower()
    blocked_reason = str(
        limits.get("startBlockedReason") or limits.get("blockedReason") or ""
    ).strip().lower()
    plan_inc = limits.get("planIncluded") if isinstance(limits.get("planIncluded"), dict) else {}
    period_end = (
        str(limits.get("subscriptionCurrentPeriodEnd") or plan_inc.get("periodEnd") or "").strip() or None
    )
    period_end_ms = parse_iso_ms(period_end)
    depleted = bool(
        can_start is False and (blocked_reason in BILLING_BLOCK_REASONS
                                or (billing_status == "depleted" and blocked_reason not in START_LIMIT_REASONS))
    )
    # During the grace period a new sandbox still starts, and Boat stops it when the period ends.
    wallet = doc.get("walletStatus") if isinstance(doc.get("walletStatus"), dict) else {}
    grace_end = str(wallet.get("graceUntil") or "").strip() or None
    if billing_status != "depleted":
        grace_end = None
    return {
        "canStart": can_start,
        "billingStatus": billing_status,
        "blockedReason": blocked_reason,
        "depleted": depleted,
        "periodEnd": period_end,
        "periodEndMs": period_end_ms,
        "graceEnd": grace_end,
        "graceEndMs": parse_iso_ms(grace_end),
    }


def fetch_boat_billing(boat_bin: str | None = None, timeout: int = 15) -> dict | None:
    """Query `boat billing --json` and return normalized billing status, or None on error."""
    exe = boat_bin or BOAT_BIN
    if not exe:
        return None
    try:
        r = subprocess.run([exe, "billing", "--json"], capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError):
        return None
    if r.returncode != 0:
        return None
    return parse_boat_billing(r.stdout)


def grace_ending(info: dict, now_ms: int, interval_ms: int | None = None) -> bool:
    """True when the grace period ends so soon that a job that starts now can be stopped in the middle (card
    boat-out-of-hours-rig-fallback). The margin is one sandbox time limit plus the time to the next check (its interval
    plus one mc-autogrind period). After the end, canStart decides."""
    interval = max(1, BILLING_CHECK_MIN) * 60_000 if interval_ms is None else interval_ms
    margin = DEFAULT_TTL * 1000 + interval + 5 * 60_000
    return bool(info.get("graceEndMs") and 0 < info["graceEndMs"] - now_ms <= margin)


def is_usage_depleted_error(text: str | None) -> bool:
    """True when `boat new` or Boat CLI output indicates billing credits are exhausted (`usage_depleted`)."""
    return bool(text and USAGE_DEPLETED_RE.search(_clean(str(text))))


def boat_new_billing_refusal(err: str | None, boat_bin: str | None = None) -> tuple[bool, dict | None]:
    """(True, billing) when a failed `boat new` was refused because Boat has no paid time left (card
    boat-out-of-hours-rig-fallback). The text decides first; any other text asks `boat billing`, because the CLI can
    print a message without the error code. billing is None when Boat gives no answer."""
    billing = fetch_boat_billing(boat_bin)
    return bool(is_usage_depleted_error(err) or (billing or {}).get("depleted")), billing


BOAT_LIVE_STATES = frozenset({"provisioning", "provisioned", "cloning", "ready", "idle", "running"})


def boat_sandbox_state(sandbox_id: str, boat_bin: str | None = None, timeout: int = 20) -> str | None:
    """State word of one sandbox from `boat info`, or None when Boat gives no answer."""
    try:
        r = subprocess.run([boat_bin or BOAT_BIN, "info", sandbox_id, "--json"], capture_output=True, text=True,
                           timeout=timeout)
        d = json.loads(r.stdout) if r.returncode == 0 else {}
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    sb = d.get("sandbox") if isinstance(d, dict) else None
    return (str(sb.get("state") or "").strip().lower() or None) if isinstance(sb, dict) else None


def stopped_for_billing(sandbox_id: str, boat_bin: str | None = None, tries: int = 3, wait_s: float = 10) -> dict | None:
    """The billing status when Boat stopped this sandbox because the paid time ran out, else None: Boat accepts no new
    sandbox for billing AND this sandbox is not live any more. Both are read again, because one answer can fail or come
    before the other changes. A live sandbox on an account that can start sandboxes is a clear "no" at once."""
    for n in range(tries):
        billing, state = fetch_boat_billing(boat_bin) or {}, boat_sandbox_state(sandbox_id, boat_bin)
        live = state in BOAT_LIVE_STATES
        if billing.get("depleted") and state and not live:
            return billing
        if billing.get("canStart") is True and live:
            return None
        if n + 1 < tries:
            time.sleep(wait_s)
    return None


def handle_boat_depleted(
    path: str | None = None,
    *,
    billing: dict | None = None,
    boat_bin: str | None = None,
    now_ms: int | None = None,
    why: str | None = None,
    fetch: bool = True,
) -> tuple[bool, int]:
    """Write `auto-boat-depleted` into boat.off until the next billing cycle (or fallback window).
    Returns (alerted, until_ms)."""
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    info = billing if billing is not None else (fetch_boat_billing(boat_bin) if fetch else None)
    period_end = (info or {}).get("periodEnd") if isinstance(info, dict) else None
    period_end_ms = (info or {}).get("periodEndMs") if isinstance(info, dict) else None
    until_ms = (
        int(period_end_ms)
        if isinstance(period_end_ms, int) and period_end_ms > now
        else now + BILLING_DEFAULT_PAUSE_H * 3600_000
    )
    detail = (why or "").strip()
    reason = f"usage_depleted until {period_end or 'next billing cycle'}" + (f" ({detail})" if detail else "")
    alerted = write_auto_boat_off(AUTO_BILLING_TOKEN, until_ms, reason, path=path, now_ms=now)
    return alerted, until_ms


def _read_billing_cache(state_path: str) -> dict:
    try:
        with open(state_path, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


def _write_billing_cache(state_path: str, data: dict) -> None:
    try:
        os.makedirs(os.path.dirname(state_path), exist_ok=True)
        tmp = f"{state_path}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=1, sort_keys=True)
        os.replace(tmp, state_path)
    except OSError:
        pass


def sync_boat_billing(
    now_ms: int | None = None,
    *,
    off_flag: str | None = None,
    state_path: str | None = None,
    fetcher=None,
    boat_bin: str | None = None,
    check_interval_ms: int | None = None,
    dry_run: bool = False,
) -> dict:
    """Throttled reconciliation between `boat billing --json` and `boat.off` (card fm-spawn-rig-default-mac-overflow).

    - Never overwrites or removes a manual `boat.off` flag.
    - When `boat billing` reports `usage_depleted` (`canStart: false`), writes `auto-boat-depleted <periodEndMs>`
      so jobs default to `omarchy-rig` until the next billing cycle.
    - When `boat billing` reports `canStart: true` again (or `until_ms` passes without depletion), clears
      `auto-boat-depleted` automatically so Boat resumes.
    """
    now = int(time.time() * 1000) if now_ms is None else int(now_ms)
    flag_path = off_flag or BOAT_OFF_FLAG
    cache_path = state_path or BILLING_STATE
    interval = int(check_interval_ms) if check_interval_ms is not None else max(1, BILLING_CHECK_MIN) * 60_000
    words = _read_flag(flag_path)
    prev = _auto_flag(words)
    if words is not None and prev is None:
        return {"action": "manual_flag", "flag": flag_path}
    cache = _read_billing_cache(cache_path)
    checked_ms = int(cache.get("checkedMs") or 0)
    if checked_ms > now:  # a check time in the future (a clock or test error) must not stop the checks until then
        checked_ms = 0
    expired_billing = bool(prev and prev[0] == AUTO_BILLING_TOKEN and now >= prev[1])
    due = (expired_billing and checked_ms < prev[1]) or (now - checked_ms >= interval)
    if not due:
        return {"action": "cached", "billing": cache.get("billing"), "checkedMs": checked_ms}
    if dry_run:
        return {"action": "due", "expired": expired_billing, "checkedMs": checked_ms}
    try:
        info = fetcher() if fetcher is not None else fetch_boat_billing(boat_bin)
    except Exception:
        info = None
    # After a failed read the next mc-autogrind run (5 minutes) asks again, not the next interval.
    _write_billing_cache(cache_path, {"checkedMs": now if info else now - max(0, interval - 5 * 60_000), "billing": info})
    if info is None:
        if expired_billing:
            cleared = clear_auto_boat_off(now, flag_path, billing_ok=None)
            return {"action": "cleared_expired" if cleared else "fetch_failed", "cleared": cleared}
        return {"action": "fetch_failed"}
    # A stopped job loses the work it did not push, so Boat closes for new jobs before the grace period ends.
    ending = grace_ending(info, now, interval)
    if info.get("depleted") or ending:
        alerted, until_ms = handle_boat_depleted(
            flag_path, billing=info, now_ms=now, fetch=False,
            why=f"grace period ends {info.get('graceEnd')}" if ending else None)
        return {
            "action": "paused",
            "alert": alerted,
            "untilMs": until_ms,
            "periodEnd": info.get("periodEnd"),
            "billing": info,
        }
    if info.get("canStart") is True:
        cleared = None
        if prev and prev[0] == AUTO_BILLING_TOKEN:
            cleared = clear_auto_boat_off(now, flag_path, billing_ok=True)
        return {"action": "cleared" if cleared else "ok", "cleared": cleared, "billing": info}
    return {"action": "blocked_other", "billing": info}

# ---------------------------------------------------------------- Boat Claude lane (card boat-claude-login-bundle)
# Owner 2026-11-22 (https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001035993088): Claude on
# Boat with a SEPARATE Anthropic grant, the isolated OMP profile `boat-anthropic` (never the rig's main agent.db).
# Refresh-token rotation: many sandboxes that each hold the refresh token would rotate it and log each other out. So the
# rig is the only refresher: a sandbox gets the access token only (refresh = ""), and the rig refreshes the profile under
# a lock when the access token would expire before the sandbox TTL ends (+ margin). OMP refreshes only near expiry, so a
# sandbox never tries to refresh during its TTL.
BOAT_CLAUDE_PROFILE = os.environ.get("MC_BOAT_CLAUDE_PROFILE") or "boat-anthropic"
BOAT_CLAUDE_LANE = os.path.join(STATE, "boat-claude-lane.json")  # {"pausedUntilMs", "why", "atMs"}
CLAUDE_MARGIN_MS = 30 * 60_000
CLAUDE_PAUSE_MIN = 60
CLAUDE_REFRESH_WAIT_MIN = 15


class ClaudeLoginError(RuntimeError):
    """The profile has no login that can give a Claude bundle (none stored, expired, or its refresh failed)."""


class ClaudeModelRefusedError(ClaudeLoginError):
    """A login of the profile works but has no access to the model of the job, and no other login can take the job now."""


class ClaudeRefreshBusyError(RuntimeError):
    """Raised when a Claude token refresh is needed while another Boat Claude sandbox still uses the active token."""
# Claude limit text as OMP prints it (only on a fast exit, like the Antigravity banner).
CLAUDE_QUOTA_RE = re.compile(r"(?im)^[^\w\n]*(.*(?:usage limit|rate_limit_error|limit reached|hit your limit|"
                             r"429 [^\n]*(?:rate|limit|quota))[^\n]*)")


def is_claude_model(model: str | None) -> bool:
    return str(model or "").startswith("anthropic/")


# Card boat-claude-two-accounts (owner 2026-11-29, https://discord.com/channels/1450000000033554432/1450000000054525952/
# 1450000001228931072): the profile may hold several Anthropic logins. Each sandbox gets ONE of them (access token
# only). Starts spread across the accounts (fewest live sandboxes first), an account the profile's usage report shows
# as used up is skipped, and a refresh touches only an account no live sandbox uses. Reasons and logs name an account
# only by its label "#N" (position in `omp auth export` order) or its key (hash of the account id), never by email.
class ClaudeAccountsLimitedError(RuntimeError):
    """Every Anthropic account of the profile is used up. until_ms = the earliest reset."""

    def __init__(self, msg: str, until_ms: int):
        super().__init__(msg)
        self.until_ms = int(until_ms)


def claude_account_key(ident: str) -> str:
    """Stable, email-free key of one Anthropic login from its account id (else email)."""
    import hashlib

    return "acct-" + hashlib.sha256(str(ident).encode("utf-8")).hexdigest()[:10]


def claude_accounts_from_export(export_text: str) -> tuple[list[dict] | None, str]:
    """(accounts, why) for every anthropic credential of `omp auth export` JSON, in export (stored) order. Each:
    key, label "#N", n, email, accountId, expires (None = invalid), oauth (an OAuth login with an access token),
    version, cred. accounts None = the export is not JSON."""
    try:
        d = json.loads(export_text or "")
        creds = [c for c in d.get("credentials") or [] if isinstance(c, dict) and c.get("provider") == "anthropic"]
    except Exception:
        return None, "export is not JSON"
    out: list[dict] = []
    seen: set[str] = set()
    for n, c in enumerate(creds, 1):
        cred = c.get("credential") if isinstance(c.get("credential"), dict) else {}
        org = str(cred.get("orgId") or "")
        ident = cred.get("accountId") or cred.get("email") or f"#{n}"
        key = claude_account_key(f"{ident}|{org}" if org else str(ident))  # one person, two orgs = two logins
        if key in seen:  # two logins without any identity: keep them apart
            key = f"{key}-{n}"
        seen.add(key)
        try:
            expires: int | None = int(cred.get("expires") or 0)
        except (TypeError, ValueError):
            expires = None
        out.append({"key": key, "label": f"#{n}", "n": n, "email": str(cred.get("email") or ""),
                    "accountId": str(cred.get("accountId") or ""), "orgId": org, "expires": expires,
                    "oauth": cred.get("type") == "oauth" and bool(cred.get("access")),
                    "version": d.get("version", 1), "cred": cred})
    return out, f"{len(out)} anthropic credential(s)"


def plan_claude_account(accounts: list[dict], now_ms: int, need_ms: int, used_up: dict | None = None,
                        live: dict | None = None, skip=None) -> tuple[str, dict | None, str, int]:
    """(kind, account, why, until_ms) for the next Boat Claude sandbox. First match wins:
    "none"    no OAuth login with a valid expires, or every login left is in skip (why says which);
    "limited" every login left is used up (used_up: {key: reset ms or 0}); until_ms = earliest known reset, else 0;
    "use"     a not-used-up login with need_ms of token life: fewest live sandboxes, then the lower label;
    "refresh" the first not-used-up login (label order) whose token is short and that no live sandbox uses (a
              refresh revokes only that login's old access token);
    "busy"    every not-used-up login is short and in use.
    live: {key: live sandbox count}; key None = live sandboxes with no recorded account (legacy ledger rows): they
    count as using every login, so they block every refresh. skip: keys left out (their refresh failed this start)."""
    used_up, live, skip = used_up or {}, live or {}, skip or ()
    if not accounts:
        return "none", None, "profile has 0 anthropic credentials", 0
    oauth = [a for a in accounts if a["oauth"]]
    if not oauth:
        return "none", None, "anthropic credential is not an OAuth login", 0
    oauth = [a for a in oauth if a["expires"] is not None]
    if not oauth:
        return "none", None, "anthropic credential has invalid expires", 0
    left = [a for a in oauth if a["key"] not in skip]
    if not left:
        return "none", None, f"no Anthropic account left to try ({len(oauth)} skipped)", 0
    free = [a for a in left if a["key"] not in used_up]
    if not free:
        resets = [int(used_up[a["key"]] or 0) for a in left if int(used_up[a["key"]] or 0) > now_ms]
        return ("limited", None, f"every Anthropic account of the profile is used up ({len(left)})",
                min(resets) if resets else 0)
    ok = [a for a in free if a["expires"] - now_ms >= need_ms]
    if ok:
        a = min(ok, key=lambda x: (int(live.get(x["key"]) or 0), x["n"]))
        return "use", a, f"ok (account {a['label']}, {(a['expires'] - now_ms) // 60_000} min left)", 0
    legacy = int(live.get(None) or 0)
    for a in free:
        if not legacy and not int(live.get(a["key"]) or 0):
            left = max(0, a["expires"] - now_ms)
            return ("refresh", a, f"refresh needed (account {a['label']}: {left // 60_000} min left, "
                    f"want {need_ms // 60_000})", 0)
    n = sum(int(v or 0) for v in live.values())
    return "busy", None, f"refresh needed but {n} Boat Claude sandbox(es) still use the token; waiting for them to end", 0


def _claude_bundle_bytes(acct: dict) -> bytes:
    cred = dict(acct["cred"])
    cred["refresh"] = ""  # the rig is the only refresher
    return json.dumps({"version": acct.get("version", 1),
                       "credentials": [{"provider": "anthropic", "credential": cred}]}).encode("utf-8")


def claude_bundle_from_export(export_text: str, now_ms: int, min_valid_ms: int, used_up: dict | None = None,
                              live: dict | None = None) -> tuple[bytes | None, str]:
    """(bundle, why). From `omp auth export` JSON pick ONE anthropic OAuth credential (plan_claude_account), drop its
    refresh token, and require at least min_valid_ms of access-token life. bundle None = refresh needed, busy, every
    account used up or a bad profile (why says)."""
    accounts, why = claude_accounts_from_export(export_text)
    if accounts is None:
        return None, why
    kind, acct, why, _ = plan_claude_account(accounts, now_ms, min_valid_ms, used_up, live)
    if kind != "use" or acct is None:
        return None, why
    return _claude_bundle_bytes(acct), why


def _claude_ledger_rows(ledger: str | None) -> list[tuple[str, dict]]:
    """(sandbox, event) for each well-formed ledger row, in file order."""
    try:
        with open(ledger or BOAT_LEDGER, encoding="utf-8") as f:
            lines = f.readlines()
    except FileNotFoundError:
        return []
    except OSError as e:
        raise RuntimeError(f"cannot read Boat sandbox ledger: {type(e).__name__}") from e
    rows = []
    for ln in lines:
        try:
            e = json.loads(ln)
        except Exception:
            continue
        if isinstance(e, dict) and isinstance(e.get("sandbox"), str) and e.get("sandbox"):
            rows.append((e["sandbox"], e))
    return rows


def _live_claude_rows(now_ms: int, ledger: str | None, exclude: str | None) -> dict[str, str | None]:
    """{sandbox: account key or None} for Boat Claude sandboxes holding an active Claude access token."""
    active: dict[str, tuple[int, int, str | None]] = {}
    stopped: set[str] = set()
    for sid, e in _claude_ledger_rows(ledger):
        ev = e.get("event")
        if ev == "claude-token" or (
            ev == "started" and is_claude_model(e.get("model")) and not e.get("claudeTokenPending")
        ):
            try:
                ts = int(e.get("tsMs") or 0)
                ttl = max(1, int(e.get("ttl") or DEFAULT_TTL))
            except (TypeError, ValueError):
                ts, ttl = 0, DEFAULT_TTL
            acct = e.get("account") if ev == "claude-token" and isinstance(e.get("account"), str) else None
            active[sid] = (ts, ttl, acct)
        elif ev == "stopped":
            stopped.add(sid)
    return {s: acct for s, (ts, ttl, acct) in active.items()
            if s not in stopped and s != exclude and ts >= now_ms - (ttl * 1000 + CLAUDE_MARGIN_MS)}


def live_claude_sandboxes(now_ms: int, ledger: str | None = None, exclude: str | None = None) -> list[str]:
    """Boat Claude sandboxes holding an active Claude access token (ledger: `claude-token` event, or legacy `started`
    event with an anthropic model and no `claudeTokenPending` flag, with no `stopped` event, younger than its TTL + 30 min)."""
    return sorted(_live_claude_rows(now_ms, ledger, exclude))


def live_claude_by_account(now_ms: int, ledger: str | None = None, exclude: str | None = None) -> dict:
    """{account key: live sandbox count}; key None = live sandboxes with no recorded account (legacy rows)."""
    out: dict = {}
    for acct in _live_claude_rows(now_ms, ledger, exclude).values():
        out[acct] = out.get(acct, 0) + 1
    return out


def claude_sandbox_account(sandbox_id: str, ledger: str | None = None) -> str | None:
    """The account key the sandbox's last `claude-token` ledger event recorded, else None (legacy or unknown)."""
    acct = None
    try:
        for sid, e in _claude_ledger_rows(ledger):
            if sid == sandbox_id and e.get("event") == "claude-token":
                acct = e.get("account") if isinstance(e.get("account"), str) else None
    except RuntimeError:
        return None
    return acct


def claude_refresh_blocked(ttl_s: int, omp_bin: str | None = None, profile: str | None = None,
                           now_ms: int | None = None, run=subprocess.run, ledger: str | None = None) -> str | None:
    """Read-only pre-check before `boat new`: return the wait reason when every account needs a refresh and live Boat
    Claude sandboxes still hold those tokens, else None. Never refreshes and never reads usage."""
    import time

    omp_bin = omp_bin or os.environ.get("MC_BOAT_CLAUDE_OMP") or "omp"
    prof = profile or BOAT_CLAUDE_PROFILE
    need = int(ttl_s) * 1000 + CLAUDE_MARGIN_MS
    try:
        p = run([omp_bin, "--profile", prof, "auth", "export"], capture_output=True, text=True, timeout=60)
        if p.returncode != 0:
            return None
        now = int(time.time() * 1000) if now_ms is None else now_ms
        accounts, _ = claude_accounts_from_export(p.stdout)
        if not accounts:
            return None
        kind, _, why, _ = plan_claude_account(accounts, now, need, None, live_claude_by_account(now, ledger))
        return why if kind == "busy" else None
    except Exception:
        return None


def _append_claude_token_event(ledger_path: str, sandbox_id: str, now_ms: int, ttl_s: int,
                               account: str | None = None) -> None:
    os.makedirs(os.path.dirname(ledger_path) or ".", exist_ok=True)
    ev = {"tsMs": now_ms, "event": "claude-token", "sandbox": sandbox_id, "ttl": int(ttl_s)}
    if account:
        ev["account"] = account
    with open(ledger_path, "a", encoding="utf-8") as f:
        f.write(json.dumps(ev) + "\n")


_TOKEN_LIST_RE = re.compile(r"^\s*(\d+)\.\s+(.+?)(?:\s+\(.*\))?\s*$")


def _claude_account_index(acct: dict, omp_bin: str, prof: str, run) -> int:
    """acct's 1-based `omp token anthropic --account` index. `--list` prints "N. <email or accountId> (<org>)" in
    stored order; line N must show acct's identity and N must equal its export position, else this fails closed.
    The listing holds emails: it is parsed here and never logged."""
    p = run([omp_bin, "--profile", prof, "token", "anthropic", "--list"], capture_output=True, text=True, timeout=60)
    if p.returncode != 0:
        raise RuntimeError(f"omp token --list failed for profile {prof} (rc={p.returncode})")
    idents = {x.lower() for x in (acct.get("email"), acct.get("accountId")) if x}
    hits = [int(m.group(1)) for m in (_TOKEN_LIST_RE.match(ln) for ln in (p.stdout or "").splitlines())
            if m and m.group(2).strip().lower() in idents]
    if hits != [acct["n"]]:
        raise RuntimeError(f"account {acct['label']} not found at its position in `omp token anthropic --list`")
    return acct["n"]


def _claude_report_state(r: dict, fable: bool) -> tuple[bool, bool, int | None]:
    """(informative, usable, reset ms) of one anthropic `omp usage --json` report. Same rules as claude_pool_state():
    the Fable meter counts only for a Fable model; usable = has a limit, none exhausted, no limitReached flag; an
    unusable account unblocks when ALL its exhausted limits reset (reset = the latest of them, None if unknown)."""
    limits = [lim for lim in (r.get("limits") or []) if isinstance(lim, dict)
              and (fable or "fable" not in str(lim.get("label") or "").lower())]
    bad = [lim for lim in limits if lim.get("status") == "exhausted"]
    reached = bool((r.get("metadata") or {}).get("limitReached"))
    informative = bool(limits) or reached
    if limits and not bad and not reached:
        return informative, True, None
    resets = [int(t) for lim in bad for t in [(lim.get("window") or {}).get("resetsAt")]
              if isinstance(t, (int, float)) and not isinstance(t, bool) and t > 0]
    return informative, False, (max(resets) if resets else None)


def claude_usage_read_unsafe(accounts: list[dict], now_ms: int, live: dict) -> bool:
    """True when `omp usage` could revoke a token a live sandbox holds: `omp usage` refreshes an expired access token
    and a refresh revokes the old one. Unsafe when a login near expiry (< CLAUDE_MARGIN_MS) is used by a live Boat
    Claude sandbox, or when any login is near expiry and a live sandbox has no recorded account (legacy rows).
    An unused near-expiry login (e.g. a used-up account nobody refreshes) does not block the read."""
    short = {a["key"] for a in accounts if a.get("expires") is None or a["expires"] - now_ms < CLAUDE_MARGIN_MS}
    if not short:
        return False
    return bool(live.get(None)) or any(live.get(k) for k in short)


def _claude_used_up_from_report(usage_json: str, accounts: list[dict], model: str) -> dict[str, int]:
    """{key: reset ms or 0} of used-up logins in one `omp usage -p anthropic --json` output (not redacted: matched by
    exact accountId + orgId, or by an accountId only one login has; parsed in memory, never logged). A report with no
    single matching login changes nothing."""
    by_pair = {(a["accountId"], a.get("orgId", "")): a["key"] for a in accounts if a.get("accountId")}
    ids = [a["accountId"] for a in accounts if a.get("accountId")]
    by_id = {a["accountId"]: a["key"] for a in accounts if a.get("accountId") and ids.count(a["accountId"]) == 1}
    fable = "fable" in (model or "").lower()
    out: dict[str, int] = {}
    for r in json.loads(usage_json or "{}").get("reports") or []:
        if not isinstance(r, dict) or r.get("provider") != "anthropic":
            continue
        md = r.get("metadata") or {}
        aid, oid = str(md.get("accountId") or ""), str(md.get("orgId") or "")
        key = by_pair.get((aid, oid)) if oid else None
        key = key or by_id.get(aid)
        if not key:
            continue
        informative, usable, reset = _claude_report_state(r, fable)
        if informative and not usable:
            out[key] = int(reset or 0)
    return out


def _claude_used_up(accounts: list[dict], model: str, omp_bin: str, prof: str, now_ms: int, run,
                    live: dict) -> dict[str, int]:
    """Used-up logins ({key: reset ms or 0}) from a fresh `omp usage` read. Best effort: {} with fewer than 2 logins,
    when the read is unsafe (claude_usage_read_unsafe) or when it fails. Caller holds the refresh lock."""
    try:
        oauth = [a for a in accounts if a["oauth"] and a["expires"] is not None]
        if len(oauth) < 2:
            return {}  # one login: nothing to choose; the lane pause and usage recheck handle its limit
        if claude_usage_read_unsafe(oauth, now_ms, live):
            return {}
        u = run([omp_bin, "--profile", prof, "usage", "-p", "anthropic", "--json"],
                capture_output=True, text=True, timeout=30, cwd="/tmp")
        if u.returncode != 0:
            return {}
        return _claude_used_up_from_report(u.stdout, oauth, model)
    except Exception:  # noqa: BLE001  a usage read never blocks a start; no secret text leaves here
        return {}


def claude_profile_used_up(model: str = "", omp_bin: str | None = None, profile: str | None = None,
                           now_ms: int | None = None, run=subprocess.run,
                           ledger: str | None = None) -> tuple[dict[str, int], int] | None:
    """({key: reset ms or 0} of used-up logins, number of OAuth logins) for the boat-anthropic profile, read under the
    refresh lock, or None when the read is unsafe, fails or the profile has fewer than 2 logins. Never raises."""
    import fcntl
    import time

    omp_bin = omp_bin or os.environ.get("MC_BOAT_CLAUDE_OMP") or "omp"
    prof = profile or BOAT_CLAUDE_PROFILE
    now = int(time.time() * 1000) if now_ms is None else now_ms
    try:
        os.makedirs(STATE, exist_ok=True)
        with open(os.path.join(STATE, "boat-claude-refresh.lock"), "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            p = run([omp_bin, "--profile", prof, "auth", "export"], capture_output=True, text=True, timeout=60)
            if p.returncode != 0:
                return None
            accounts, _ = claude_accounts_from_export(p.stdout)
            oauth = [a for a in accounts or [] if a["oauth"] and a["expires"] is not None]
            live = live_claude_by_account(now, ledger)
            if len(oauth) < 2 or claude_usage_read_unsafe(oauth, now, live):
                return None
            u = run([omp_bin, "--profile", prof, "usage", "-p", "anthropic", "--json"],
                    capture_output=True, text=True, timeout=30, cwd="/tmp")
            if u.returncode != 0:
                return None
            return _claude_used_up_from_report(u.stdout, oauth, model), len(oauth)
    except Exception:  # noqa: BLE001
        return None


def build_claude_bundle(ttl_s: int, omp_bin: str | None = None, profile: str | None = None, now_ms: int | None = None,
                        run=subprocess.run, exclude_sandbox: str | None = None, ledger: str | None = None,
                        record_sandbox: str | None = None, model: str = "") -> bytes:
    """Access-token-only Claude bundle for ONE login of the boat-anthropic profile (plan_claude_account). The rig
    refreshes that login (one refresher, under a lock) when its token would expire before ttl_s + margin and no live
    sandbox uses it. Never reads or writes ~/.omp/agent/agent.db. When `record_sandbox` is set, appends a
    `claude-token` ledger event with the account key under the lock before returning, so concurrent starts never
    deadlock on pre-injection `started` rows and the next start sees the spread. Raises ClaudeRefreshBusyError when
    live sandboxes block every refresh, ClaudeAccountsLimitedError when every login is used up, or RuntimeError with a
    secret-free reason."""
    import fcntl
    import time

    omp_bin = omp_bin or os.environ.get("MC_BOAT_CLAUDE_OMP") or "omp"  # tests point this at a fake omp
    prof = profile or BOAT_CLAUDE_PROFILE
    need = int(ttl_s) * 1000 + CLAUDE_MARGIN_MS
    os.makedirs(STATE, exist_ok=True)
    with open(os.path.join(STATE, "boat-claude-refresh.lock"), "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        why = ""
        used_up: dict[str, int] | None = None
        refreshed: set[str] = set()
        failed: dict[str, str] = {}  # key -> reason: a login whose refresh failed is skipped for this start
        refused: dict[str, str] = {}  # key -> reason: a login without access to the model; another login may have it
        for _ in range(6):  # bounded: one export per plan step, one refresh per login
            p = run([omp_bin, "--profile", prof, "auth", "export"], capture_output=True, text=True, timeout=60)
            if p.returncode != 0:
                raise ClaudeLoginError(f"omp auth export failed for profile {prof} (rc={p.returncode})")
            now = int(time.time() * 1000) if now_ms is None else now_ms
            accounts, why = claude_accounts_from_export(p.stdout)
            if accounts is None:
                break
            no_access = refused_claude_accounts(model, now)
            refused = {a["key"]: f"account {a['label']} has no access to {_model_id(model)}" for a in accounts if a["key"] in no_access}
            live = live_claude_by_account(now, ledger, exclude_sandbox)
            if used_up is None:  # one usage read per start
                used_up = _claude_used_up(accounts, model, omp_bin, prof, now, run, live)
            kind, acct, why, until = plan_claude_account(accounts, now, need, used_up, live, skip={**failed, **refused})
            if kind == "use" and acct is not None:
                if record_sandbox:
                    _append_claude_token_event(ledger or BOAT_LEDGER, record_sandbox, now, int(ttl_s), acct["key"])
                return _claude_bundle_bytes(acct)
            if refused and kind != "refresh":  # not "used up" or "busy": the refused login still runs other models
                raise ClaudeModelRefusedError(f"no Claude bundle from profile {prof}: "
                                              + "; ".join([*refused.values(), *failed.values(), why]))
            if kind == "limited" and failed:  # a login whose refresh failed is a login problem, not a used-up pool
                raise ClaudeLoginError(f"no Claude bundle from profile {prof}: {'; '.join(failed.values())}")
            if kind == "limited":
                raise ClaudeAccountsLimitedError(f"no Claude bundle from profile {prof}: {why}", until)
            # Verified live 2026-11-22: a refresh REVOKES the old access token ("OAuth access token has been revoked"),
            # so the rig refreshes a login only when no Boat Claude sandbox still uses its current token.
            if kind == "busy":
                raise ClaudeRefreshBusyError(why)
            if kind != "refresh" or acct is None:
                break
            if acct["key"] in refreshed:  # refreshed, still short: skip it
                failed[acct["key"]] = f"account {acct['label']} still short after a refresh"
                continue
            refreshed.add(acct["key"])
            try:
                cmd = [omp_bin, "--profile", prof, "token", "anthropic"]
                if len(accounts) > 1:  # `--account N` is verified against `--list`; without it omp picks by rotation
                    cmd += ["--account", str(_claude_account_index(acct, omp_bin, prof, run))]
                r = run(cmd + ["--force-refresh"], capture_output=True, text=True, timeout=60)  # stdout = token: never printed
                if r.returncode != 0:
                    failed[acct["key"]] = f"Claude token refresh failed for account {acct['label']} (rc={r.returncode})"
            except (RuntimeError, subprocess.SubprocessError, OSError) as e:  # type name only: no command line
                failed[acct["key"]] = (str(e) if type(e) is RuntimeError  # our own reasons: label only, no email
                                       else f"Claude token refresh failed for account {acct['label']} ({type(e).__name__})")
        raise ClaudeLoginError(f"no Claude bundle from profile {prof}: {'; '.join(failed.values()) or why}")


def _filter_antigravity_export_json(raw_text: str) -> bytes:
    """Filter an `omp auth export` JSON document strictly to `antigravity-cli` credentials."""
    try:
        data = json.loads(raw_text)
    except (ValueError, TypeError) as e:
        raise RuntimeError(f"invalid Antigravity auth export JSON: {type(e).__name__}") from None
    if not isinstance(data, dict) or not isinstance(data.get("credentials"), list):
        raise RuntimeError("Antigravity auth export JSON missing credentials list")
    ag_creds = [
        c for c in data["credentials"]
        if isinstance(c, dict) and c.get("provider") == "antigravity-cli"
    ]
    if not ag_creds:
        raise RuntimeError("Antigravity auth export contains 0 antigravity-cli credentials")
    version = data.get("version")
    safe_ver = version if isinstance(version, int) and not isinstance(version, bool) else 1
    return json.dumps(
        {"version": safe_ver, "credentials": ag_creds},
        ensure_ascii=False,
    ).encode("utf-8")


def _agent_db_needs_portable_export(db_path: str, max_raw_schema: int = BOAT_ANTIGRAVITY_MAX_RAW_SCHEMA) -> bool:
    """True when `db_path` has auth_schema_version > max_raw_schema or encrypted (salted / non-JSON) credentials."""
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        cur = con.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "auth_schema_version" in tables:
            row = cur.execute("SELECT version FROM auth_schema_version WHERE id = 1").fetchone()
            if row and isinstance(row[0], int) and row[0] > max_raw_schema:
                return True
        if "auth_credentials" in tables:
            cols = {r[1] for r in cur.execute("PRAGMA table_info(auth_credentials)")}
            if "salt" in cols:
                return True
            if "data" in cols:
                for (prefix,) in cur.execute(
                    "SELECT substr(data, 1, 1) FROM auth_credentials WHERE provider = 'antigravity-cli'"
                ):
                    if prefix != "{":
                        return True
        return False
    finally:
        con.close()


def _agent_db_has_other_providers(db_path: str) -> bool:
    """True when `db_path` has any credential row whose provider is not `antigravity-cli`."""
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        cur = con.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "auth_credentials" not in tables:
            return False
        cols = {r[1] for r in cur.execute("PRAGMA table_info(auth_credentials)")}
        if "provider" not in cols:
            return False
        row = cur.execute(
            "SELECT 1 FROM auth_credentials WHERE provider != 'antigravity-cli' LIMIT 1"
        ).fetchone()
        return row is not None
    finally:
        con.close()


_STRICT_AG_TAR_ALLOWED = frozenset({
    ".omp/agent/agent.db",
    ".omp/agent/agent.db-wal",
    ".omp/agent/agent.db-shm",
    ".gemini/antigravity-cli/antigravity-oauth-token",
})


def prepare_antigravity_auth(
    auth_tar: str,
    *,
    omp_bin: str | None = None,
    run=subprocess.run,
    max_raw_schema: int = BOAT_ANTIGRAVITY_MAX_RAW_SCHEMA,
    strict_provider_only: bool = False,
) -> tuple[str, bytes]:
    """Return `("tar", bytes)` for a Boat-compatible v8 tarball (or raw test bytes), or `("json", bytes)` for
    portable `omp auth import -` JSON when `auth_tar` is JSON, carries a schema > 8 / encrypted `agent.db`, or
    (`strict_provider_only=True`) contains any non-`antigravity-cli` provider row or unexpected file."""
    if not os.path.isfile(auth_tar):
        raise RuntimeError(f"missing Boat Antigravity auth bundle: {auth_tar}")
    with open(auth_tar, "rb") as f:
        raw = f.read()
    if raw.lstrip().startswith(b"{"):
        try:
            raw_text = raw.decode("utf-8")
        except UnicodeDecodeError:
            raise RuntimeError("invalid Antigravity auth JSON encoding") from None
        return "json", _filter_antigravity_export_json(raw_text)
    with tempfile.TemporaryDirectory(prefix="mc-boat-ag-") as td:
        agent_dir = os.path.join(td, ".omp", "agent")
        db_path = os.path.join(agent_dir, "agent.db")
        has_extra_files = False
        try:
            with tarfile.open(auth_tar, "r:*") as tf:
                wanted = {
                    ".omp/agent/agent.db": "agent.db",
                    ".omp/agent/agent.db-wal": "agent.db-wal",
                    ".omp/agent/agent.db-shm": "agent.db-shm",
                }
                members = {}
                for m in tf.getmembers():
                    norm = os.path.normpath(m.name)
                    if m.isfile():
                        if norm in wanted:
                            members[norm] = m
                        elif strict_provider_only and norm not in _STRICT_AG_TAR_ALLOWED:
                            has_extra_files = True
                if ".omp/agent/agent.db" not in members:
                    return "tar", raw
                os.makedirs(agent_dir, mode=0o700, exist_ok=True)
                for norm, fname in wanted.items():
                    m = members.get(norm)
                    if m is None:
                        continue
                    src = tf.extractfile(m)
                    if src is None:
                        if norm == ".omp/agent/agent.db":
                            return "tar", raw
                        continue
                    dst = os.path.join(agent_dir, fname)
                    with open(dst, "wb") as out:
                        shutil.copyfileobj(src, out)
                    os.chmod(dst, 0o600)
        except (tarfile.TarError, EOFError):
            return "tar", raw
        try:
            schema_needs_export = _agent_db_needs_portable_export(db_path, max_raw_schema=max_raw_schema)
            strict_needs_export = (
                (not schema_needs_export)
                and strict_provider_only
                and (has_extra_files or _agent_db_has_other_providers(db_path))
            )
            needs_export = schema_needs_export or strict_needs_export
        except sqlite3.Error as e:
            raise RuntimeError(f"failed inspecting Antigravity auth bundle ({type(e).__name__})") from None
        if not needs_export:
            return "tar", raw
        export_why = (
            f"uses schema > {max_raw_schema}"
            if schema_needs_export
            else "contains non-Antigravity credentials/files (strict_provider_only)"
        )
        omp = omp_bin or os.environ.get("MC_BOAT_CLAUDE_OMP") or "omp"
        env = dict(os.environ)
        env["PI_CODING_AGENT_DIR"] = agent_dir
        try:
            p = run([omp, "auth", "export"], env=env, capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.SubprocessError) as e:
            raise RuntimeError(
                f"Antigravity auth bundle {export_why} and `omp auth export` failed ({type(e).__name__})"
            ) from None
        if p.returncode != 0:
            raise RuntimeError(
                f"Antigravity auth bundle {export_why} and `omp auth export` failed (rc={p.returncode})"
            )
        return "json", _filter_antigravity_export_json(p.stdout)


def classify_claude_quota(elapsed_s: float, output: str) -> str | None:
    """The Claude limit line when a Claude run exited fast on a usage/rate limit, else None."""
    if elapsed_s >= FAST_EXIT_S:
        return None
    m = None
    for m in CLAUDE_QUOTA_RE.finditer("\n".join(_clean(output).splitlines()[-40:])):
        pass
    return m.group(1).strip()[:160] if m else None


def pause_boat_claude(until_ms: int, why: str, now_ms: int, path: str | None = None) -> bool:
    """Pause only the Boat Claude lane. True when this is a new pause (alert once); False when one runs already."""
    import fcntl

    path = path or BOAT_CLAUDE_LANE
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                prev = json.load(open(path, encoding="utf-8")) or {}
            except Exception:
                prev = {}
            old = int(prev.get("pausedUntilMs") or 0)
            # recorded even when a longer pause wins (card fix-boat-refresh-wait-phantom-starts)
            waited = {"refreshWaitAtMs": now_ms} if why.startswith("refresh-wait:") else {}
            new = until_ms > old
            if not new and not waited:
                return False
            tmp = f"{path}.{os.getpid()}.tmp"
            # recheckMs (card lane-auto-group-switch) is kept: it throttles mc-autogrind's usage recheck
            keep = {k: prev[k] for k in ("recheckMs", "liftedMs", "refreshWaitAtMs") if prev.get(k)}
            st = {"pausedUntilMs": int(until_ms), "why": redact(why)[:200], "atMs": now_ms, **keep} if new else prev
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({**st, **waited}, f)
            os.replace(tmp, path)
            # A new pause soon after a usage lift (card lane-auto-group-switch) stays quiet: no alert every recheck.
            return new and old <= now_ms and now_ms - int(prev.get("liftedMs") or 0) >= CLAUDE_PAUSE_MIN // 4 * 60_000
    except OSError:
        return False


def boat_claude_open(now_ms: int, path: str | None = None) -> tuple[bool, str]:
    try:
        st = json.load(open(path or BOAT_CLAUDE_LANE, encoding="utf-8")) or {}
    except Exception:
        return True, "open"
    if now_ms < int(st.get("pausedUntilMs") or 0):
        return False, f"paused: {st.get('why', '')}"[:200]
    return True, "open"


def boat_claude_refresh_wait(now_ms: int, path: str | None = None, blocked=None) -> str | None:
    """Why no Boat job with a Claude model can start now because of a token refresh, else None (card
    fix-boat-refresh-wait-phantom-starts). Only after mc-boat-worker recorded a refresh wait (`refreshWaitAtMs`, which
    other pauses and lifts keep) does it ask the login again (the worker's own read-only pre-check), so a start never
    exits at once for the same reason, also after the pause time ran out. The record counts for one sandbox lifetime:
    by then every sandbox that blocked it ended."""
    try:
        st = json.load(open(path or BOAT_CLAUDE_LANE, encoding="utf-8")) or {}
        at_ms = int(st.get("refreshWaitAtMs") or 0)
    except Exception:
        return None
    if not at_ms or now_ms - at_ms > DEFAULT_TTL * 1000 + CLAUDE_MARGIN_MS:
        return None
    reason = (blocked or claude_refresh_blocked)(DEFAULT_TTL, now_ms=now_ms)
    return f"refresh-wait: {reason}" if reason else None


# Card boat-claude-login-zero-credentials (2026-12-27): both logins of the profile had expired, but the lane check read the
# rig's own Claude usage, so jobs still went to Boat, failed there and used up their retries.
LOGIN_MOVED = "login-moved"  # ledger event: the job left Boat because the profile has no working Claude login
BOAT_ONLY_WAIT = "⏳ Boat has no paid time left; this Boat-only card starts when Boat accepts new sandboxes"
# "usage_depleted" tells mc_mac that no rig hardware is needed, so a full rig can still use omarchy-mac.
BILLING_RIG_NEED = "Boat fallback: usage_depleted (Boat has no paid time left)"
BILLING_MOVED = "billing-moved"  # ledger event: the job left Boat because Boat has no paid time left


# Card boat-exit-at-start-1228: ledger event of a job that OMP ended seconds after its start on Boat, before any work.
START_MOVED = "start-moved"


def start_moved_state(model: str | None) -> str:
    """Counter file of the `start-moved` jobs in a row, one for Claude and one for Antigravity models."""
    return os.path.join(STATE, f"boat-start-moved-{'claude' if is_claude_model(model) else 'antigravity'}.json")


def moved_panes(ledger: str | None = None) -> set[tuple[str, str]]:
    """{(card, pane)} of the Boat jobs that left Boat through no fault of their own; their worker starts them again."""
    import mc_mac

    return {p for ev in (LOGIN_MOVED, BILLING_MOVED, START_MOVED) for p in mc_mac.ledger_panes(ev, ledger or BOAT_LEDGER)}


def all_moved_panes() -> set[tuple[str, str]]:
    """moved_panes() plus the Mac jobs that went back to the rig (card mac-worker-antigravity-license). Such a pane is no
    live job of its card: the job starts again in a new pane, or waits for that in the mc-spawn queue."""
    import mc_mac

    return mc_mac.ledger_panes() | moved_panes()


# {"untilMs", "why", "noLogin"}: its own file, because a longer quota pause in BOAT_CLAUDE_LANE would hide a login failure.
BOAT_LOGIN_FAILED = os.path.join(STATE, "boat-claude-login-failed.json")


def claude_login_rows(db: str) -> list[dict] | None:
    """[{"who": identity key, "ok": enabled, "expired": disabled by a failed refresh, "updated": epoch s}] of the
    Anthropic OAuth logins in an OMP agent.db. Metadata only: the `data` column is never read. None = no file or not
    readable."""
    if not os.path.isfile(db):
        return None
    try:
        con = sqlite3.connect(f"file:{urllib.parse.quote(db)}?mode=ro", uri=True, timeout=5)
        try:
            rows = con.execute("SELECT identity_key, disabled_cause, updated_at FROM auth_credentials "
                               "WHERE provider = 'anthropic' AND credential_type = 'oauth' ORDER BY id").fetchall()
        finally:
            con.close()
    except sqlite3.Error:
        return None
    return [{"who": str(who or ""), "ok": not cause, "updated": int(upd or 0),
             "expired": bool(re.search(r"refresh failed|invalid_grant|expired", str(cause or ""), re.I))}
            for who, cause, upd in rows]


def boat_claude_db() -> str:
    return os.path.join(HOME, ".omp", "profiles", BOAT_CLAUDE_PROFILE, "agent", "agent.db")


def _no_enabled_login() -> str | None:
    rows = claude_login_rows(boat_claude_db())
    if rows is None or any(r["ok"] for r in rows):
        return None
    return f"login: no working Claude login in profile {BOAT_CLAUDE_PROFILE} ({len(rows)} expired or disabled)"


def _login_failed(now_ms: int) -> dict:
    try:
        with open(BOAT_LOGIN_FAILED, encoding="utf-8") as f:
            st = json.load(f)
        return st if now_ms < int(st["untilMs"]) else {}
    except (OSError, ValueError, TypeError, KeyError):
        return {}


# Card boat-exit-at-start-1228 (2026-12-28): from 18:41 the API answered `404 not_found_error: model: claude-opus-...` to
# Boat's one enabled login for every Opus model, while Sonnet worked and `omp models` still listed Opus. Metadata cannot
# show that, so a refused start is the proof. {"refused"|"told": {"<account key>|<model id>": ms}}: no email, no token.
# Account "*" = every enabled login refused the model ("logins": hashes of these logins). NO_LOGIN_NOW = one refused it and
# the others are used up, busy or broken.
BOAT_MODEL_REFUSED = os.path.join(STATE, "boat-claude-model-refused.json")
NO_LOGIN_NOW = "busy"
# Card boat-404-recurs: with 60 min, a job lost its start on Boat every few hours. A new sign-in ends the hold at once.
MODEL_REFUSED_MS = 24 * 3600_000  # the hold of a refusal, and one alert in this time


def _model_id(model: str | None) -> str:
    return str(model or "").split("/", 1)[-1].split(":", 1)[0]


def claude_model_refused(elapsed_s: float, output: str, model: str) -> bool:
    """True when a Claude run ended at its start because the login has no access to the model of the job."""
    kind, text = start_error(output)
    return (elapsed_s < FAST_EXIT_S and is_claude_model(model) and kind == "not_found_error"
            and text.endswith(f"(model: {_model_id(model)})"))


def _model_refusals() -> dict[str, dict]:
    try:
        with open(BOAT_MODEL_REFUSED, encoding="utf-8") as f:
            st = json.load(f)
        return {**{part: {str(k): int(v) for k, v in st[part].items()} for part in ("refused", "told")},
                "logins": {str(k): [str(x) for x in v] for k, v in (st.get("logins") or {}).items()}}
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        return {"refused": {}, "told": {}, "logins": {}}


def refused_claude_accounts(model: str | None, now_ms: int) -> set[str]:
    """Keys of the logins that refused `model` less than MODEL_REFUSED_MS ago ("*" too), and NO_LOGIN_NOW for
    CLAUDE_PAUSE_MIN. After that, one start tries again."""
    end = f"|{_model_id(model)}"
    return {k[:-len(end)] for k, at in _model_refusals()["refused"].items() if k.endswith(end)
            and now_ms - at < (CLAUDE_PAUSE_MIN * 60_000 if k == NO_LOGIN_NOW + end else MODEL_REFUSED_MS)}


def _enabled_logins() -> list[str] | None:
    """Hashes of the enabled logins of the profile (metadata only), or None when it is not readable."""
    rows = claude_login_rows(boat_claude_db())
    return None if rows is None else [claude_account_key(r["who"]) for r in rows if r["ok"]]


def mark_claude_model_refused(account: str | None, model: str, now_ms: int) -> bool:
    """Record that this login has no access to `model`; when every enabled login refused it, also "*". True when the owner
    was not told in the last 24 hours."""
    import fcntl

    key = f"{account or 'unknown'}|{_model_id(model)}"
    os.makedirs(os.path.dirname(BOAT_MODEL_REFUSED), exist_ok=True)
    with open(BOAT_MODEL_REFUSED + ".lock", "w") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        st = _model_refusals()
        new = now_ms - st["told"].get(key, 0) >= MODEL_REFUSED_MS
        st["refused"][key] = now_ms
        if new:
            st["told"][key] = now_ms
        end, since = f"|{_model_id(model)}", now_ms - MODEL_REFUSED_MS
        n = sum(k.endswith(end) and at > since and k not in ("*" + end, NO_LOGIN_NOW + end) for k, at in st["refused"].items())
        logins = _enabled_logins()  # None = not readable: the next start asks the login export
        if logins is not None and n >= len(logins):
            st["refused"][f"*{end}"] = st["told"][f"*{end}"] = now_ms  # the alert for this login says it too
            st["logins"][f"*{end}"] = logins
        tmp = f"{BOAT_MODEL_REFUSED}.{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(st, f)
        os.replace(tmp, BOAT_MODEL_REFUSED)
    return new


def boat_claude_model_down(model: str | None, now_ms: int) -> str | None:
    """Why no login of the profile can run `model` now, else None. Decided when a start was refused, so a login that is
    disabled later never counts against the others. A new sign-in through claude-login-watch clears the record. A login
    that was added or replaced in another way ends "*": nobody tested it yet."""
    if not is_claude_model(model):
        return None
    keys = refused_claude_accounts(model, now_ms)
    if "*" in keys:
        tested, logins = _model_refusals()["logins"].get(f"*|{_model_id(model)}"), _enabled_logins()
        if tested is None or logins is None or set(logins) <= set(tested):
            return f"login: no Claude login on Boat has access to {_model_id(model)}"
    return f"login: no Claude login on Boat can run {_model_id(model)} now" if NO_LOGIN_NOW in keys else None


def boat_claude_login_down(now_ms: int | None = None, model: str | None = None) -> str | None:
    """Why a Boat job cannot get a Claude login now, else None: the profile holds no enabled login (this ends by itself
    after a sign-in), or every login failed in mc-boat-worker less than CLAUDE_PAUSE_MIN ago (mark_boat_login_failed), or
    (with `model`) no login has access to that model.
    A profile that cannot be read is no proof: the start goes on and mc-boat-worker decides."""
    why = _no_enabled_login()
    if why:
        return why
    now = int(time.time() * 1000) if now_ms is None else now_ms
    st = _login_failed(now)
    return str(st.get("why") or "login: failed") if st and not st.get("noLogin") else boat_claude_model_down(model, now)


def rig_without_login(env: str | None, why: str, model: str | None) -> tuple[str | None, str]:
    """mc-spawn's route with the login checked: no Boat env for a Claude job that would find no login there. (The lane
    pick already moved the job to another open model when there is one.)"""
    down = boat_claude_login_down(model=model) if env and is_claude_model(model) else None
    return (None, f"{why}; Boat has no Claude login ({down}) -> rig") if down else (env, why)


def mark_boat_login_failed(why: str, now_ms: int) -> bool:
    """Record a login failure of a Boat start. True when none was on record (alert once). A record for a profile
    without an enabled login (`noLogin`) ends with the next sign-in; any other one holds for CLAUDE_PAUSE_MIN."""
    new = not _login_failed(now_ms)
    os.makedirs(os.path.dirname(BOAT_LOGIN_FAILED), exist_ok=True)
    tmp = f"{BOAT_LOGIN_FAILED}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump({"untilMs": now_ms + CLAUDE_PAUSE_MIN * 60_000, "why": redact(why)[:200], "noLogin": bool(_no_enabled_login())}, f)
    os.replace(tmp, BOAT_LOGIN_FAILED)
    return new


def clear_boat_login_failed() -> None:
    for path in (BOAT_LOGIN_FAILED, BOAT_MODEL_REFUSED):
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass


# Card lane-auto-group-switch (owner 2026-11-26, https://discord.com/channels/1450000000033554432/1450000000054525952/
# 1450000001140850688): the Boat Claude lane pauses only while every Anthropic account of its profile is used up. A
# sandbox's fast limit exit (also a short 429) still pauses the lane at once; mc-autogrind then re-reads the profile's
# real usage (`omp --profile boat-anthropic usage`) and lifts a pause that no exhausted account supports.
def claude_pool_state(doc: dict | None, model: str = "") -> tuple[int, int, int | None] | None:
    """(usable accounts, accounts, earliest reset ms) from `omp usage -p anthropic --json --redact`, or None when the
    report says nothing about quota. Same rules as self-healing-harness claude-quota-failover pool_state(): the Fable
    meter counts only for a Fable model; an account is usable when it has a limit for the model, none exhausted, and no
    limitReached flag; an unusable account unblocks when ALL its exhausted limits reset."""
    reports = [r for r in (doc or {}).get("reports") or [] if isinstance(r, dict) and r.get("provider") == "anthropic"]
    if not reports:
        return None
    fable = "fable" in (model or "").lower()
    usable, earliest, informative = 0, None, False
    for r in reports:
        inf, ok, reset = _claude_report_state(r, fable)
        informative = informative or inf
        if ok:
            usable += 1
        elif reset:
            earliest = reset if earliest is None else min(earliest, reset)
    if not informative:
        return None
    return usable, len(reports) + len((doc or {}).get("disabledCredentials") or []), earliest


def boat_claude_usage(model: str = "", omp_bin: str | None = None, profile: str | None = None,
                      now_ms: int | None = None, run=subprocess.run, ledger: str | None = None):
    """(claude_pool_state() of the boat-anthropic profile, "ok"), or (None, why). Never raises.
    Verified live 2026-11-26: `omp usage` refreshes an expired access token, and a refresh revokes the old token (see
    build_claude_bundle). So it runs under the bundle builder's refresh lock and is skipped while a login that is near
    expiry is still used by a Boat Claude sandbox (claude_usage_read_unsafe)."""
    import fcntl
    import time

    omp_bin = omp_bin or os.environ.get("MC_BOAT_CLAUDE_OMP") or "omp"
    prof = profile or BOAT_CLAUDE_PROFILE
    now = int(time.time() * 1000) if now_ms is None else now_ms
    try:
        os.makedirs(STATE, exist_ok=True)
        with open(os.path.join(STATE, "boat-claude-refresh.lock"), "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            p = run([omp_bin, "--profile", prof, "auth", "export"], capture_output=True, text=True, timeout=60)
            if p.returncode != 0:
                return None, f"omp auth export failed for profile {prof} (rc={p.returncode})"
            accounts, _ = claude_accounts_from_export(p.stdout)
            if claude_usage_read_unsafe(accounts or [], now, live_claude_by_account(now, ledger)):
                return None, "token near expiry while a Boat Claude sandbox uses it (a usage read would refresh it)"
            u = run([omp_bin, "--profile", prof, "usage", "-p", "anthropic", "--json", "--redact"],
                    capture_output=True, text=True, timeout=30, cwd="/tmp")  # holds the refresh lock: keep short
            if u.returncode != 0:
                return None, f"omp usage failed for profile {prof} (rc={u.returncode})"
            st = claude_pool_state(json.loads(u.stdout or "{}"), model)
            return (st, "ok") if st else (None, "usage report has no Claude limits")
    except Exception as e:  # noqa: BLE001  never stop a run; no secret text in the reason
        return None, f"usage read failed: {type(e).__name__}"


def boat_claude_unpause(now_ms: int, why: str, path: str | None = None, seen: dict | None = None) -> bool:
    """Lift the Boat Claude lane pause (usage shows a usable account). True when a running pause was removed.
    `seen` = the lane state read before the usage call: a pause written meanwhile (other atMs/pausedUntilMs, e.g. a
    worker's fresh limit) stays. recheckMs stays, so a pause right after a lift is not rechecked on the next run."""
    import fcntl

    path = path or BOAT_CLAUDE_LANE
    try:
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                old = json.load(open(path, encoding="utf-8")) or {}
            except Exception:
                old = {}
            if int(old.get("pausedUntilMs") or 0) <= now_ms:
                return False
            if seen is not None and any(int(old.get(k) or 0) != int(seen.get(k) or 0)
                                        for k in ("pausedUntilMs", "atMs")):
                return False
            keep = {k: old[k] for k in ("recheckMs", "refreshWaitAtMs") if old.get(k)}
            tmp = f"{path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump({"pausedUntilMs": 0, "why": redact(why)[:200], "atMs": now_ms, "liftedMs": now_ms, **keep}, f)
            os.replace(tmp, path)
            return True
    except OSError:
        return False


def boat_claude_mark_recheck(now_ms: int, path: str | None = None) -> None:
    """Record a usage recheck time in the lane file (throttle), keeping the pause as it is."""
    import fcntl

    path = path or BOAT_CLAUDE_LANE
    try:
        with open(path + ".lock", "w") as lk:
            fcntl.flock(lk, fcntl.LOCK_EX)
            try:
                st = json.load(open(path, encoding="utf-8")) or {}
            except Exception:
                st = {}
            st["recheckMs"] = now_ms
            tmp = f"{path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(st, f)
            os.replace(tmp, path)
    except OSError:
        pass
# ---------------------------------------------------------------------------
# Card boat-auto-readiness: Scoped reverse `mc` bridge for Boat.dev sandboxes
# ---------------------------------------------------------------------------

MC_BRIDGE_READ_CMDS: frozenset[str] = frozenset(
    {"board", "claims", "find", "get", "needs", "tags", "why", "help", "-h", "--help"}
)
MC_BRIDGE_CARD_WRITE_CMDS: frozenset[str] = frozenset(
    {"beat", "status", "claim", "release", "receipt", "field"}
)
MC_BRIDGE_RESEARCH_WRITE_CMDS: frozenset[str] = frozenset(
    {"beat", "status", "receipt"}
)
MC_BRIDGE_ALLOWED_FIELDS: frozenset[str] = frozenset({"l", "coord"})
MC_BRIDGE_BLOCKED_CLAIM_PREFIXES: tuple[str, ...] = ("deploy:", "service:")
MC_BRIDGE_ADD_FOUND_KINDS: tuple[str, ...] = (
    "owner-gate", "destructive", "claimed", "too-large", "other-repo"
)
MC_BRIDGE_ADD_BLOCKED_FLAGS: frozenset[str] = frozenset({"--risk", "--q", "--src", "--action"})
MC_BRIDGE_FALSY: frozenset[str] = frozenset({"0", "false", "no", "off"})

MC_BRIDGE_MAX_BODY_BYTES = 65_536
MC_BRIDGE_MAX_ARGS = 64
MC_BRIDGE_MAX_ARG_LEN = 16_384
MC_BRIDGE_MAX_OUTPUT_BYTES = 131_072
MC_BRIDGE_MAX_CONCURRENCY = 4
MC_BRIDGE_MAX_ADDS = 5
MC_BRIDGE_TIMEOUT_S = 30
MC_BRIDGE_RECEIPT_TIMEOUT_S = 60
MC_BRIDGE_SHIM_TIMEOUT_S = 75
MC_BRIDGE_SOCKET_TIMEOUT_S = 10

_GH_PR_URL_RE = re.compile(r"https://github\.com/[^\s/]+/[^\s/]+/pull/\d+")
_WHY_NOT_FIXED_RE = re.compile(r"\s*([a-z-]+)\s*:\s*(.{10,})", re.S)
_SAFE_CARD_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_EVIDENCE_ABS_PATH_RE = re.compile(r"(?<![A-Za-z0-9_.:/~-])/")
_EVIDENCE_TILDE_PATH_RE = re.compile(r"(?<![A-Za-z0-9_.:/~-])~(?:/|$|\s)")
_MC_RECEIPT_VALUE_FLAGS = frozenset({
    "--evidence", "--verified", "--q", "--src", "--blocked-by",
    "--flow", "--followup", "--until", "--window",
    "--usage", "--review-rounds", "--ci-first-pass",  # card safo-outcome-log-routing
    "--reviewer-model", "--needs-rig",
})
_MC_RECEIPT_BOOL_FLAGS = frozenset({"--decisions-none", "--no-time-gate"})
_MC_RECEIPT_OUT_PATH_RE = re.compile(r"->\s+(\S+\.json)\s*$")


def _evidence_has_local_path(val: str) -> bool:
    """Return True when a bridged --evidence value looks like a host filesystem path."""
    low = val.lower()
    if "file://" in low or ".." in val or "\\" in val:
        return True
    if _EVIDENCE_TILDE_PATH_RE.search(val):
        return True
    if _EVIDENCE_ABS_PATH_RE.search(val):
        return True
    return False


def bridge_disabled(env: dict[str, str] | None = None, flag_path: str | None = None) -> tuple[bool, str]:
    """Return (True, reason) when the reverse mc bridge is disabled by kill-switch file or env."""
    fp = flag_path or BOAT_BRIDGE_OFF_FLAG
    if os.path.exists(fp):
        return True, f"kill switch present ({fp})"
    src = os.environ if env is None else env
    raw = str(src.get("MC_BOAT_MC_BRIDGE", "")).strip().lower()
    if raw in MC_BRIDGE_FALSY:
        return True, f"MC_BOAT_MC_BRIDGE={raw}"
    return False, ""


def build_boat_forward_cmd(
    sandbox_id: str,
    local_port: int,
    remote_port: int | None = None,
    *,
    boat_bin: str = BOAT_BIN,
) -> list[str]:
    """Build `boat forward --no-update --reverse` command with [OPTIONS] before [ID]."""
    rport = local_port if remote_port is None else remote_port
    return [
        boat_bin,
        "forward",
        "--no-update",
        "--reverse",
        "--local",
        str(int(local_port)),
        "--remote",
        str(int(rport)),
        "--bind",
        "127.0.0.1",
        sandbox_id,
    ]


def _check_needs_rig(argv: list[str]) -> tuple[bool, str]:
    """Refuse a blocked receipt whose summary names the rig and that does not answer `--needs-rig`."""
    if len(argv) < 3 or argv[2] != "blocked" or "--needs-rig" in argv:
        return True, ""
    summary = McBridgeServer._parse_receipt_argv_fallback(argv)["summary"]
    if not _NAMES_THE_RIG_RE.search(summary) and not boat_fallback_local_reason(
            receipt={"result": "blocked", "host": "boat", "summary": summary}):
        return True, ""
    return False, (
        "the blocked summary names the rig. File the receipt again with --needs-rig \"<what the work needs there>\" when the "
        "work cannot be finished in this sandbox (the next start then runs outside Boat, except for a Boat-only card), or with --needs-rig no when the "
        "summary only mentions the rig")


def validate_bridge_argv(argv: list[str], card_id: str, *, read_only: bool = False) -> tuple[bool, str]:
    """Validate an `mc` argv from a Boat sandbox against the bridge security allowlist."""
    if not isinstance(argv, list) or not argv:
        return False, "empty command"
    if len(argv) > MC_BRIDGE_MAX_ARGS:
        return False, f"too many arguments (max {MC_BRIDGE_MAX_ARGS})"
    for arg in argv:
        if not isinstance(arg, str):
            return False, "arguments must be strings"
        if len(arg) > MC_BRIDGE_MAX_ARG_LEN:
            return False, f"argument exceeds max length ({MC_BRIDGE_MAX_ARG_LEN})"
        if "\x00" in arg:
            return False, "NUL byte in argument"

    # Global blocked flags anywhere in argv
    for arg in argv[1:]:
        low = arg.strip().lower()
        if low == "--force" or low.startswith("--force="):
            return False, "--force is not allowed from Boat sandbox"
        if low == "--pane" or low.startswith("--pane="):
            return False, "--pane override is not allowed from Boat sandbox"

    cmd = argv[0]
    if cmd in MC_BRIDGE_READ_CMDS:
        return True, ""

    if read_only and cmd not in MC_BRIDGE_RESEARCH_WRITE_CMDS:
        return False, f"command '{cmd}' is not allowed from read-only research Boat sandbox"

    if cmd in MC_BRIDGE_CARD_WRITE_CMDS:
        if not card_id:
            return False, f"command '{cmd}' requires an active card scope"
        if len(argv) < 2 or argv[1] != card_id:
            return False, f"command '{cmd}' is scoped to card '{card_id}'"
        if cmd == "field":
            if len(argv) < 3 or argv[2] not in MC_BRIDGE_ALLOWED_FIELDS:
                allowed = ", ".join(sorted(MC_BRIDGE_ALLOWED_FIELDS))
                return False, f"field mutation allowed only for: {allowed}"
        elif cmd in ("claim", "release"):
            for tok in argv[2:]:
                if tok.startswith("-"):
                    continue
                norm = tok.strip().lower()
                for pref in MC_BRIDGE_BLOCKED_CLAIM_PREFIXES:
                    if norm.startswith(pref):
                        return False, f"{cmd} resource '{tok}' is not allowed from Boat sandbox"
        elif cmd == "receipt":
            i = 2
            while i < len(argv):
                tok = argv[i]
                low = tok.strip().lower()
                if low.startswith("--evidence="):
                    return False, "use two-token '--evidence <value>' without host filesystem paths"
                if low == "--evidence":
                    if i + 1 >= len(argv):
                        return False, "--evidence requires a value"
                    ev_val = argv[i + 1]
                    if _evidence_has_local_path(ev_val):
                        return False, "host filesystem paths are not allowed in bridged --evidence"
                    i += 2
                    continue
                if low.startswith("--needs-rig="):
                    return False, "use two-token '--needs-rig \"<what>\"' (equals form is not parsed by mc)"
                i += 1
            return _check_needs_rig(argv)
        return True, ""

    if cmd == "add":
        if len(argv) < 5:
            return False, "mc add requires: add <id> backlog <area> <title> --why-not-fixed \"<kind>: <why>\""
        if not _SAFE_CARD_ID_RE.fullmatch(argv[1]):
            return False, f"unsafe card id '{argv[1]}' in bridged mc add"
        if argv[2] != "backlog":
            return False, "mc add from Boat sandbox is restricted to status 'backlog'"
        if not argv[3] or argv[3].startswith("-") or any(c.isspace() for c in argv[3]):
            return False, f"invalid area '{argv[3]}' in bridged mc add"
        rest = argv[4:]
        for tok in rest:
            low = tok.strip().lower()
            if low in MC_BRIDGE_ADD_BLOCKED_FLAGS or any(low.startswith(f + "=") for f in MC_BRIDGE_ADD_BLOCKED_FLAGS):
                return False, f"flag '{tok}' is not allowed in bridged mc add"
            if low.startswith("--why-not-fixed="):
                return False, "use two-token '--why-not-fixed \"<kind>: <why>\"' (equals form is not parsed by mc)"
        wnf_count = rest.count("--why-not-fixed")
        if wnf_count == 0:
            return False, "mc add from Boat sandbox requires --why-not-fixed \"<kind>: <10+ chars>\""
        if wnf_count > 1:
            return False, "duplicate --why-not-fixed flag in bridged mc add"
        idx = rest.index("--why-not-fixed")
        if idx + 1 >= len(rest):
            return False, "--why-not-fixed requires a value"
        why_val = rest[idx + 1]
        m = _WHY_NOT_FIXED_RE.fullmatch(why_val)
        if not m or m.group(1) not in MC_BRIDGE_ADD_FOUND_KINDS:
            kinds = "|".join(MC_BRIDGE_ADD_FOUND_KINDS)
            return False, f"--why-not-fixed must match '<kind>: <10+ chars>' with kind in {kinds}"
        rem = rest[:idx] + rest[idx + 2:]
        if "--" in rem:
            rem = rem[:rem.index("--")]
        title_tokens = [t for t in rem if t.strip() and not t.startswith("-")]
        if not title_tokens:
            return False, "mc add requires a non-empty title"
        return True, ""

    return False, f"command '{cmd}' is not allowed from Boat sandbox"


def render_mc_bridge_shim() -> str:
    """Return the self-contained Python 3 CLI shim installed as ~/.local/bin/mc inside Boat VMs.
    Card safo-outcome-log-routing: the shim adds `--usage <json>` to `mc receipt` with the job's models and tokens
    from the sandbox's own OMP transcripts (scripts/mc_outcomes.py job_payload, embedded here as source)."""
    try:
        import mc_outcomes
        usage_src = mc_outcomes.shim_source()
        usage_max = mc_outcomes.MAX_USAGE_ARG
    except Exception:  # a shim without token data is better than no shim
        usage_src = "def job_payload(main, card, now_ms=None, since_ms=None):\n    return None, 'no outcome code'\n"
        usage_max = 0
    return f'''#!/usr/bin/env python3
"""In-sandbox mc CLI shim forwarding allowlisted commands to omarchy-rig over the reverse mc bridge."""
from __future__ import annotations

import json
import os
import re
import time
import socket
import sys
import urllib.error
import urllib.request

CFG_PATH = os.environ.get("MC_BRIDGE_CONFIG") or os.path.expanduser("~/.config/mc-bridge/config.json")
TIMEOUT_S = {MC_BRIDGE_SHIM_TIMEOUT_S}
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({{}}))


def _load_cfg():
    try:
        with open(CFG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        url = str(cfg.get("url") or "").rstrip("/")
        token = str(cfg.get("token") or "")
        if not url or not token:
            raise ValueError("missing url or token")
        return url, token
    except Exception as e:
        sys.stderr.write(f"mc bridge: failed to load config ({{CFG_PATH}}): {{e}}\\n")
        sys.exit(1)


# --- outcome log usage (generated from scripts/mc_outcomes.py) ---
{usage_src}

USAGE_MAX = {usage_max}
MAX_ARGS = {MC_BRIDGE_MAX_ARGS}  # the bridge refuses a longer argv; --usage is left out rather than the receipt refused
MAX_BODY = {MC_BRIDGE_MAX_BODY_BYTES}  # same for the request body size


def _usage_arg(card):
    """Compact JSON of this job's models and tokens for `mc receipt --usage`, or None (never fails the shim)."""
    try:
        payload, _note = job_payload(os.environ.get("PI_SESSION_FILE") or "", card)
        if payload:
            text = json.dumps(payload, separators=(",", ":"))
            if len(text) <= USAGE_MAX:
                return text
    except Exception:
        pass
    return None


def _with_usage(argv):
    """`mc receipt <card> <result> ...` gets `--usage <json>` right after <result>, where it can never become the
    value of a trailing flag that lacks one; left out when it would pass the bridge's argument limit."""
    if len(argv) >= 3 and argv[0] == "receipt" and "--usage" not in argv and len(argv) + 2 <= MAX_ARGS:
        usage = _usage_arg(argv[1])
        if usage:
            new = argv[:3] + ["--usage", usage] + argv[3:]
            if len(json.dumps({{"argv": new}}).encode("utf-8")) <= MAX_BODY:
                return new
    return argv


def main():
    url, token = _load_cfg()
    argv = _with_usage(sys.argv[1:])
    headers = {{"Authorization": f"Bearer {{token}}", "Content-Type": "application/json"}}
    if argv == ["--bridge-health"]:
        req = urllib.request.Request(f"{{url}}/health", headers={{"Authorization": f"Bearer {{token}}"}}, method="GET")
        try:
            with OPENER.open(req, timeout=5) as resp:
                data = json.loads(resp.read().decode("utf-8", "replace"))
                sys.exit(0 if data.get("ok") is True else 1)
        except Exception:
            sys.exit(1)
    if not argv:
        argv = ["--help"]
    payload = json.dumps({{"argv": argv}}).encode("utf-8")
    req = urllib.request.Request(f"{{url}}/v1/mc", data=payload, headers=headers, method="POST")
    try:
        with OPENER.open(req, timeout=TIMEOUT_S) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
        if data.get("stdout"):
            sys.stdout.write(data["stdout"])
            sys.stdout.flush()
        if data.get("stderr"):
            sys.stderr.write(data["stderr"])
            sys.stderr.flush()
        sys.exit(int(data.get("returncode", 1)))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        msg = ""
        try:
            body = json.loads(raw)
            msg = body.get("stderr") or body.get("error") or raw
        except Exception:
            msg = raw or f"HTTP {{e.code}}"
        if not msg.endswith("\\n"):
            msg += "\\n"
        sys.stderr.write(msg)
        sys.exit(124 if e.code == 504 else 1)
    except (TimeoutError, socket.timeout):
        sys.stderr.write("mc bridge: request timed out\\n")
        sys.exit(124)
    except (urllib.error.URLError, OSError) as e:
        sys.stderr.write(
            f"mc bridge: unreachable ({{e}}). If the reverse tunnel dropped, write /tmp/mc-boat-receipt.json before exiting.\\n"
        )
        sys.exit(1)


if __name__ == "__main__":
    main()
'''


def _truncate_utf8(text: str, max_bytes: int = MC_BRIDGE_MAX_OUTPUT_BYTES) -> str:
    raw = text.encode("utf-8", "replace")
    if len(raw) <= max_bytes:
        return text
    return raw[:max_bytes].decode("utf-8", "ignore") + "\n[mc-bridge: output truncated]\n"



ALLOWED_HOOK_EVENTS = frozenset({
    "SessionStart",
    "PreToolUse",
    "PostToolUse",
    "Stop",
    "ModelChange",
    "ThinkingChange",
    "SubagentUpdate",
    "Note",
    "Git",
})
MC_BRIDGE_HOOK_QUEUE_MAX = 64


def default_hook_url(post_url: str | None = None) -> str:
    explicit = (os.environ.get("MC_SPAWN_HOOK_URL") or "").strip()
    if explicit:
        return explicit
    base = (post_url or os.environ.get("MC_SPAWN_POST_URL") or "http://127.0.0.1:47821/post").strip()
    if base.endswith("/post"):
        return base[:-5] + "/hook"
    if base.endswith("/post/"):
        return base[:-6] + "/hook"
    return "http://127.0.0.1:47821/hook"


def _scrub_obj(val: object, token: str) -> object:
    if not token:
        return val
    if isinstance(val, str):
        return val.replace(token, "<REDACTED_MC_BRIDGE_TOKEN>")
    if isinstance(val, list):
        return [_scrub_obj(x, token) for x in val]
    if isinstance(val, dict):
        return {k: _scrub_obj(v, token) for k, v in val.items()}
    return val


def _one_line(text: str, limit: int = 120) -> str:
    clean = re.sub(r"\s+", " ", text or "").strip()
    return clean[:limit]


def _extract_tool_intent(tool: str, args: object) -> str:
    if not isinstance(args, dict):
        return ""
    for key in ("toolSummary", "i", "title", "intent"):
        v = args.get(key)
        if isinstance(v, str) and v.strip():
            return _one_line(v, 100)
    if tool in ("read", "write", "edit", "grep", "glob"):
        p = args.get("path")
        if isinstance(p, str) and p.strip():
            return _one_line(os.path.basename(p.strip()) or p.strip(), 80)
    return ""


def _extract_written_files(tool: str, args: object) -> list[str]:
    if not isinstance(args, dict):
        return []
    low = (tool or "").lower()
    if low in ("write", "edit") or low.endswith("_write") or low.endswith("_edit"):
        p = args.get("path")
        if isinstance(p, str) and p.strip():
            return [p.strip()[:300]]
        inp = args.get("input")
        if isinstance(inp, str):
            m = re.match(r"\s*\[([^#\]\n]+)(?:#[^\]\n]+)?\]", inp)
            if m:
                return [m.group(1).strip()[:300]]
    return []


def parse_omp_session_line(line: str, pending_tools: dict[str, dict] | None = None) -> list[dict]:
    """Pure: parse one OMP session JSONL line into sanitized /hook telemetry events (no secrets or raw bash args)."""
    raw = (line or "").strip()
    if not raw:
        return []
    try:
        rec = json.loads(raw)
    except Exception:
        return []
    if not isinstance(rec, dict):
        return []

    out: list[dict] = []
    ts_raw = rec.get("timestamp")
    ts_ms: int | None = None
    if isinstance(ts_raw, (int, float)) and ts_raw > 0:
        ts_ms = int(ts_raw if ts_raw > 1e12 else ts_raw * 1000)
    elif isinstance(ts_raw, str) and ts_raw:
        try:
            from datetime import datetime
            dt = datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
            ts_ms = int(dt.timestamp() * 1000)
        except Exception:
            ts_ms = None
    ts_part = {"ts": ts_ms} if ts_ms else {}
    rtype = rec.get("type")

    if rtype == "model_change":
        model = rec.get("model")
        if isinstance(model, str) and model.strip():
            out.append({"event": "ModelChange", "model": model.strip()[:120], **ts_part})
        return out

    if rtype == "thinking_level_change":
        level = rec.get("thinkingLevel")
        if isinstance(level, str) and level.strip():
            cfg = rec.get("configured")
            val = f"{level.strip()} (auto)" if cfg == "auto" else level.strip()
            out.append({"event": "ThinkingChange", "thinking": val[:40], **ts_part})
        return out

    if rtype != "message":
        return out
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return out
    role = msg.get("role")
    content = msg.get("content")

    if role == "user":
        text = ""
        if isinstance(content, str):
            text = content
        elif isinstance(content, list):
            for item in content:
                if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
                    text = item["text"]
                    break
        first = _one_line(text.splitlines()[0] if text else "", 140)
        if first:
            out.append({"event": "SessionStart", "task": first, **ts_part})
        return out

    if role == "assistant":
        prov = msg.get("provider")
        mod = msg.get("model")
        if isinstance(mod, str) and mod.strip():
            full_model = f"{prov.strip()}/{mod.strip()}" if isinstance(prov, str) and prov.strip() and "/" not in mod else mod.strip()
            out.append({"event": "ModelChange", "model": full_model[:120], **ts_part})
        if isinstance(content, list):
            for item in content:
                if not isinstance(item, dict):
                    continue
                if item.get("type") == "toolCall":
                    tool = str(item.get("name") or "tool").strip()[:80]
                    call_id = str(item.get("id") or "").strip()[:80]
                    args = item.get("arguments")
                    intent = _extract_tool_intent(tool, args)
                    files = _extract_written_files(tool, args)
                    if pending_tools is not None and call_id:
                        pending_tools[call_id] = {"tool": tool, "files": files}
                        if len(pending_tools) > 200:
                            pending_tools.pop(next(iter(pending_tools)), None)
                    ev: dict[str, object] = {"event": "PreToolUse", "tool": tool, **ts_part}
                    if intent:
                        ev["intent"] = intent
                    if call_id:
                        ev["call_id"] = call_id
                    out.append(ev)
        return out

    if role == "toolResult":
        call_id = str(msg.get("toolCallId") or "").strip()[:80]
        is_err = bool(msg.get("isError"))
        info = pending_tools.pop(call_id, None) if (pending_tools is not None and call_id) else None
        ev2: dict[str, object] = {"event": "PostToolUse", **ts_part}
        if call_id:
            ev2["call_id"] = call_id
        if info and info.get("files") and not is_err:
            ev2["files_written"] = info["files"]
        out.append(ev2)
        return out

    return out


def render_telemetry_watcher() -> str:
    """Render lightweight in-VM Python 3 watcher that tails OMP session JSONL and POSTs to McBridgeServer /v1/hook."""
    return r"""#!/usr/bin/env python3
import glob
import json
import os
import re
import signal
import sys
import time
import urllib.request
from datetime import datetime

CFG_PATH = os.environ.get("MC_BRIDGE_CONFIG") or os.path.expanduser("~/.config/mc-bridge/config.json")
SESSIONS_ROOT = os.path.expanduser("~/.omp/agent/sessions")
POLL_S = 1.5
STOP = False


def _on_sig(_s, _f):
    global STOP
    STOP = True


signal.signal(signal.SIGTERM, _on_sig)
signal.signal(signal.SIGINT, _on_sig)


def parent_alive(pid):
    if not pid or pid <= 1:
        return True
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def load_cfg():
    try:
        with open(CFG_PATH, "r", encoding="utf-8") as f:
            c = json.load(f)
        if isinstance(c, dict) and c.get("url") and c.get("token"):
            return str(c["url"]).rstrip("/"), str(c["token"])
    except Exception:
        pass
    return None, None


def post_hook(url, token, payload):
    try:
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{url}/v1/hook",
            data=data,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=3):
            pass
    except Exception:
        pass


def one_line(text, limit=120):
    return re.sub(r"\s+", " ", text or "").strip()[:limit]


def tool_intent(tool, args):
    if not isinstance(args, dict):
        return ""
    for k in ("toolSummary", "i", "title", "intent"):
        v = args.get(k)
        if isinstance(v, str) and v.strip():
            return one_line(v, 100)
    if tool in ("read", "write", "edit", "grep", "glob"):
        p = args.get("path")
        if isinstance(p, str) and p.strip():
            return one_line(os.path.basename(p.strip()) or p.strip(), 80)
    return ""


def written_files(tool, args):
    if not isinstance(args, dict):
        return []
    low = (tool or "").lower()
    if low in ("write", "edit") or low.endswith("_write") or low.endswith("_edit"):
        p = args.get("path")
        if isinstance(p, str) and p.strip():
            return [p.strip()[:300]]
        inp = args.get("input")
        if isinstance(inp, str):
            m = re.match(r"\s*\[([^#\]\n]+)(?:#[^\]\n]+)?\]", inp)
            if m:
                return [m.group(1).strip()[:300]]
    return []


def parse_ts(raw):
    if isinstance(raw, (int, float)) and raw > 0:
        return int(raw if raw > 1e12 else raw * 1000)
    if isinstance(raw, str) and raw:
        try:
            return int(datetime.fromisoformat(raw.replace("Z", "+00:00")).timestamp() * 1000)
        except Exception:
            return None
    return None


def parse_line(line, pending):
    raw = (line or "").strip()
    if not raw:
        return []
    try:
        rec = json.loads(raw)
    except Exception:
        return []
    if not isinstance(rec, dict):
        return []
    ts_ms = parse_ts(rec.get("timestamp"))
    tp = {"ts": ts_ms} if ts_ms else {}
    rt = rec.get("type")
    out = []
    if rt == "model_change":
        m = rec.get("model")
        if isinstance(m, str) and m.strip():
            out.append({"event": "ModelChange", "model": m.strip()[:120], **tp})
        return out
    if rt == "thinking_level_change":
        lv = rec.get("thinkingLevel")
        if isinstance(lv, str) and lv.strip():
            val = f"{lv.strip()} (auto)" if rec.get("configured") == "auto" else lv.strip()
            out.append({"event": "ThinkingChange", "thinking": val[:40], **tp})
        return out
    if rt != "message":
        return out
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return out
    role = msg.get("role")
    content = msg.get("content")
    if role == "assistant":
        prov = msg.get("provider")
        mod = msg.get("model")
        if isinstance(mod, str) and mod.strip():
            mc = f"{prov.strip()}/{mod.strip()}" if isinstance(prov, str) and prov.strip() and "/" not in mod else mod.strip()
            out.append({"event": "ModelChange", "model": mc[:120], **tp})
        if isinstance(content, list):
            for it in content:
                if isinstance(it, dict) and it.get("type") == "toolCall":
                    t = str(it.get("name") or "tool").strip()[:80]
                    cid = str(it.get("id") or "").strip()[:80]
                    args = it.get("arguments")
                    intent = tool_intent(t, args)
                    files = written_files(t, args)
                    if cid:
                        pending[cid] = {"tool": t, "files": files}
                        if len(pending) > 200:
                            pending.pop(next(iter(pending)), None)
                    ev = {"event": "PreToolUse", "tool": t, **tp}
                    if intent:
                        ev["intent"] = intent
                    if cid:
                        ev["call_id"] = cid
                    out.append(ev)
        return out
    if role == "toolResult":
        cid = str(msg.get("toolCallId") or "").strip()[:80]
        is_err = bool(msg.get("isError"))
        info = pending.pop(cid, None) if cid else None
        ev = {"event": "PostToolUse", **tp}
        if cid:
            ev["call_id"] = cid
        if info and info.get("files") and not is_err:
            ev["files_written"] = info["files"]
        out.append(ev)
        return out
    return out


def newest_session(since_s):
    best = None
    best_m = since_s
    for path in glob.glob(os.path.join(SESSIONS_ROOT, "*", "*.jsonl")):
        try:
            mt = os.path.getmtime(path)
            if mt >= best_m:
                best_m = mt
                best = path
        except OSError:
            continue
    return best


def scan_subagents(session_path, since_s):
    stem = session_path[:-6] if session_path.endswith(".jsonl") else session_path
    if not os.path.isdir(stem):
        return []
    subs = []
    for root, _dirs, files in os.walk(stem):
        for fn in files:
            if not fn.endswith(".jsonl"):
                continue
            fp = os.path.join(root, fn)
            try:
                mt = os.path.getmtime(fp)
                if mt < since_s:
                    continue
                calls = 0
                last_tool = None
                done = False
                model = None
                with open(fp, "r", encoding="utf-8", errors="replace") as f:
                    for ln in f:
                        try:
                            rec = json.loads(ln)
                        except Exception:
                            continue
                        if rec.get("type") == "model_change" and isinstance(rec.get("model"), str):
                            model = rec["model"]
                        elif rec.get("type") == "message":
                            m = rec.get("message") or {}
                            if m.get("role") == "assistant":
                                if m.get("stopReason") in ("stop", "end_turn"):
                                    done = True
                                for it in m.get("content") or []:
                                    if isinstance(it, dict) and it.get("type") == "toolCall":
                                        calls += 1
                                        last_tool = str(it.get("name") or "")[:30]
                                        done = False
                subs.append({
                    "name": fn[:-6][:50],
                    **({"model": model[:100]} if model else {}),
                    "done": done,
                    **({"lastTool": last_tool, "running": not done} if last_tool else {}),
                    "calls": calls,
                    "lastWrite": int(mt * 1000),
                })
            except OSError:
                continue
    return subs[:8]


def main():
    parent_pid = 0
    if len(sys.argv) >= 3 and sys.argv[1] == "--parent-pid":
        try:
            parent_pid = int(sys.argv[2])
        except ValueError:
            parent_pid = 0
    url, token = load_cfg()
    if not url or not token:
        return
    started = time.time() - 5.0
    cur_file = None
    offset = 0
    buf = b""
    pending = {}
    last_subs_key = ""
    last_model = ""
    cwd = os.getcwd()
    while not STOP and parent_alive(parent_pid):
        try:
            cand = newest_session(started)
            if cand and cand != cur_file:
                cur_file = cand
                offset = 0
                buf = b""
            if cur_file and os.path.isfile(cur_file):
                sz = os.path.getsize(cur_file)
                if sz < offset:
                    offset = 0
                    buf = b""
                if sz > offset:
                    with open(cur_file, "rb") as f:
                        f.seek(offset)
                        chunk = f.read(min(262144, sz - offset))
                    offset += len(chunk)
                    buf += chunk
                    parts = buf.split(b"\n")
                    buf = parts.pop()
                    for raw in parts:
                        for ev in parse_line(raw.decode("utf-8", "replace"), pending):
                            if ev.get("event") == "ModelChange":
                                m = str(ev.get("model") or "")
                                if m == last_model:
                                    continue
                                last_model = m
                            ev["cwd"] = cwd
                            post_hook(url, token, ev)
                subs = scan_subagents(cur_file, started)
                skey = json.dumps([{k: v for k, v in s.items() if k != "lastWrite"} for s in subs], sort_keys=True)
                if skey != last_subs_key:
                    last_subs_key = skey
                    post_hook(url, token, {"event": "SubagentUpdate", "subagents": subs})
        except Exception:
            pass
        time.sleep(POLL_S)


if __name__ == "__main__":
    main()
"""

class _BridgeHTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class McBridgeServer:
    """Per-sandbox loopback HTTP server exposing allowlisted `mc` commands to a Boat VM."""

    def __init__(
        self,
        *,
        mc_bin: str,
        card_id: str = "",
        pane_id: str = "",
        sandbox_id: str = "",
        hook_url: str = "",
        hook_sender=None,
        receipts_dir: str | None = None,
        token: str | None = None,
        extra_env: dict[str, str] | None = None,
        max_adds: int = MC_BRIDGE_MAX_ADDS,
        max_concurrency: int = MC_BRIDGE_MAX_CONCURRENCY,
        read_only: bool = False,
    ) -> None:
        self.mc_bin = mc_bin
        self.card_id = card_id
        self.pane_id = pane_id
        self.sandbox_id = sandbox_id
        self.hook_url = hook_url or default_hook_url()
        self._hook_sender = hook_sender
        self.receipts_dir = receipts_dir
        self.token = token or secrets.token_hex(32)
        self.extra_env = dict(extra_env or {})
        self.max_adds = max_adds
        self.read_only = bool(read_only)
        self._sem = threading.BoundedSemaphore(max_concurrency)
        self._lock = threading.Lock()
        self._receipt_filed: dict[str, str] | None = None
        self._pr_url: str = ""
        self._add_count: int = 0
        self._add_inflight: int = 0
        self._active_procs: set[subprocess.Popen[str]] = set()
        self._exec_cwd: str | None = None
        self._httpd: _BridgeHTTPServer | None = None
        self._thread: threading.Thread | None = None
        self._hook_queue: queue.Queue[dict[str, object] | None] = queue.Queue(maxsize=MC_BRIDGE_HOOK_QUEUE_MAX)
        self._hook_stop = threading.Event()
        self._hook_thread: threading.Thread | None = None
        self.port: int = 0

    @property
    def receipt_filed(self) -> dict[str, str] | None:
        with self._lock:
            return dict(self._receipt_filed) if self._receipt_filed is not None else None

    @property
    def pr_url(self) -> str:
        with self._lock:
            return self._pr_url

    def scrub(self, text: str) -> str:
        if not text or not self.token:
            return text
        return text.replace(self.token, "<REDACTED_MC_BRIDGE_TOKEN>")

    def _resolve_receipts_dir(self) -> str:
        if self.receipts_dir:
            return self.receipts_dir
        for mapping in (self.extra_env, os.environ):
            if mapping.get("MC_RECEIPTS"):
                return mapping["MC_RECEIPTS"]
            if mapping.get("MC_ITEMS"):
                return os.path.join(os.path.dirname(mapping["MC_ITEMS"]), "receipts")
            if mapping.get("MC_DIR"):
                return os.path.join(mapping["MC_DIR"], "receipts")
            if mapping.get("REPORTS_WEB_DIR"):
                return os.path.join(mapping["REPORTS_WEB_DIR"], "chief", "receipts")
        return os.path.join(HOME, "Documents", "reports", "web", "chief", "receipts")

    @staticmethod
    def _parse_receipt_argv_fallback(argv: list[str]) -> dict[str, str | bool]:
        status = argv[2].strip().lower() if len(argv) >= 3 else ""
        summary_parts: list[str] = []
        evidence_parts: list[str] = []
        verified = ""
        need: str | bool | None = None
        i = 3
        while i < len(argv):
            tok = argv[i]
            low = tok.strip().lower()
            if low in _MC_RECEIPT_BOOL_FLAGS:
                i += 1
                continue
            if low in _MC_RECEIPT_VALUE_FLAGS:
                val = argv[i + 1].strip() if i + 1 < len(argv) else ""
                if low == "--evidence" and val:
                    evidence_parts.append(val)
                elif low == "--verified" and val:
                    verified = val
                elif low == "--needs-rig":
                    need = clean_needs_rig(val)
                i += 2
                continue
            if any(low.startswith(f + "=") for f in _MC_RECEIPT_VALUE_FLAGS):
                flag, _, val = tok.partition("=")
                if flag.strip().lower() == "--verified" and val.strip():
                    verified = val.strip()
                i += 1
                continue
            summary_parts.append(tok.strip())  # also "-RemoteVPS": mc keeps each word that is no known flag
            i += 1
        return {
            "status": status,
            "summary": " ".join(p for p in summary_parts if p),
            "verified": verified,
            "evidence": "; ".join(evidence_parts),
            "pr": "",
            **({} if need is None else {"needsRig": need}),
        }

    def _record_success_side_effects(self, argv: list[str], stdout: str = "") -> None:
        cmd = argv[0]
        if cmd == "field" and len(argv) >= 4 and argv[2] == "l":
            val = argv[3].strip()
            with self._lock:
                self._pr_url = "" if (not val or val in ("-", "clear")) else val
        elif cmd == "receipt" and len(argv) >= 4:
            rec = self._parse_receipt_argv_fallback(argv)
            candidates: list[str] = []
            m_path = _MC_RECEIPT_OUT_PATH_RE.search(stdout.strip())
            if m_path:
                candidates.append(m_path.group(1))
            candidates.append(os.path.join(self._resolve_receipts_dir(), f"{self.card_id}.json"))
            for rpath in candidates:
                try:
                    with open(rpath, "r", encoding="utf-8") as f:
                        disk = json.load(f)
                    if isinstance(disk, dict):
                        st = disk.get("result") or disk.get("status")
                        if st:
                            rec["status"] = str(st).strip().lower()
                        if disk.get("summary"):
                            rec["summary"] = str(disk["summary"]).strip()
                        if disk.get("verified"):
                            rec["verified"] = str(disk["verified"]).strip()
                        if any(disk.get(k) for k in ("q", "src", "blockedBy", "until", "window")):
                            rec["linked"] = "1"  # mc-boat-worker must not replace this receipt
                        need = clean_needs_rig(disk.get("needsRig"))
                        if need is not None:
                            rec["needsRig"] = need
                        ev = disk.get("evidence")
                        if isinstance(ev, list):
                            rec["evidence"] = "; ".join(str(x) for x in ev if x)
                        elif isinstance(ev, str):
                            rec["evidence"] = ev.strip()
                        break
                except Exception:
                    continue
            m = _GH_PR_URL_RE.search(rec["evidence"]) or _GH_PR_URL_RE.search(rec["summary"])
            with self._lock:
                if m and not self._pr_url:
                    self._pr_url = m.group(0)
                rec["pr"] = self._pr_url
                self._receipt_filed = rec

    def _exec_mc(self, argv: list[str]) -> tuple[int, dict[str, object]]:
        cmd = argv[0]
        if not self._sem.acquire(blocking=False):
            return 429, {"error": "busy", "stderr": "mc bridge: too many concurrent mc requests\n"}
        reserved_add = False
        if cmd == "add":
            with self._lock:
                if self._add_count + self._add_inflight >= self.max_adds:
                    self._sem.release()
                    return 429, {"error": "quota_exceeded", "stderr": f"mc bridge: max {self.max_adds} mc add calls per sandbox\n"}
                self._add_inflight += 1
                reserved_add = True
        t0 = time.monotonic()
        proc: subprocess.Popen[str] | None = None
        succeeded = False
        try:
            env = os.environ.copy()
            env.update(self.extra_env)
            env["MC_NO_HERDR"] = "1"
            # Card safo-outcome-log-routing: the receipt's tokens come from the sandbox (--usage), never from a
            # transcript of the rig process that runs the bridge.
            env["MC_RECEIPT_HOST"] = "boat"
            env.pop("PI_SESSION_FILE", None)
            if self.pane_id:
                env["HERDR_PANE_ID"] = self.pane_id
            timeout_s = MC_BRIDGE_RECEIPT_TIMEOUT_S if cmd == "receipt" else MC_BRIDGE_TIMEOUT_S
            exec_cwd = self._exec_cwd if (self._exec_cwd and os.path.isdir(self._exec_cwd)) else tempfile.gettempdir()
            proc = subprocess.Popen(
                [self.mc_bin, *argv],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                env=env,
                cwd=exec_cwd,
                start_new_session=True,
            )
            with self._lock:
                self._active_procs.add(proc)
            out, err = proc.communicate(timeout=timeout_s)
            rc = proc.returncode if proc.returncode is not None else 1
            if rc == 0:
                succeeded = True
                self._record_success_side_effects(argv, stdout=out)
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            sys.stderr.write(f"[mc-bridge] allow cmd={_clean(cmd)} card={_clean(self.card_id or '-')} rc={rc} ms={elapsed_ms}\n")
            sys.stderr.flush()
            return 200, {
                "returncode": rc,
                "stdout": _truncate_utf8(out),
                "stderr": _truncate_utf8(err),
            }
        except subprocess.TimeoutExpired:
            if proc is not None:
                with contextlib.suppress(OSError):
                    os.killpg(proc.pid, signal.SIGKILL)
                with contextlib.suppress(Exception):
                    proc.wait(timeout=5)
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            sys.stderr.write(f"[mc-bridge] timeout cmd={_clean(cmd)} card={_clean(self.card_id or '-')} ms={elapsed_ms}\n")
            sys.stderr.flush()
            return 504, {"error": "timeout", "stderr": "mc bridge: command timed out\n"}
        except OSError as e:
            return 500, {"error": "exec_failed", "stderr": f"mc bridge: host mc exec failed: {e}\n"}
        finally:
            with self._lock:
                if proc is not None:
                    self._active_procs.discard(proc)
                if reserved_add:
                    self._add_inflight -= 1
                    if succeeded:
                        self._add_count += 1
            self._sem.release()

    def _send_hook_payload(self, payload: dict[str, object]) -> None:
        if self._hook_sender is not None:
            self._hook_sender(self.hook_url, payload)
            return
        try:
            req = urllib.request.Request(
                self.hook_url,
                data=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=3):
                pass
        except Exception:
            pass

    def _hook_worker(self) -> None:
        while not self._hook_stop.is_set():
            try:
                item = self._hook_queue.get(timeout=0.2)
            except queue.Empty:
                continue
            if item is None:
                break
            if self._hook_stop.is_set():
                break
            with contextlib.suppress(Exception):
                self._send_hook_payload(item)

    def _enqueue_hook(self, raw_body: dict[str, object]) -> tuple[int, dict[str, object]]:
        ev = raw_body.get("event") or raw_body.get("hook_event_name")
        if not isinstance(ev, str) or ev not in ALLOWED_HOOK_EVENTS:
            return 400, {"error": "bad_request", "stderr": "mc bridge: unsupported hook event\n"}
        payload = _scrub_obj(dict(raw_body), self.token)
        assert isinstance(payload, dict)
        payload["event"] = ev
        payload.pop("hook_event_name", None)
        # Finding #5: unconditionally pin trusted rig-side identifiers (strip VM values when empty).
        payload["host"] = "boat"
        if self.card_id:
            payload["card"] = self.card_id
        else:
            payload.pop("card", None)
        if self.pane_id:
            payload["pane"] = self.pane_id
        else:
            payload.pop("pane", None)
        payload.pop("sandbox_id", None)
        if self.sandbox_id:
            payload["sandbox"] = self.sandbox_id
        else:
            payload.pop("sandbox", None)
        if not payload.get("card") and not payload.get("pane"):
            return 400, {"error": "bad_request", "stderr": "mc bridge: no trusted card or pane configured\n"}
        if self._hook_stop.is_set():
            return 202, {"ok": True, "queued": False}
        try:
            self._hook_queue.put_nowait(payload)
            return 202, {"ok": True, "queued": True}
        except queue.Full:
            return 202, {"ok": True, "queued": False}

    def start(self) -> int:
        bridge = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def setup(self) -> None:
                super().setup()
                self.connection.settimeout(MC_BRIDGE_SOCKET_TIMEOUT_S)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

            def _send_json(self, code: int, payload: dict[str, object]) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(body)

            def _valid_host(self) -> bool:
                host = (self.headers.get("Host") or "").strip().lower()
                if not host:
                    return True
                allowed = {
                    f"127.0.0.1:{bridge.port}",
                    f"localhost:{bridge.port}",
                    f"[::1]:{bridge.port}",
                    "127.0.0.1",
                    "localhost",
                    "[::1]",
                }
                return host in allowed

            def _authed(self) -> bool:
                auth = self.headers.get("Authorization") or ""
                if not auth.startswith("Bearer "):
                    return False
                try:
                    provided = auth[7:].encode("latin-1")
                    expected = bridge.token.encode("ascii")
                except UnicodeEncodeError:
                    return False
                return hmac.compare_digest(provided, expected)

            def do_GET(self) -> None:  # noqa: N802
                if not self._valid_host():
                    self._send_json(403, {"error": "forbidden", "stderr": "mc bridge: invalid Host header\n"})
                    return
                if not self._authed():
                    self._send_json(401, {"error": "unauthorized", "stderr": "mc bridge: unauthorized\n"})
                    return
                if self.path == "/health":
                    self._send_json(200, {"ok": True, "card": bridge.card_id})
                    return
                self._send_json(404, {"error": "not_found", "stderr": "mc bridge: not found\n"})

            def do_POST(self) -> None:  # noqa: N802
                if not self._valid_host():
                    self._send_json(403, {"error": "forbidden", "stderr": "mc bridge: invalid Host header\n"})
                    return
                if not self._authed():
                    self._send_json(401, {"error": "unauthorized", "stderr": "mc bridge: unauthorized\n"})
                    return
                if self.path not in ("/v1/mc", "/v1/hook"):
                    self._send_json(404, {"error": "not_found", "stderr": "mc bridge: not found\n"})
                    return
                te = (self.headers.get("Transfer-Encoding") or "").lower()
                if "chunked" in te:
                    self._send_json(411, {"error": "length_required", "stderr": "mc bridge: chunked transfer encoding not supported\n"})
                    return
                cl_raw = self.headers.get("Content-Length")
                if cl_raw is None:
                    self._send_json(411, {"error": "length_required", "stderr": "mc bridge: Content-Length required\n"})
                    return
                try:
                    length = int(cl_raw)
                    if length < 0:
                        raise ValueError("negative")
                except ValueError:
                    self._send_json(400, {"error": "bad_request", "stderr": "mc bridge: invalid Content-Length\n"})
                    return
                if length > MC_BRIDGE_MAX_BODY_BYTES:
                    self._send_json(413, {"error": "payload_too_large", "stderr": "mc bridge: request body exceeds 65536 bytes\n"})
                    return
                try:
                    raw = self.rfile.read(length)
                    body = json.loads(raw.decode("utf-8"))
                except Exception:
                    self._send_json(400, {"error": "bad_request", "stderr": "mc bridge: invalid JSON body\n"})
                    return
                if not isinstance(body, dict):
                    self._send_json(400, {"error": "bad_request", "stderr": "mc bridge: JSON object required\n"})
                    return
                if self.path == "/v1/hook":
                    code, resp = bridge._enqueue_hook(body)
                    self._send_json(code, resp)
                    return
                if "argv" not in body:
                    self._send_json(400, {"error": "bad_request", "stderr": "mc bridge: JSON object with 'argv' list required\n"})
                    return
                argv = body["argv"]
                if (
                    not isinstance(argv, list)
                    or not argv
                    or len(argv) > MC_BRIDGE_MAX_ARGS
                    or any(not isinstance(a, str) or len(a) > MC_BRIDGE_MAX_ARG_LEN or "\x00" in a for a in argv)
                ):
                    self._send_json(400, {"error": "bad_request", "stderr": "mc bridge: invalid argv\n"})
                    return
                ok, why = validate_bridge_argv(argv, bridge.card_id, read_only=bridge.read_only)
                if not ok:
                    sys.stderr.write(f"[mc-bridge] deny cmd={_clean(argv[0])} card={_clean(bridge.card_id or '-')} why={_clean(why)}\n")
                    sys.stderr.flush()
                    self._send_json(403, {"error": "forbidden", "stderr": f"mc bridge: {why}\n"})
                    return
                code, resp = bridge._exec_mc(argv)
                self._send_json(code, resp)

        if not self._exec_cwd:
            self._exec_cwd = tempfile.mkdtemp(prefix="mc-bridge-cwd-")
            with contextlib.suppress(OSError):
                os.chmod(self._exec_cwd, 0o700)
        self._httpd = _BridgeHTTPServer(("127.0.0.1", 0), Handler)
        self.port = int(self._httpd.server_address[1])
        self._hook_stop.clear()
        self._hook_thread = threading.Thread(target=self._hook_worker, daemon=True)
        self._hook_thread.start()
        self._thread = threading.Thread(target=self._httpd.serve_forever, kwargs={"poll_interval": 0.2}, daemon=True)
        self._thread.start()
        return self.port

    def stop(self) -> None:
        httpd = self._httpd
        thread = self._thread
        hook_thread = self._hook_thread
        exec_cwd = self._exec_cwd
        self._httpd = None
        self._thread = None
        self._hook_thread = None
        self._exec_cwd = None
        # Finding #5: cancel queued telemetry before mc-boat-worker sends synchronous Stop hook.
        self._hook_stop.set()
        while True:
            try:
                self._hook_queue.get_nowait()
            except queue.Empty:
                break
        with contextlib.suppress(queue.Full):
            self._hook_queue.put_nowait(None)
        with self._lock:
            procs = list(self._active_procs)
        for p in procs:
            if p.poll() is None:
                with contextlib.suppress(OSError):
                    os.killpg(p.pid, signal.SIGTERM)
        if httpd is not None:
            with contextlib.suppress(Exception):
                httpd.shutdown()
            with contextlib.suppress(Exception):
                httpd.server_close()
        if thread is not None and thread.is_alive():
            thread.join(timeout=5)
        if hook_thread is not None and hook_thread.is_alive():
            hook_thread.join(timeout=3)
        if exec_cwd:
            with contextlib.suppress(OSError):
                shutil.rmtree(exec_cwd, ignore_errors=True)


# Card boat-omp-version-drift: keep every Boat sandbox on the exact OMP version installed on omarchy-rig.
OMP_VERSION_STR_RE = re.compile(r"\A[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?\Z")
OMP_VERSION_RE = re.compile(r"\Aomp/([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9._-]+)?)\Z")
OMP_RELEASE_BASE_URL = "https://github.com/can1357/oh-my-pi/releases/download"
_OMP_MARKER_PREFIX = "BOAT_OMP_VERSION="


class OmpVersionMismatchError(RuntimeError):
    """Raised when the rig OMP version cannot be determined or a Boat sandbox fails to match it."""


def parse_omp_version(raw: str | None) -> str | None:
    """Extract the semver string from `omp --version` or a `BOAT_OMP_VERSION=omp/<ver>` probe output."""
    cleaned = _clean(raw or "")
    marker_vals: list[str] = []
    first_nonempty: str | None = None
    for line in cleaned.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if first_nonempty is None:
            first_nonempty = stripped
        if stripped.startswith(_OMP_MARKER_PREFIX):
            marker_vals.append(stripped[len(_OMP_MARKER_PREFIX):].strip())
    candidate = marker_vals[-1] if marker_vals else (first_nonempty or "")
    m = OMP_VERSION_RE.match(candidate)
    return m.group(1) if m else None


def _is_exec_file(path: str) -> bool:
    return bool(path) and os.path.isfile(path) and os.access(path, os.X_OK)


def resolve_rig_omp_bin(omp_bin: str | None = None) -> str:
    """Resolve the rig's `omp` executable. Explicit overrides fail closed if missing or non-executable."""
    for label, explicit in (
        ("omp_bin", omp_bin),
        ("MC_BOAT_OMP_BIN", os.environ.get("MC_BOAT_OMP_BIN")),
        ("MC_BOAT_CLAUDE_OMP", os.environ.get("MC_BOAT_CLAUDE_OMP")),
    ):
        val = (explicit or "").strip()
        if not val:
            continue
        cand = os.path.expanduser(val)
        if os.path.sep not in cand:
            cand = shutil.which(cand) or ""
        if _is_exec_file(cand):
            return cand
        raise OmpVersionMismatchError(f"rig omp binary from {label} is not executable: {val}")

    defaults = [
        shutil.which("omp") or "",
        os.path.expanduser("~/.local/share/mise/shims/omp"),
        os.path.expanduser("~/.local/bin/omp"),
    ]
    for cand in defaults:
        if _is_exec_file(cand):
            return cand
    raise OmpVersionMismatchError("rig omp binary not found in PATH, mise shims, or ~/.local/bin/omp")


def read_rig_omp_version(omp_bin: str | None = None, *, run=subprocess.run) -> str:
    """Read and validate the rig's `omp --version` string (source of truth for Boat sandboxes)."""
    resolved = resolve_rig_omp_bin(omp_bin)
    try:
        p = run([resolved, "--version"], capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as e:
        raise OmpVersionMismatchError(f"failed running rig omp --version ({type(e).__name__})") from None
    if p.returncode != 0:
        raise OmpVersionMismatchError(f"rig omp --version exited {p.returncode}")
    ver = parse_omp_version(p.stdout)
    if not ver:
        raw = redact((p.stdout or "").strip()).replace("\n", " ")[:60]
        raise OmpVersionMismatchError(f"unparseable rig omp --version output: {raw or 'empty'}")
    return ver


def build_omp_version_probe_script() -> str:
    """Build the bash script that probes `omp --version` inside a Boat sandbox."""
    return (
        "set -euo pipefail\n"
        'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:$PATH"\n'
        'VER="$(omp --version 2>/dev/null | head -n 1 || true)"\n'
        "printf 'BOAT_OMP_VERSION=%s\\n' \"$VER\"\n"
    )


def build_omp_install_script(target_version: str) -> str:
    """Build a fail-closed bash script that downloads, SHA-256 verifies, and atomically installs `omp`."""
    if not isinstance(target_version, str) or not OMP_VERSION_STR_RE.match(target_version):
        raise ValueError(f"invalid target omp version: {target_version!r}")
    q_ver = shlex.quote(target_version)
    q_base = shlex.quote(f"{OMP_RELEASE_BASE_URL}/v{target_version}")
    return (
        "set -euo pipefail\n"
        'export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:$PATH"\n'
        f"TARGET_VER={q_ver}\n"
        f"BASE_URL={q_base}\n"
        'case "$(uname -m)" in\n'
        '  x86_64|amd64) ASSET="omp-linux-x64" ;;\n'
        '  aarch64|arm64) ASSET="omp-linux-arm64" ;;\n'
        '  *) echo "unsupported sandbox architecture: $(uname -m)" >&2; exit 1 ;;\n'
        "esac\n"
        'mkdir -p "$HOME/.local/bin"\n'
        'TMPD="$(mktemp -d "${TMPDIR:-/tmp}/omp-sync.XXXXXX")"\n'
        'STAGE="$HOME/.local/bin/.omp.new.$$"\n'
        'trap \'rm -rf "$TMPD" "$STAGE"\' EXIT\n'
        'curl -fsSL --retry 2 --connect-timeout 15 --max-time 120 "$BASE_URL/SHA256SUMS.txt" -o "$TMPD/SHA256SUMS.txt"\n'
        'curl -fsSL --retry 2 --connect-timeout 15 --max-time 120 "$BASE_URL/$ASSET" -o "$TMPD/$ASSET"\n'
        'EXPECTED_HASH="$(tr -d \'\\r\' < "$TMPD/SHA256SUMS.txt" | awk -v f="$ASSET" \'$2 == f || $2 == ("./" f) || $2 == ("*" f) { print $1; exit }\' | tr \'A-F\' \'a-f\')"\n'
        'if [[ ! "$EXPECTED_HASH" =~ ^[0-9a-f]{64}$ ]]; then\n'
        '  echo "missing or invalid SHA-256 entry for $ASSET in SHA256SUMS.txt" >&2\n'
        "  exit 1\n"
        "fi\n"
        'ACTUAL_HASH="$(sha256sum "$TMPD/$ASSET" | awk \'{print $1}\' | tr \'A-F\' \'a-f\')"\n'
        'if [ "$ACTUAL_HASH" != "$EXPECTED_HASH" ]; then\n'
        '  echo "SHA-256 mismatch for $ASSET (expected $EXPECTED_HASH, got $ACTUAL_HASH)" >&2\n'
        "  exit 1\n"
        "fi\n"
        'chmod 0755 "$TMPD/$ASSET"\n'
        'GOT_VER="$("$TMPD/$ASSET" --version 2>/dev/null | head -n 1 | tr -d \'\\r\' || true)"\n'
        'if [ "$GOT_VER" != "omp/${TARGET_VER}" ]; then\n'
        '  echo "downloaded omp binary reported \'${GOT_VER:-empty}\', expected \'omp/${TARGET_VER}\'" >&2\n'
        "  exit 1\n"
        "fi\n"
        'install -m 0755 "$TMPD/$ASSET" "$STAGE"\n'
        'mv -f "$STAGE" "$HOME/.local/bin/omp"\n'
    )
