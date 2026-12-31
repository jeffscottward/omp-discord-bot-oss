#!/usr/bin/env python3
"""Routine host steps that agents decide without an owner menu (card autodecide-routine-sandbox-release).

Owner decision 2026-12-23 (https://discord.com/channels/1450000000033554432/1450000000322961408/1450000001660944384,
"Agents decide routine ones"): "Non-trading service installs and file cleanup are approved automatically and reported.
Money, orders, keys and deleting data still come to you."

A sandboxed job cannot change systemd user units or deploy a web page. It asks for ONE step in its card field
`hostStep` (items.json, which a job can write):

    dashboard-deploy <sha>                              deploy a merged mc-dashboard commit
    install-units <repo> <sha> <unit path in repo> ...  install unit files of a listed repo
    remove-units <unit file name> ...                   move retired unit files (or their .bak copies) to a backup

The job never leaves its sandbox and no sandbox profile is raised. Host code (this file, started by mc-autogrind)
reads the facts itself, decides, reports and does the step:

- The request only says WHAT. It holds no reason or class, and no text of the job is evidence. The class comes from
  the pinned repo list below, the remote's own default branch (trusted mirror), the CI result of the exact commit, the
  unit file contents of that commit, systemd state and the journal.
- Anything else goes to the owner (fail closed): money, orders, trading or broker hosts, keys and logins, harness and
  agent behavior, stored data, new paid cost, repos that are not listed, mixed or unclear requests.
- The bot's `decided` line (with ↩️ Reverse) is posted BEFORE the step runs. When the bot refuses it (its hard gates or
  its kill switch), the step goes to the owner. When Discord is down, the step waits.
- The old files are kept. A failed step is rolled back. ↩️ Reverse, then "Undo it", puts the old state back.

The records in ~/.local/state/mc-spawn/host-steps are read-only in every job sandbox (mc_isolate), so a job can read
the result there and cannot write one.

CLI (host): mc_host_steps.py run <card>... | check <card> | show <card> | again <card>
"""
from __future__ import annotations

import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from typing import Any

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import mc_env  # noqa: E402,F401  (first: it moves the old FM_ names; old-name-ok)

HERE = os.path.dirname(os.path.realpath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

CHIEF_CHANNEL = "1450000000054525952"
POST_URL = "http://127.0.0.1:47821/post"
ASKS_REL = os.path.join(".local", "share", "omp-discord-bot", "asks.json")
STATE_REL = os.path.join(".local", "state", "mc-spawn")
UNIT_DIR_REL = os.path.join(".config", "systemd", "user")
DASHBOARD_REL = os.path.join("Github", "tools", "mc-dashboard")
DASHBOARD_ORIGIN = "gitlab-rig:owner/mc-dashboard"

# The only repos whose unit files install without the owner. A repo gets on this list by a reviewed commit, never by a
# card, a config file or a repo's own text. No trading, broker, key-handling or harness repo belongs here.
SERVICE_REPOS: dict[str, tuple[str, str]] = {
    "reminders-inbox": (os.path.join("Github", "tools", "reminders-inbox"),
                        "https://github.com/owner/reminders-inbox"),
}

# The run uses the system tools only. With mise shims in PATH the confined dashboard build stops: its own XDG folders
# hide mise's trust list (seen live 2026-12-23).
SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin"
HOLD = "the host checks this card's step now (it starts or asks you after that)"  # mc-autogrind hold text of a pending step
FINAL = ("done", "owner", "failed", "undone", "invalid")
MAX_POSTS = 3
MAX_UNITS = 6
MAX_PER_RUN = 2
QUIET_DAYS = 7            # a retired unit has not run for this long
WAIT_MAX_S = 2 * 3600     # an unknown CI result goes to the owner after this
UNDO_LABEL = "Undo it"
KEEP_LABEL = "Keep it"

SHA_RE = re.compile(r"[0-9a-f]{7,40}")
UNIT_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.(?:service|timer)")
BAK_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,100}\.(?:service|timer|path)\.bak[A-Za-z0-9._-]{0,60}")
REPO_PATH_RE = re.compile(r"(?:[A-Za-z0-9_][A-Za-z0-9._-]*/){0,6}" + UNIT_RE.pattern)
CARD_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,159}")
_DASH_TITLE = re.compile(r"^deploy (?:firstmate|mc)-dashboard ([0-9a-f]{7,40})\b", re.I)

TRADING_RE = re.compile(
    r"(?i)vertex|ibkr|nautilus|quant-?_?\s?vps|quant-?data|trading|\btrad(?:e|es|er|ers)\b|market-?watch|copy-?rot|broker|"
    r"\btws\b|\bleaps\b|\biwm\b|\bspy\b|\bnlv\b|option-chain|portfolio|exec-node|order-bridge|\borders?\b|futures|"
    r"crypto|kalshi|polymarket|\barm(?:ed|ing)?\b")
KEYS_RE = re.compile(
    r"(?i)EnvironmentFile|LoadCredential|SetCredential|ImportCredential|PassEnvironment|\.env\b|token|secret|passw|"
    r"credential|api[-_ ]?key|\boauth|\blog-?ins?\b|sign-?in|\.ssh\b|\.gnupg|1password|agent\.db")
BARE_KEY_RE = re.compile(r"(?i)\bkeys?\b")  # unit files only: in a title "keys" are mostly keyboard keys
MONEY_RE = re.compile(r"(?i)\bmoney\b|payment|invoice|\bbank|stripe|plaid|openrouter|venice|elevenlabs|openai|billing")
HARNESS_RE = re.compile(
    r"(?i)harness|(?<![a-z])omp(?![a-z])|(?<![a-z])(?:fm|mc)-|firstmate|\bchief\b|claude|agents\.md|skill|discord-bot|herdr|autogrind|"
    r"failover|\bagent\b")
# A unit file installs without the owner only in this plain form (decide_install); every other key, value form or
# character goes to the owner. An allowlist, because systemd syntax has too many ways to start or write something else.
_N = r"[0-9]+(?:ms|s|sec|min|h|d)?"
UNIT_KEYS: dict[str, dict[str, str]] = {
    "Unit": {"Description": r".+", "Documentation": r"https://\S+", "After": r"[a-z0-9@._ -]+",
             "Wants": r"network-online\.target", "Requires": r"network-online\.target",
             "StartLimitIntervalSec": _N, "StartLimitBurst": _N},
    "Service": {"Type": r"simple|exec|oneshot|notify", "WorkingDirectory": r"\S+", "ExecStart": r".+",
                "Restart": r"no|on-failure|always|on-abnormal", "RestartSec": _N, "TimeoutStartSec": _N, "TimeoutStopSec": _N,
                "RuntimeMaxSec": _N, "RemainAfterExit": r"yes|no|true|false", "Nice": r"[0-9]+", "UMask": r"0?077|0?027|0?022",
                "MemoryMax": r"[0-9]+[KMG]?", "CPUQuota": r"[0-9]+%", "NoNewPrivileges": r"yes|true", "PrivateTmp": r"yes|true",
                "Environment": r"(?:NODE_ENV=[a-z]+|PORT=[0-9]+|HOST=(?:127\.0\.0\.1|localhost)|TZ=[A-Za-z_/]+)"},
    "Timer": {"OnCalendar": r"[A-Za-z0-9*:,./ -]+", "OnBootSec": _N, "OnStartupSec": _N, "OnActiveSec": _N, "OnUnitActiveSec": _N,
              "OnUnitInactiveSec": _N, "Persistent": r"yes|no|true|false", "AccuracySec": _N, "RandomizedDelaySec": _N,
              "Unit": UNIT_RE.pattern},
    "Install": {"WantedBy": r"default\.target|timers\.target"},
}
# Units that use a unit, as `systemctl show` lists them.
USERS = ("TriggeredBy", "RequiredBy", "RequisiteOf", "WantedBy", "BoundBy", "PartOf", "ConsistsOf", "UpheldBy", "OnFailureOf",
         "OnSuccessOf")
REPEATABLE = {"OnCalendar", "Environment"}
INTERPRETERS = ("/usr/bin/node", "/usr/bin/python3", "%h/.local/share/mise/shims/bun", "%h/.local/share/mise/shims/node")
REPO_FILE_RE = re.compile(r"(?:[A-Za-z0-9_][A-Za-z0-9._-]*/)*[A-Za-z0-9_][A-Za-z0-9._-]*")
PLAIN_ARG_RE = re.compile(r"[A-Za-z0-9_=:,-][A-Za-z0-9_=:,.-]*")
DANGEROUS_RISKS = ("orders", "arming", "engine-deploy", "secrets", "destructive", "risk-settings", "money", "paid-cost")

WHY = {
    "trading": "it touches trading or a broker machine",
    "keys": "it touches keys or a sign-in",
    "money": "it can cost or move money",
    "harness": "it changes how your agents run",
    "data": "it changes stored data",
    "unclear": "I cannot prove that it is routine",
}


# ------------------------------------------------------------------ request

def parse_step(text: str) -> dict[str, Any]:
    """The request in a `hostStep` field. Raises ValueError on anything outside the exact grammar."""
    try:
        words = shlex.split(str(text or ""))
    except ValueError as e:
        raise ValueError(f"hostStep: {e}") from None
    if not words:
        raise ValueError("hostStep is empty")
    op, rest = words[0], words[1:]
    if op == "dashboard-deploy":
        if len(rest) != 1 or not SHA_RE.fullmatch(rest[0]):
            raise ValueError("use: dashboard-deploy <commit sha>")
        return {"op": op, "sha": rest[0]}
    if op == "install-units":
        if len(rest) < 3 or not re.fullmatch(r"[A-Za-z0-9._-]+", rest[0]) or not SHA_RE.fullmatch(rest[1]):
            raise ValueError("use: install-units <repo name> <commit sha> <unit path in repo> [...]")
        paths = rest[2:]
        names = [os.path.basename(p) for p in paths]
        if len(paths) > MAX_UNITS or len(set(names)) != len(names) or not all(
                REPO_PATH_RE.fullmatch(p) and ".." not in p for p in paths):
            raise ValueError(f"install-units takes 1 to {MAX_UNITS} different .service or .timer paths in the repo")
        return {"op": op, "repo": rest[0], "sha": rest[1], "paths": paths}
    if op == "remove-units":
        if not rest or len(rest) > MAX_UNITS or len(set(rest)) != len(rest) or not all(
                (UNIT_RE.fullmatch(n) or BAK_RE.fullmatch(n)) and ".." not in n for n in rest):
            raise ValueError(f"remove-units takes 1 to {MAX_UNITS} different unit file names (.service, .timer, .bak copies)")
        return {"op": op, "units": rest}
    raise ValueError("hostStep takes dashboard-deploy, install-units or remove-units")


def step_text(card: dict[str, Any] | None) -> str:
    """The step a card asks for, "" when none. A `service-deploy` card with the usual title "Deploy mc-dashboard
    <sha>" asks for that deploy too; like every request it only names a commit, and the facts decide."""
    c = card or {}
    if not isinstance(c.get("id"), str) or not CARD_RE.fullmatch(c["id"]):
        return ""  # no path-like id gets near the records
    t = str(c.get("hostStep") or "").strip()
    if t:
        return t
    if str(c.get("risk") or "").strip().lower() == "service-deploy":
        m = _DASH_TITLE.match(str(c.get("t") or "").strip())
        if m:
            return f"dashboard-deploy {m.group(1).lower()}"
    return ""


def job_hint(cid: str) -> str:
    """The line in a sandboxed job's prompt (mc-spawn) that says how to ask for a step."""
    return (f" A step on the rig that your sandbox cannot do: ask for it with mc field {cid} hostStep \"<step>\", where"
            " <step> is install-units <repo> <merged sha> <unit path in repo>..., remove-units <unit file>... or"
            " dashboard-deploy <merged sha>. The host checks the facts, does it or asks the owner, and writes the result to"
            f" ~/.local/state/mc-spawn/host-steps/{cid}.json within about 10 min (state done, waiting, failed, invalid or"
            " owner). Do not ask the owner yourself before you have that result; words such as \"routine\" change nothing."
            " The cleanup of test leftovers (test files, containers, processes) and a test run outside your sandbox are no owner"
            " question either: write a blocked receipt in this form: \"Left: delete the test files in <path> and the test container <name>, outside the job sandbox.\""
            " or \"Left: run the e2e tests outside the job sandbox.\" The host decides it.")


def deploys_card(card: dict[str, Any], rec: dict[str, Any]) -> bool:
    """True when the done step `rec` is the dashboard deploy that the card's title names: only that ends the wait for
    the owner's release of a service-deploy card."""
    m = _DASH_TITLE.match(str(card.get("t") or "").strip())
    words = str(rec.get("step") or "").split(" ")
    if not m or words[0] != "dashboard-deploy" or len(words) != 2:
        return False
    a, b = m.group(1).lower(), words[1]
    return a.startswith(b) or b.startswith(a)


def step_key(cid: str, text: str) -> str:
    return hashlib.sha256(f"{cid}\n{text}".encode()).hexdigest()[:16]


# ------------------------------------------------------------------ host-only records

def records_dir(home: str | None = None) -> str:
    # No environment override (see mc_release_store.releases_dir).
    return os.path.join(home or os.path.expanduser("~"), STATE_REL, "host-steps")


def _read_record(p: str) -> dict[str, Any]:
    try:
        if os.path.islink(p):
            return {}
        with open(p, encoding="utf-8") as f:
            r = json.load(f)
    except (OSError, ValueError):
        return {}
    return r if isinstance(r, dict) and isinstance(r.get("card"), str) and CARD_RE.fullmatch(r["card"]) else {}


def load_record(cid: str, home: str | None = None) -> dict[str, Any]:
    """The record of the card's latest step."""
    if not CARD_RE.fullmatch(cid or ""):
        return {}
    r = _read_record(os.path.join(records_dir(home), f"{cid}.json"))
    return r if r.get("card") == cid else {}


def save_record(rec: dict[str, Any], home: str | None = None) -> None:
    """Write a record. A step of the same card that changed something keeps its own file, so its Undo keeps working."""
    if os.environ.get("MC_ISOLATE_ACTIVE") == "1":
        raise PermissionError("host step records are written only on the host")
    if not isinstance(rec.get("card"), str) or not CARD_RE.fullmatch(rec["card"]):  # a job writes card ids; one with "/" would be a path
        raise ValueError(f"bad card id: {str(rec.get('card'))[:80]!r}")
    d = records_dir(home)
    os.makedirs(d, mode=0o700, exist_ok=True)
    p = os.path.join(d, rec.get("file") or f"{rec['card']}.json")
    if not rec.get("file"):
        old = _read_record(p)
        if old.get("op") and old.get("key") != rec["key"]:
            old["file"] = f"{old['card']}~{old['key']}.json"  # "~" is in no card id
            _write_json(os.path.join(d, old["file"]), old)
    _write_json(p, rec)


def _write_json(p: str, v: Any) -> None:
    tmp = f"{p}.tmp{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(v, f, indent=1)
    os.replace(tmp, p)


def reversed_marks(home: str) -> set[str]:
    """What the owner reversed ("install toolbox.service", "dashboard <sha>"): agents never decide that again."""
    p = os.path.join(records_dir(home), "reversed", "marks.json")
    if not os.path.lexists(p):
        return set()
    with open(p, encoding="utf-8") as f:  # unreadable = an error = the step waits
        return set(json.load(f))


def _mark_reversed(home: str, marks: list[str]) -> None:
    os.makedirs(os.path.join(records_dir(home), "reversed"), mode=0o700, exist_ok=True)
    _write_json(os.path.join(records_dir(home), "reversed", "marks.json"), sorted(reversed_marks(home) | set(marks)))


def step_state(card: dict[str, Any] | None, home: str | None = None) -> tuple[str, dict[str, Any]]:
    """(state, record) for mc-autogrind: "" no step, "pending" not decided or still running, else the record's state:
    done, owner, failed, undone, invalid."""
    text = step_text(card)
    if not text:
        return "", {}
    rec = load_record(str((card or {}).get("id") or ""), home)
    if rec.get("key") != step_key(str((card or {}).get("id") or ""), text):
        return "pending", {}
    st = str(rec.get("state") or "")
    return (st if st in FINAL else "pending"), rec


# ------------------------------------------------------------------ host access (tests replace this class)

class Host:
    """Everything the decision reads and the step changes."""

    def __init__(self, home: str | None = None):
        self.home = os.path.realpath(home or os.path.expanduser("~"))
        self.state = os.path.join(self.home, STATE_REL)
        self.unit_dir = os.path.join(self.home, UNIT_DIR_REL)
        self.system_unit_dirs = ("/usr/lib/systemd/user", "/usr/local/lib/systemd/user", "/etc/systemd/user",
                                 "/usr/share/systemd/user")
        self.service_repos = SERVICE_REPOS
        self.dashboard = (DASHBOARD_REL, DASHBOARD_ORIGIN)
        self.settle_s = 20.0
        self.git_bin = "/usr/bin/git" if os.path.exists("/usr/bin/git") else "git"

    def systemctl(self, *args: str) -> tuple[int, str]:
        p = subprocess.run(["systemctl", "--user", "--no-pager", *args], capture_output=True, text=True, timeout=60)
        return p.returncode, (p.stdout or "") + (p.stderr if p.returncode else "")

    def ran_since(self, unit: str, days: int) -> bool:
        """True when the journal shows the unit in the last `days` days, or when it cannot be read."""
        p = subprocess.run(["journalctl", "--user", "-u", unit, "--since", f"-{days}d", "-n", "1", "-q", "-o", "cat"],
                           capture_output=True, text=True, timeout=60)
        return p.returncode != 0 or bool(p.stdout.strip())

    def journal_days(self) -> float:
        """How many days back the user journal goes (it is capped by size, so this can be hours)."""
        p = subprocess.run(["journalctl", "--user", "-q", "-o", "short-unix", "--lines=+1"], capture_output=True, text=True, timeout=60)
        m = re.match(r"\d+(?:\.\d+)?", p.stdout)
        return (self.now() - float(m.group(0))) / 86400 if p.returncode == 0 and m else 0.0

    def ci(self, origin: str, sha: str) -> str:
        """"green", "red", "none" (the commit has no checks) or "unknown" (running or not readable)."""
        if origin.startswith("gitlab-rig:"):
            env = {**os.environ, "OMP_GITLAB_PROJECT": origin.split(":", 1)[1].replace("/", "%2F")}
            p = subprocess.run(["bash", os.path.join(HERE, "ci-green.sh"), sha], capture_output=True, text=True,
                               timeout=60, env=env)
            if p.returncode in (0, 1):
                return "green" if p.returncode == 0 else "red"
            return "none" if "pipeline none" in p.stdout else "unknown"
        slug = origin.removeprefix("https://github.com/")
        p = subprocess.run(["gh", "api", f"repos/{slug}/commits/{sha}/check-runs?per_page=100"], capture_output=True,
                           text=True, timeout=60)
        try:
            runs = json.loads(p.stdout)["check_runs"] if p.returncode == 0 else None
        except (ValueError, KeyError, TypeError):
            runs = None
        if runs is None:
            return "unknown"
        if not runs:
            return "none"
        if any(r.get("status") != "completed" for r in runs):
            return "unknown"
        good = [r for r in runs if r.get("conclusion") == "success"]
        ok = all(r.get("conclusion") in ("success", "neutral", "skipped") for r in runs)
        return "green" if ok and good else "red"

    # -- trusted copy of a repo, fetched from the pinned origin (a job can write refs in the checkout's own .git)

    def mirror(self, name: str, origin: str, sha: str) -> tuple[str, str, str]:
        """(mirror dir, full sha, "") when `sha` is on the origin's default branch, else ("", "", why)."""
        import mc_host_gate as hg

        env = dict(os.environ)
        if origin.startswith("https://github.com/"):  # private repos: the host's own gh login, for this fetch only
            env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="credential.https://github.com.helper",
                       GIT_CONFIG_VALUE_0="!gh auth git-credential")
        ok, err, (head, ref) = hg._resolve_remote_head(origin, git_bin=self.git_bin, base_env=env)
        if not ok:
            return "", "", f"wait: the repo is not readable ({err})"
        d = os.path.join(records_dir(self.home), "mirrors", f"{name}.git")
        os.makedirs(os.path.dirname(d), mode=0o700, exist_ok=True)
        ok, err = hg._sync_trusted_mirror(d, origin, head, ref, git_bin=self.git_bin, base_env=env, sha=sha)
        if not ok:
            return "", "", f"wait: the repo is not readable ({err})"
        rc, full = self.git(d, "rev-parse", "--verify", "--quiet", f"{sha}^{{commit}}")
        full = full.strip()
        if rc != 0 or not re.fullmatch(r"[0-9a-f]{40}", full):
            return "", "", f"commit {sha[:12]} is not in the repo"
        if self.git(d, "merge-base", "--is-ancestor", full, head)[0] != 0:
            return "", "", f"commit {sha[:12]} is not merged"
        return d, full, ""

    def git(self, mirror: str, *args: str, env: dict[str, str] | None = None) -> tuple[int, str]:
        import mc_host_gate as hg

        p = subprocess.run([*hg._mirror_git_prefix(self.git_bin, mirror), *args], capture_output=True, text=True,
                           errors="replace", timeout=60, env={**hg._clean_git_env(None), **(env or {})})
        return p.returncode, p.stdout

    def checkout_matches(self, mirror: str, sha: str, checkout: str) -> bool:
        """True when every tracked file of `checkout` equals commit `sha` (the unit runs code from the checkout)."""
        with tempfile.TemporaryDirectory(prefix="mc-host-step-") as td:
            env = {"GIT_INDEX_FILE": os.path.join(td, "index"), "GIT_WORK_TREE": checkout,
                   "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "core.bare", "GIT_CONFIG_VALUE_0": "false"}
            if self.git(mirror, "read-tree", sha, env=env)[0] != 0:
                return False
            self.git(mirror, "update-index", "-q", "--refresh", env=env)
            rc, out = self.git(mirror, "diff-files", "--name-only", env=env)
            return rc == 0 and not out.strip()

    def deploy_dashboard(self, sha: str) -> tuple[int, str]:
        """Run the confined deploy op of mc_host_gate in this host process. No job gets its sandbox profile."""
        import mc_host_gate
        import mc_isolate
        import mc_push_broker

        checkout = os.path.realpath(os.path.join(self.home, self.dashboard[0]))
        common = os.path.join(checkout, ".git")
        info = mc_isolate.prepare_profile("service-deploy", state_dir=self.state, home=self.home)
        info = {**info, "repo_common_dirs": [common], "job_writable": [common]}
        broker = mc_push_broker.PushBrokerServer(info, allowed_common_dirs=frozenset({common}), state_dir=self.state)
        ours, theirs = socket.socketpair()
        out: list[str] = []
        code = [1]

        def read() -> None:
            import base64
            with ours.makefile("rb") as f:
                for line in f:
                    try:
                        fr = json.loads(line)
                    except ValueError:
                        continue
                    if fr.get("type") == "exit":
                        code[0] = int(fr.get("code", 1))
                    elif fr.get("b64"):
                        out.append(base64.b64decode(fr["b64"]).decode("utf-8", "replace"))

        t = threading.Thread(target=read, daemon=True)
        t.start()
        try:
            mc_host_gate.handle_host_op(
                broker, theirs, {"op": "mc-dashboard-deploy", "repo": checkout, "sha": sha}, time.monotonic())
        finally:
            theirs.close()
            t.join(10)
            ours.close()
            broker.stop()
        return code[0], "".join(out)[-1500:]

    # -- Discord

    def decided_url(self, cid: str, question: str, since_ms: float) -> str | None:
        """The report in the bot's own log (a reply can get lost after the bot posted), "reversed", or None."""
        try:
            with open(os.path.join(self.home, ".local", "share", "omp-discord-bot", "decisions.jsonl"), encoding="utf-8") as f:
                rows = f.readlines()[-400:]
        except OSError:
            return None
        for line in reversed(rows):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if isinstance(e, dict) and e.get("card") == cid and e.get("question") == question and e.get("kind") == "agent" \
                    and float(e.get("at") or 0) >= since_ms:
                return "reversed" if e.get("reversedAt") else f"message {e.get('messageId')}"
        return None

    def post(self, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        """(HTTP status, reply); status 0 = the bot did not answer."""
        req = urllib.request.Request(POST_URL, data=json.dumps(body, ensure_ascii=False).encode(),
                                     headers={"content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"{}")
            except ValueError:
                return e.code, {}
        except (OSError, ValueError):
            return 0, {}

    def asks(self) -> dict[str, Any]:
        try:
            with open(os.path.join(self.home, ASKS_REL), encoding="utf-8") as f:
                d = json.load(f)
        except (OSError, ValueError):
            return {}
        return d if isinstance(d, dict) else {}

    def now(self) -> float:
        return time.time()


# ------------------------------------------------------------------ decision

class Verdict:
    def __init__(self, kind: str, why: str = "", gate: str = "", **facts: Any):
        self.kind, self.why, self.gate, self.facts = kind, why, gate, facts  # routine | owner | invalid | wait | done


def _owner(gate: str, detail: str) -> Verdict:
    return Verdict("owner", f"{WHY[gate]} ({detail})", gate)


def _text_gate(text: str, *, unit: bool = True) -> tuple[str, str] | None:
    """First owner class that `text` names, else None. Checks can only ADD an owner question. `unit`: the text is a unit
    file (name and content); otherwise a card's stack, area and title."""
    import mc_gates

    checks = [("trading", TRADING_RE), ("keys", KEYS_RE), ("money", MONEY_RE)]
    if unit:
        checks += [("keys", BARE_KEY_RE), ("harness", HARNESS_RE)]
    for gate, rx in checks:
        m = rx.search(text)
        if m:
            return gate, m.group(0)
    g = mc_gates.gate_in_text(text)
    if g:
        kind = {"security": "keys", "money": "money", "paid-cost": "money", "deletion": "data", "database": "data",
                "harness": "harness"}.get(g[0], "unclear")
        return kind, g[1]
    return None


def card_gate(card: dict[str, Any], home: str | None = None) -> tuple[str, str] | None:
    """Owner class of the card itself: a dangerous risk value (card or host marker), a trading stack, or a title that
    names more than the step (mixed work)."""
    import mc_release_store

    cid = str(card.get("id") or "")
    for r in (str(card.get("risk") or "").strip().lower(), mc_release_store.host_risk(cid, home) or ""):
        if r in DANGEROUS_RISKS:
            return {"secrets": "keys", "money": "money", "paid-cost": "money", "destructive": "data"}.get(r, "trading"), f"risk {r}"
    return _text_gate(" ".join(str(card.get(k) or "") for k in ("stack", "area", "t")), unit=False)


class Ask(Exception):
    """Leave the decision to the owner."""

    def __init__(self, gate: str, detail: str):
        super().__init__(detail)
        self.gate, self.detail = gate, detail


def unit_entries(unit: str, text: str) -> list[tuple[str, str, str]]:
    """(section, key, value) of a unit file. Any syntax that systemd could read in another way than this parser
    (control characters, line continuation, unknown lines) raises Ask."""
    if re.search(r"[\x00-\x09\x0b-\x1f\x7f\x85\u2028\u2029]", text) or "\\" in text:
        raise Ask("unclear", f"{unit} has unusual characters")
    out, section = [], ""
    for line in text.split("\n"):
        s = line.strip(" ")
        if not s or s[0] in "#;":
            continue
        m = re.fullmatch(r"\[([A-Za-z-]+)\]", s)
        if m:
            section = m.group(1)
            continue
        m = re.fullmatch(r"([A-Za-z]+) *= *(.*)", s)
        if not m or not section:
            raise Ask("unclear", f"{unit} has a line that I cannot read")
        out.append((section, m.group(1), m.group(2)))
    return out


def _one(entries: list[tuple[str, str, str]], section: str, key: str, unit: str) -> str:
    vals = [v for sec, k, v in entries if sec == section and k == key]
    if len(vals) > 1:
        raise Ask("unclear", f"{unit} sets {key} twice")
    return vals[0] if vals else ""


def _timer_target(unit: str, entries: list[tuple[str, str, str]]) -> str:
    return _one(entries, "Timer", "Unit", unit) or unit[:-6] + ".service"


def _program_of(unit: str, entries: list[tuple[str, str, str]], checkout: str, home: str) -> str:
    """Path in the repo of the one program that an installed service starts. Raises Ask on every other form."""
    wd = _one(entries, "Service", "WorkingDirectory", unit)
    if wd and wd.replace("%h", home, 1).rstrip("/") != checkout:
        raise Ask("unclear", f"{unit} works in a folder outside its repo")
    words = _one(entries, "Service", "ExecStart", unit).split(" ")
    if words and words[0] in INTERPRETERS:
        words = words[1:]
    elif not words[0].startswith(("%h/", "/")):
        raise Ask("unclear", f"{unit} does not start a program of its repo")
    if not words or not words[0]:
        raise Ask("unclear", f"{unit} names no program")
    prog = words[0].replace("%h", home, 1) if words[0].startswith("%h/") else words[0]
    if prog.startswith(checkout + "/"):
        prog = prog[len(checkout) + 1:]
    elif prog.startswith("/") or not wd:
        raise Ask("unclear", f"{unit} starts a program outside its repo")
    if not REPO_FILE_RE.fullmatch(prog) or not all(PLAIN_ARG_RE.fullmatch(w) for w in words[1:]):
        raise Ask("unclear", f"{unit} starts its program in an unusual way")
    return prog


def _installed(host: Host, unit: str) -> str | None:
    """Text of the installed unit file, None when there is none. An empty file (systemd: masked), a link or a folder is
    no plain unit file and raises Ask."""
    p = os.path.join(host.unit_dir, unit)
    if not os.path.lexists(p):
        return None
    if os.path.islink(p) or not os.path.isfile(p):
        raise Ask("unclear", f"{unit} is a link or folder, not a plain file")
    try:
        with open(p, encoding="utf-8", newline="") as f:
            text = f.read()
    except UnicodeDecodeError:
        raise Ask("unclear", f"{unit} is no plain text") from None
    if not text.strip():
        raise Ask("unclear", f"{unit} is empty")
    return text


def _file_gate(unit: str, text: str) -> None:
    g = _text_gate(unit + "\n" + text)  # the raw text, comments too
    if g:
        raise Ask(g[0], f"{unit}: {g[1][:40]}")


def decide_install(host: Host, step: dict[str, Any]) -> Verdict:
    entry = host.service_repos.get(step["repo"])
    if not entry:
        raise Ask("unclear", f"{step['repo']} is not on the list of known everyday services")
    checkout, origin = os.path.join(host.home, entry[0]), entry[1]
    mirror, sha, err = host.mirror(step["repo"], origin, step["sha"])
    if err:
        return Verdict("wait", err[6:]) if err.startswith("wait: ") else Verdict("invalid", err)

    def blob(path: str) -> str | None:
        rc, text = host.git(mirror, "cat-file", "blob", f"{sha}:{path}")
        mode = host.git(mirror, "ls-tree", sha, "--", path)[1].split(" ", 1)[0]
        return text if rc == 0 and text.strip() and mode in ("100644", "100755") else None

    files: dict[str, str] = {}
    parsed: dict[str, list[tuple[str, str, str]]] = {}
    for p in step["paths"]:
        text, unit = blob(p), os.path.basename(p)
        if text is None:
            return Verdict("invalid", f"{p} is no plain file in commit {sha[:12]}")
        _file_gate(unit, text)
        files[unit], parsed[unit] = text, unit_entries(unit, text)

    def ours(text: str) -> bool:
        return bool(re.search(re.escape(checkout) + r"(?![\w.-])", text.replace("%h", host.home)))

    for unit, entries in parsed.items():
        kinds = {"Unit", "Install", "Timer" if unit.endswith(".timer") else "Service"}
        for n, (sec, k, v) in enumerate(entries):
            rx = UNIT_KEYS[sec].get(k) if sec in kinds else None
            if not rx or not re.fullmatch(rx, v):
                raise Ask("unclear", f"{unit} uses {k}")
            if k not in REPEATABLE and any(e[:2] == (sec, k) for e in entries[:n]):
                raise Ask("unclear", f"{unit} sets {k} twice")
        if any(os.path.lexists(os.path.join(d, unit)) for d in host.system_unit_dirs):
            raise Ask("unclear", f"{unit} would replace a system service")
        if os.path.lexists(os.path.join(host.unit_dir, unit + ".d")):
            raise Ask("unclear", f"{unit} has local changes on this machine")
        old = _installed(host, unit)
        if unit.endswith(".service"):
            prog = _program_of(unit, entries, checkout, host.home)
            code = blob(prog)
            if code is None:
                raise Ask("unclear", f"{unit} starts {prog}, which is not in commit {sha[:12]}")
            for gate, rx in (("trading", TRADING_RE), ("money", MONEY_RE)):
                m = rx.search(code)
                if m:
                    raise Ask(gate, f"{prog}: {m.group(0)[:40]}")
            if old is not None and not ours(old):
                raise Ask("unclear", f"another service already uses the name {unit}")
        else:
            svc = _timer_target(unit, entries)
            if svc not in files and not ours(_installed(host, svc) or ""):
                raise Ask("unclear", f"{unit} starts {svc}, which is not part of {step['repo']}")
            if old is not None and _timer_target(unit, unit_entries(unit, old)) != svc:
                raise Ask("unclear", f"another timer already uses the name {unit}")
    ci = host.ci(origin, sha)
    if ci == "unknown":
        return Verdict("wait", "the tests of this commit are not finished")
    if ci == "red":
        return Verdict("invalid", f"the tests of commit {sha[:12]} failed")
    if ci != "green":
        raise Ask("unclear", f"{step['repo']} has no automatic tests for this commit")
    if not host.checkout_matches(mirror, sha, checkout):
        raise Ask("unclear", f"the files of {step['repo']} on this machine differ from commit {sha[:12]}")
    if all(_installed(host, u) == t for u, t in files.items()):
        return Verdict("done", "these files are installed already")
    return Verdict("routine", files=files, sha=sha, repo=step["repo"], mirror=mirror, checkout=checkout,
                   marks=[f"install {u}" for u in sorted(files)])


def _own_programs(unit: str, entries: list[tuple[str, str, str]], home: str) -> list[str]:
    """Every program and existing file argument that an installed service names, "" for each command that is not a plain
    program or a known interpreter with its script (a wrapper can hide what it starts)."""
    tools = {t.replace("%h", home, 1) for t in INTERPRETERS} | {"/usr/bin/bash", "/bin/bash", "/usr/bin/sh", "/bin/sh"}
    wd = _one(entries, "Service", "WorkingDirectory", unit).lstrip("-").replace("%h", home, 1).rstrip("/")
    out: list[str] = []
    for sec, k, v in entries:
        if sec != "Service" or not k.startswith("Exec") or not v:
            continue
        words = [w.replace("%h", home, 1) if w.startswith("%h/") else w for w in v.lstrip("-@:+!").split(" ") if w]
        if words and words[0] in tools:
            words = words[1:]
            if words and REPO_FILE_RE.fullmatch(words[0]) and os.path.isfile(os.path.join(wd or "/nonexistent", words[0])):
                words[0] = os.path.join(wd, words[0])
        prog = words[0] if words else ""
        ok = prog.startswith(home + "/") and os.path.normpath(prog) == prog and not re.search(r"[%$'\"*?{}]", " ".join(words))
        out.append(prog if ok else "")
        for w in words[1:]:
            m = re.search(r"(?:^|=)([/.A-Za-z0-9_].*)$", w)
            f = os.path.join(wd or "/", m.group(1)) if m else ""
            if f and os.path.isfile(f):
                out.append(f)
    return out or [""]


def _job_writable(path: str, home: str) -> bool:
    import mc_isolate

    import mc_rename
    rel = mc_rename.rewrite(os.path.relpath(path, home), None)  # an old folder name is a link to the new folder
    return "-wt-" in rel or any(rel == r or rel.startswith(r + "/") for r in map(str, mc_isolate.HOME_RW_RELS))


def _program_gate(prog: str, home: str) -> tuple[str, str] | None:
    """Why the program of an unused unit keeps its unit file with the owner. The unit text alone can hide trading work
    behind a neutral name, so the program's own text is read. A program that is gone holds nothing."""
    if not prog:
        return "unclear", "its program is unknown"
    if _job_writable(prog, home) or _job_writable(os.path.realpath(prog), home):  # a job can change or delete it, so it proves nothing
        return "unclear", "its program is in a folder that jobs can change"
    if not os.path.lexists(prog):
        return None
    try:
        with open(prog, "rb") as f:
            raw = f.read(1_000_001)
    except OSError:
        return "unclear", "its program is not readable"
    if len(raw) > 1_000_000 or b"\0" in raw:
        return "unclear", "its program is not readable as text"
    m = TRADING_RE.search(os.path.realpath(prog) + "\n" + raw.decode("utf-8", "replace"))
    return ("trading", f"its program names {m.group(0)[:40]}") if m else None


def decide_remove(host: Host, step: dict[str, Any]) -> Verdict:
    units = step["units"]
    present = {}
    for u in units:
        text = _installed(host, u)
        if text is None:
            continue
        present[u] = text
        _file_gate(u, text)
        if BAK_RE.fullmatch(u):
            continue  # systemd never reads a .bak copy
        if os.path.lexists(os.path.join(host.unit_dir, u + ".d")):
            raise Ask("unclear", f"{u} has local changes on this machine")
        entries = unit_entries(u, text)
        if u.endswith(".service"):
            for prog in _own_programs(u, entries, host.home):
                why = _program_gate(prog, host.home)
                if why:
                    raise Ask(why[0], f"{u}: {why[1]}")
            # A service without a timer may be one that a person starts now and then: its silence must be proven.
            mains = _own_programs(u, [e for e in entries if not e[1].startswith("Exec") or e[1] == "ExecStart"], host.home)
            timers = {n: _installed(host, n) for n in units if n.endswith(".timer")}  # only a timer that exists counts
            retired = (mains != [""] and not any(os.path.lexists(m) for m in mains)) or any(
                t is not None and _timer_target(n, unit_entries(n, t)) == u for n, t in timers.items())
            if not retired and host.journal_days() < QUIET_DAYS:
                raise Ask("unclear", f"I cannot see when {u} ran last")
        else:
            svc = _timer_target(u, entries)
            if svc not in units and os.path.lexists(os.path.join(host.unit_dir, svc)):
                raise Ask("unclear", f"{u} starts {svc}, which stays")
        rc, out = host.systemctl("show", u, "-p", "LoadState,ActiveState,UnitFileState,FragmentPath," + ",".join(USERS))
        st = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
        if rc != 0 or not st.get("ActiveState"):
            return Verdict("wait", "the service manager did not answer")
        if st["ActiveState"] != "inactive" or st.get("UnitFileState") not in ("disabled", "static"):
            raise Ask("unclear", f"{u} is still in use ({st['ActiveState']}, {st.get('UnitFileState') or 'unknown'})")
        if st.get("FragmentPath") != os.path.join(host.unit_dir, u):
            raise Ask("unclear", f"{u} is not the file that this machine uses")
        users = {x for k in USERS for x in (st.get(k) or "").split()} - set(units)
        if users:
            raise Ask("unclear", f"{sorted(users)[0]} still needs {u}")
        if host.ran_since(u, QUIET_DAYS):
            raise Ask("unclear", f"{u} ran in the last {QUIET_DAYS} days")
    if not present:
        return Verdict("done", "these files are gone already")
    return Verdict("routine", files=present, units=list(present), marks=[f"remove {u}" for u in sorted(present)])


def _dashboard_sha(host: Host, folder: str) -> str:
    p = os.path.join(host.home, host.dashboard[0], folder, "DEPLOYED_SHA")
    try:
        with open(p, encoding="utf-8") as f:
            v = f.read(64).strip()
    except OSError:
        return ""
    return v if re.fullmatch(r"[0-9a-f]{40}", v) else ""


def decide_dashboard(host: Host, step: dict[str, Any]) -> Verdict:
    mirror, sha, err = host.mirror("mc-dashboard", host.dashboard[1], step["sha"])
    if err:
        return Verdict("wait", err[6:]) if err.startswith("wait: ") else Verdict("invalid", err)
    live = _dashboard_sha(host, "dist")
    if live and host.git(mirror, "merge-base", "--is-ancestor", sha, live)[0] == 0:
        return Verdict("done", f"version {sha[:7]} is live already")
    if not live or host.git(mirror, "cat-file", "-e", f"{live}^{{commit}}")[0] != 0:
        raise Ask("unclear", "the live version of the dashboard is unknown")
    if host.git(mirror, "diff", "--quiet", live, sha, "--", "traildepot/")[0] != 0:
        raise Ask("data", "the new version changes the dashboard's database setup")
    ci = host.ci(host.dashboard[1], sha)
    if ci == "unknown":
        return Verdict("wait", "the tests of this commit are not finished")
    if ci == "red":
        return Verdict("invalid", f"the tests of commit {sha[:12]} failed")
    if ci != "green":
        raise Ask("unclear", "this version has no test result")
    return Verdict("routine", sha=sha, live=live, marks=[f"dashboard {sha}"])


DECIDE = {"install-units": decide_install, "remove-units": decide_remove, "dashboard-deploy": decide_dashboard}


def decide(host: Host, card: dict[str, Any], text: str) -> Verdict:
    try:
        step = parse_step(text)
    except ValueError as e:
        return Verdict("invalid", str(e))
    g = card_gate(card, host.home)
    if g:
        return _owner(g[0], g[1][:60])
    try:
        v = DECIDE[step["op"]](host, step)
        if v.kind == "routine" and reversed_marks(host.home) & set(v.facts["marks"]):
            raise Ask("unclear", "you reversed this before")
    except Ask as a:
        return _owner(a.gate, a.detail)
    v.facts["op"] = step["op"]
    return v


# ------------------------------------------------------------------ report (plain words)

def _names(units: list[str]) -> str:
    return ", ".join(f"`{u}`" for u in units)


def describe(v: Verdict) -> dict[str, Any]:
    f = v.facts
    if f["op"] == "install-units":
        q = f"Install {_names(sorted(f['files']))} from {f['repo']} (version {f['sha'][:7]}) on the rig?"
        choice = "Yes, install it now"
        why = f"{f['repo']} is an everyday service, this version is merged and its tests passed; the old files are kept"
        src = [f"{f['repo']} {f['sha'][:12]}"]
    elif f["op"] == "remove-units":
        q = f"Clean up {_names(f['units'])} on the rig?"
        choice = "Yes, clean up now"
        why = f"nothing on the rig uses {'it' if len(f['units']) == 1 else 'them'}; a copy is kept in a backup folder"
        src = ["service state on the rig"]
    else:
        q = f"Put version {f['sha'][:7]} of the Chief dashboard live?"
        choice = "Yes, put it live now"
        why = "this version is merged and its tests passed; the version before it is kept"
        src = [f"mc-dashboard {f['sha'][:12]}"]
    return {"question": q, "choice": choice, "why": why, "sources": src, "options": [KEEP_LABEL, UNDO_LABEL]}


# ------------------------------------------------------------------ do and undo

def _write_unit(path: str, text: str) -> None:
    tmp = f"{path}.tmp{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    os.replace(tmp, path)


def _backup_dir(host: Host, cid: str) -> str:
    d = os.path.join(records_dir(host.home), "backup", f"{cid}-{int(host.now())}")
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d


def _show(host: Host, unit: str) -> tuple[str, str, str]:
    """(ActiveState, UnitFileState, Result)"""
    st = dict(line.split("=", 1) for line in host.systemctl("show", unit, "-p", "ActiveState,UnitFileState,Result")[1].splitlines()
              if "=" in line)
    return st.get("ActiveState", ""), st.get("UnitFileState", ""), st.get("Result", "")


def _put(host: Host, unit: str, text: str | None) -> None:
    p = os.path.join(host.unit_dir, unit)
    if text is not None:
        _write_unit(p, text)
    elif os.path.lexists(p):
        os.unlink(p)


def _files_now(host: Host, rec: dict[str, Any]) -> dict[str, str | None]:
    """The current text of the step's files. Raises when a file is neither as before the step nor as the step left it:
    somebody changed it later, and putting the old one back would lose that change."""
    now = {}
    for u, f in rec["files"].items():
        try:
            now[u] = _installed(host, u)
        except Ask as a:
            raise RuntimeError(a.detail) from None
        if now[u] not in (f["old"], f["new"]):
            raise RuntimeError(f"{u} was changed later, so nothing was put back")
    return now


def do_install(host: Host, rec: dict[str, Any], v: Verdict) -> None:
    files: dict[str, str] = v.facts["files"]
    for u, text in files.items():
        active, enabled, _ = _show(host, u)
        rec["files"][u] = {"old": _installed(host, u), "new": text, "active": active == "active", "enabled": enabled == "enabled"}
        if rec["files"][u]["old"] is not None:
            shutil.copy2(os.path.join(host.unit_dir, u), os.path.join(rec["backup"], u), follow_symlinks=False)
    save_record(rec, host.home)  # the undo data is on disk before the first change
    for u, text in files.items():
        _put(host, u, text)
    rc, out = host.systemctl("daemon-reload")
    if rc != 0:
        raise RuntimeError(f"daemon-reload: {out.strip()[:200]}")
    # The report took time: the program files must still be the checked commit when they start.
    if not host.checkout_matches(v.facts["mirror"], v.facts["sha"], v.facts["checkout"]):
        raise RuntimeError(f"the files of {v.facts['repo']} changed during the check")
    watch = []
    for u in sorted(files, key=lambda n: n.endswith(".timer")):
        if any(sec == "Install" for sec, _k, _v in unit_entries(u, files[u])):
            rc, out = host.systemctl("enable", u)
            if rc != 0:
                raise RuntimeError(f"enable {u}: {out.strip()[:200]}")
        elif not rec["files"][u]["active"]:
            continue
        rc, out = host.systemctl("--no-block", "restart", u)
        if rc != 0:
            raise RuntimeError(f"start {u}: {out.strip()[:200]}")
        watch.append(u)
    end = time.monotonic() + host.settle_s
    while True:
        for u in watch:
            active, _e, result = _show(host, u)
            if active not in ("active", "activating", "inactive", "reloading") or result not in ("", "success"):
                raise RuntimeError(f"{u} did not start")
        if time.monotonic() >= end:
            return
        time.sleep(min(2.0, max(0.0, end - time.monotonic())))


def undo_install(host: Host, rec: dict[str, Any]) -> None:
    _files_now(host, rec)
    for u, f in rec["files"].items():
        if not f["enabled"]:
            host.systemctl("disable", u)
        if not f["active"]:
            host.systemctl("stop", u)
        _put(host, u, f["old"])
    host.systemctl("daemon-reload")
    for u, f in rec["files"].items():
        host.systemctl("reset-failed", u)
        if f["active"]:
            rc, out = host.systemctl("restart", u)
            if rc != 0:
                raise RuntimeError(f"{u}: {out.strip()[:200]}")


def do_remove(host: Host, rec: dict[str, Any], v: Verdict) -> None:
    for u, text in v.facts["files"].items():
        shutil.copy2(os.path.join(host.unit_dir, u), os.path.join(rec["backup"], u), follow_symlinks=False)
        rec["files"][u] = {"old": text, "new": None}
    save_record(rec, host.home)
    if _files_now(host, rec) != v.facts["files"]:
        raise RuntimeError("a file changed during the check")
    for u in rec["files"]:
        _put(host, u, None)
    rc, out = host.systemctl("daemon-reload")
    if rc != 0:
        raise RuntimeError(f"daemon-reload: {out.strip()[:200]}")


def undo_remove(host: Host, rec: dict[str, Any]) -> None:
    for u, now in _files_now(host, rec).items():
        if now is None:
            _put(host, u, rec["files"][u]["old"])
    host.systemctl("daemon-reload")


def do_dashboard(host: Host, rec: dict[str, Any], v: Verdict) -> None:
    rec["live"], rec["sha"] = v.facts["live"], v.facts["sha"]
    save_record(rec, host.home)
    rc, out = host.deploy_dashboard(v.facts["sha"])
    if rc != 0 or _dashboard_sha(host, "dist") != v.facts["sha"]:
        tail = [x.strip() for x in out.splitlines() if x.strip()]
        raise RuntimeError(tail[-1][:300] if tail else f"exit {rc}")


def undo_dashboard(host: Host, rec: dict[str, Any]) -> None:
    root = os.path.join(host.home, host.dashboard[0])
    dist, prev, keep = (os.path.join(root, n) for n in ("dist", "dist.prev", "dist.undo"))
    with open(os.path.join(host.state, "mc-dashboard-deploy.lock"), "a") as lk:
        fcntl.flock(lk, fcntl.LOCK_EX)
        if _dashboard_sha(host, "dist") == rec.get("live", _dashboard_sha(host, "dist")):
            return  # the deploy never replaced the live version
        if _dashboard_sha(host, "dist.prev") != rec["live"] or _dashboard_sha(host, "dist") not in ("", rec["sha"]):
            raise RuntimeError("a newer version is live, so the old one was not put back")
        if os.path.lexists(keep):
            shutil.rmtree(keep)
        if os.path.lexists(dist):  # missing when the deploy died between its two renames
            os.rename(dist, keep)
        os.rename(prev, dist)
        if os.path.lexists(keep):
            os.rename(keep, prev)
        rc, out = host.systemctl("restart", "mc-front.service")
        if rc != 0:
            raise RuntimeError(f"restart: {out.strip()[:200]}")


DO = {"install-units": do_install, "remove-units": do_remove, "dashboard-deploy": do_dashboard}
UNDO = {"install-units": undo_install, "remove-units": undo_remove, "dashboard-deploy": undo_dashboard}


def _notice(host: Host, cid: str, text: str) -> None:
    host.post({"channel": CHIEF_CHANNEL, "card": cid, "status": True, "toJob": True, "text": text})


def _settle(host: Host, rec: dict[str, Any], state: str, why: str = "") -> str:
    rec.update(state=state, at=int(host.now()), **({"why": why} if why else {}))
    save_record(rec, host.home)
    return state


def process(host: Host, card: dict[str, Any]) -> str:
    """Decide and do the step of one card. Returns the new record state."""
    cid, text = str(card.get("id") or ""), step_text(card)
    key = step_key(cid, text)
    old = load_record(cid, host.home)
    if old.get("key") != key:
        old = {}
    if old.get("state") in FINAL:
        return old["state"]
    now = host.now()
    rec = {"card": cid, "key": key, "step": text, "at": int(now), "since": old.get("since") or int(now), "why": "", "gate": "",
           "posted": old.get("posted")}
    try:
        v = decide(host, card, text)
    except Exception as e:  # noqa: BLE001 - a broken check waits like an unknown result, and ends at the owner
        v = Verdict("wait", f"a check failed: {type(e).__name__}: {str(e)[:160]}")
    if v.kind == "wait" and now - rec["since"] > WAIT_MAX_S:
        v = _owner("unclear", v.why)
    rec["gate"] = v.gate
    if v.kind != "routine":
        rec["noop"] = v.kind == "done"
        return _settle(host, rec, {"wait": "waiting"}.get(v.kind, v.kind), v.why)
    d = describe(v)
    # The report goes out before the step. A lost reply is found again in the bot's log, so nothing is posted twice.
    tried = rec["posted"] if (rec["posted"] or {}).get("question") == d["question"] else None
    url = host.decided_url(cid, d["question"], tried["at"]) if tried else None
    if url == "reversed":
        _mark_reversed(host.home, v.facts["marks"])
        o = _owner("unclear", "you reversed this before")
        rec["gate"] = o.gate
        return _settle(host, rec, "owner", o.why)
    if not url:
        if tried and tried["n"] >= MAX_POSTS:
            o = _owner("unclear", "Discord does not answer, so I cannot report it")
            rec["gate"] = o.gate
            return _settle(host, rec, "owner", o.why)
        rec["posted"] = {"question": d["question"], "at": tried["at"] if tried else int(now * 1000), "n": (tried["n"] if tried else 0) + 1}
        save_record({**rec, "state": "waiting"}, host.home)
        status, res = host.post({"channel": CHIEF_CHANNEL, "card": cid, "decided": d})
        if status == 0 or status >= 500:
            return _settle(host, rec, "waiting", "Discord does not answer, so the step cannot be reported")
        if status != 200 or not res.get("ok"):
            o = _owner("unclear", "the bot kept this decision for you")
            rec["gate"] = o.gate
            return _settle(host, rec, "owner", o.why)
        url = res.get("url")
    rec.update(op=v.facts["op"], question=d["question"], choice=d["choice"], url=url, marks=v.facts["marks"],
               postedAt=rec["posted"]["at"], backup=_backup_dir(host, cid), files={})
    _settle(host, rec, "running")
    try:
        DO[rec["op"]](host, rec, v)
    except Exception as e:  # noqa: BLE001 - every failure is rolled back and reported
        return _fail(host, rec, str(e) or type(e).__name__)
    return _settle(host, rec, "done")


def _fail(host: Host, rec: dict[str, Any], why: str) -> str:
    back = "The old state is back."
    try:
        UNDO[rec["op"]](host, rec)
    except Exception as e:  # noqa: BLE001
        back = f"The old state is NOT fully back: {str(e)[:200]}. Backup: {rec.get('backup')}"
    _settle(host, rec, "failed", why[:400])
    _notice(host, rec["card"], f"❌ This step did not work: {rec.get('question')}\nReason: {why[:300]}\n{back}")
    return "failed"


def undo_due(recs: list[dict[str, Any]], asks: dict[str, Any]) -> list[dict[str, Any]]:
    """The done steps whose Reverse menu the owner answered with an "Undo it" button. One menu undoes one step: the
    newest one of the card that asked this question before the menu came."""
    out: list[dict[str, Any]] = []
    for s in [*(asks.get("sets") or []), *(asks.get("closed") or [])]:
        if not isinstance(s, dict) or s.get("answerVia") not in ("pick", "other") or s.get("cancelled") or not isinstance(s.get("createdAt"), (int, float)):
            continue
        for q in s.get("questions") or []:
            # Typed "undo it, it broke my mail" is stored as [UNDO_LABEL, "Other: ..."]: it undoes too. An undo is always the safe side.
            if not isinstance(q, dict) or ((s.get("answers") or {}).get(q.get("id")) or [None])[0] != UNDO_LABEL:
                continue
            asked = [r for r in recs if r.get("question") and r["card"] == s.get("card") and r["question"] in str(q.get("question") or "")
                     and r.get("postedAt", 0) < s["createdAt"]]
            last = max(asked, key=lambda r: r["postedAt"], default=None)
            if last and last.get("state") == "done" and last not in out:
                out.append(last)
    return out


def _records(home: str) -> list[dict[str, Any]]:
    try:
        names = sorted(os.listdir(records_dir(home)))
    except OSError:
        return []
    return [r for r in (_read_record(os.path.join(records_dir(home), n)) for n in names if n.endswith(".json")) if r]


def undo(host: Host, rec: dict[str, Any]) -> str:
    _mark_reversed(host.home, rec.get("marks") or [])  # first: whatever happens below, agents never decide this again
    try:
        UNDO[rec["op"]](host, rec)
    except Exception as e:  # noqa: BLE001
        _settle(host, rec, "failed", f"undo failed: {str(e)[:300]}")
        _notice(host, rec["card"], f"❌ The undo did not work: {rec['question']}\nReason: {str(e)[:300]}\nBackup: {rec.get('backup')}")
        return "failed"
    _settle(host, rec, "undone", "you reversed it")
    _notice(host, rec["card"], f"↩️ Undone, the old state is back: {rec['question']}")
    return "undone"


# ------------------------------------------------------------------ entry points

def due(cards: list[dict[str, Any]], home: str | None = None) -> list[dict[str, Any]]:
    """Cards whose step is not decided or not finished."""
    return [c for c in cards or () if isinstance(c, dict) and c.get("s") not in ("done", "paused", "blocked")
            and step_state(c, home)[0] == "pending"]


def run(host: Host, cards: list[dict[str, Any]]) -> dict[str, str]:
    """One pass: clean up after a killed run, undo what the owner reversed, then at most MAX_PER_RUN steps."""
    if os.environ.get("MC_ISOLATE_ACTIVE") == "1":
        raise PermissionError("host steps run only on the host")
    os.makedirs(records_dir(host.home), mode=0o700, exist_ok=True)
    out: dict[str, str] = {}
    with open(os.path.join(records_dir(host.home), "run.lock"), "w") as lk:
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return out
        recs = _records(host.home)
        for rec in recs:
            if rec.get("state") == "running":  # this run holds the lock, so the run that wrote it is dead
                out[rec["card"]] = _fail(host, rec, "the step stopped before it was finished")
        for rec in undo_due(recs, host.asks()):
            out[rec["card"]] = undo(host, rec)
        did = 0
        for c in due(cards, host.home):
            if did >= MAX_PER_RUN:
                break
            try:
                out[c["id"]] = process(host, c)
            except Exception as e:  # noqa: BLE001 - one card must not stop the others; the next tick tries again
                print(f"host step {c.get('id')}: {type(e).__name__}: {str(e)[:300]}", file=sys.stderr)
                continue
            did += out[c["id"]] in ("done", "failed")
    return out


def kick(cards: list[dict[str, Any]], *, dry_run: bool = False, host: Host | None = None, runner: Any = None) -> list[str]:
    """Called by mc-autogrind each tick with the cards that no owner hold, wait or blocker stops: start `run` for them as
    its own user unit (a deploy takes longer than the tick may). Returns the card ids. The fixed unit name keeps it to
    one run."""
    host = host or Host()
    ids = [str(c["id"]) for c in due(cards, host.home)]
    recs = _records(host.home)
    asks = host.asks() if any(r.get("state") == "done" for r in recs) else {}
    more = [r["card"] for r in recs if r.get("state") == "running"] + [r["card"] for r in undo_due(recs, asks)]
    if (ids or more) and not dry_run:
        (runner or subprocess.run)(
            ["systemd-run", "--user", "--collect", "--quiet", "--unit=mc-host-steps", "--property=RuntimeMaxSec=2700",
             f"--setenv=PATH={SYSTEM_PATH}", "/usr/bin/python3",
             os.path.join(HERE, "mc_host_steps.py"), "run", *ids], capture_output=True, text=True, timeout=30)
    return ids + more


def _cards() -> list[dict[str, Any]]:
    p = os.environ.get("MC_ITEMS") or os.path.expanduser("~/Documents/reports/web/chief/items.json")
    with open(p, encoding="utf-8") as f:
        d = json.load(f)
    return [c for c in d.get("items") or [] if isinstance(c, dict) and c.get("id")]


def main(argv: list[str]) -> int:
    if argv[:1] == ["run"]:
        for cid, st in run(Host(), [c for c in _cards() if c["id"] in argv[1:]]).items():
            print(f"{cid}: {st}")
        return 0
    if len(argv) == 2 and argv[0] == "again":
        rec = load_record(argv[1])
        if rec.get("state") not in FINAL or rec["state"] == "done":
            print(f"{argv[1]}: nothing to decide again ({rec.get('state') or 'no record'})")
            return 1
        save_record({**rec, "key": "again"})
        print(f"{argv[1]}: decided again on the next tick")
        return 0
    if len(argv) == 2 and argv[0] in ("check", "show"):
        if argv[0] == "show":
            print(json.dumps(load_record(argv[1]), indent=1, ensure_ascii=False))
            return 0
        card = next((c for c in _cards() if c["id"] == argv[1]), None)
        text = step_text(card)
        if not text:
            print(f"{argv[1]}: no host step")
            return 1
        v = decide(Host(), card or {}, text)
        print(json.dumps({"step": text, "verdict": v.kind, "why": v.why,
                          **({"report": describe(v)} if v.kind == "routine" else {})}, indent=1, ensure_ascii=False))
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
