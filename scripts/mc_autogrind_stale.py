"""Stale-setup probes, findings, and auto-rescope helpers for mc-autogrind (P0-3)."""
import bisect
import json
import os
import re
import subprocess
import time

import mc_decisions
import mc_releasable


def _call(deps, name, default_fn, *args, **kwargs):
    """Dispatch intra-module calls through deps so monkeypatches and pure-DI fakes both work."""
    fn = getattr(deps, name, None)
    return fn(*args, **kwargs) if fn is not None else default_fn(*args, deps=deps, **kwargs)


PATH_RE = re.compile(r"(?<![\w/.-])((?:~|/home/[\w.-]+)/[\w.@+-]+(?:/[\w.@+-]+)*)")

# Card omp-task-overlay-repair (2026-11-22): a name followed by `(` or `.<word>` is code or a file name, never a unit
# ("os.path.join(HERE, …)", "x.service.ts"); a drop-in folder ("x.service.d") still names its unit. CODE_RECEIVERS
# below drops "os.path" / "opts.socket" written alone.
UNIT_RE = re.compile(r"(?<![\w/.-])([\w@][\w@.-]*\.(?:service|timer|path|socket))\b(?!\(|\.(?!(?:d|wants|requires)\b)[A-Za-z_])")

# Code objects whose .path / .socket attribute reads like a unit name; a real unit is never named this way.
CODE_RECEIVERS = {"os", "sys", "self", "this", "cls", "pathlib", "posixpath", "ntpath", "path", "url", "req", "res",
                  "request", "response", "ctx", "conn", "client", "server", "window", "document", "module", "exports",
                  "event", "http", "https", "net", "tls", "dgram", "args", "opts", "options", "config", "cfg", "file",
                  "obj", "p", "f"}

# "mc-spawned", "mc-spawning", "mc-spawns": a verb form of an existing tool's name is that tool, not a gone one.
# Only verb endings: "mc-reviewer" or "mc-relayd" can be real tools of their own.
TOOL_SUFFIXES = ("ing", "ed", "s")

CARD_RE = re.compile(r"\bcards? `?([a-z0-9][a-z0-9]+(?:-[a-z0-9]+)+)`?")

# Card fm-ask-close-and-stale-host (Chief 2026-11-20): only a real `ssh <host>` command (in a code span or code block,
# at command position) or a `Host: <name>` field names an ssh host. Prose is never a host: card vertex-status-b5-shell-admin
# was held as "ssh host gave is not configured" from the table text "ssh gave no answer".
SSH_OPT = r"(?:-[46AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOoPpQRSWw]\s*[^\s`]+|-[46AaCfGgKkMNnqsTtVvXxYy]+)"

HOST_NAME = r"([A-Za-z][\w-]*(?:\.[\w-]+)*)"  # a trailing dot ends the sentence, it is not part of the name

SSH_CMD_RE = re.compile(r"(?:^[ \t]*|[;&|(]\s*|\$\s+|\b(?:sudo|exec|command|timeout\s+[\w.]+)\s+)ssh\s+(?:" + SSH_OPT
                        + r"\s+)*(?:[\w.-]+@)?" + HOST_NAME + r"(?![\w@-])", re.M)

# A `Host:` field line outside code blocks (YAML `host: postgres` and HTTP `Host: api.x` headers live in code):
# "Host: RemoteVPS, unit …", "Host: omarchy-rig. Tracker …", "- **Host:** `ssh -p 22 root@remotevps …`". Its value names a
# host when it is an ssh command (`host:` in any case), or, after a capital `Host:`, one name that ends the value or is
# followed by `,` `;` `:` `(`, a sentence end or a dash ("Host: the RemoteVPS box" names none).
HOST_FIELD_RE = re.compile(r"^ {0,3}(?:[-*][ \t]+)?(?:\*\*)?((?i:host))(?:\*\*)?:(?:\*\*)?[ \t]*(.*)$", re.M)  # 4+ spaces = code

HOST_VALUE_RE = re.compile(HOST_NAME + r"`?(?=\s*$|\s*[,;:(]|\.(?:\s|$)|\s+[-—])")

FENCE_RE = re.compile(r"^[ \t]*(```|~~~)[^\n]*\n(.*?)^[ \t]*\1", re.S | re.M)

SPAN_RE = re.compile(r"(`+)([^`\n]+?)\1")

TOOL_RE = re.compile(r"(?<![\w/.-])((?:fm|mc)-[a-z][a-z-]*[a-z])(?!\.?[\w-])")

NEW_CTX = re.compile(r"\b(new|add|adds|create[sd]?|creating|write|writes|make|install|set up|setup|build|generate[sd]?|"
                     r"rename[sd]? to|move[sd]? to|becomes?|will be|planned|future|proposed)\b[^.\n]{0,60}$", re.I)

def _is_new(text, start, *, deps):
    """The name is something the task makes (\"create ~/x\", \"new step foo.service\"), not an assumption."""
    return bool(NEW_CTX.search(text[max(0, start - 90):start]))

# The task's own output (card autogrind-fixes, 2026-11-08: example-org-semantic-layer-eval was asked about as "gone"
# although ~/Documents/reports/web/<x>/index.html was the report its step 3 publishes and its receipt names).
# Only verbs that write count (review: nouns such as "the report at" / "the output of" are things a task reads); a dot
# inside a file name ("publish index.html to <path>") does not end the clause, a sentence end, `,`, `;` or a following
# "then/and/but" clause does ("write the fix, then check <path>": <path> is read, not written).
CLAUSE = r"(?:(?!\b(?:then|and|but|or)\b)(?:[^.\n,;]|\.(?=\S))){0,60}$"

OUTPUT_CTX = re.compile(r"\b(publish(es|ed|ing)?|re-?publish(es|ed|ing)?|write|writes|writing|save[sd]?|saving|"
                        r"export(s|ed|ing)?|render(s|ed|ing)?|produce[sd]?|producing|output (?:to|at|into|in))\b" + CLAUSE,
                        re.I)

NEW_PATH_CTX = re.compile(NEW_CTX.pattern.replace(r"[^.\n]{0,60}$", CLAUSE), re.I)  # NEW_CTX, same clause end

# A step that is the report itself: "3. Private report <path>", "- Report: <path>", "Report at <path>".
REPORT_STEP = re.compile(r"^\s*(?:\d+[.)]|[-*])?\s*(?:[\w-]+\s+){0,2}reports?\s*(?::|at|to|in|into)?\s*$", re.I)

READ_WORDS = re.compile(r"\b(read|reads|see|check|open|use|uses|load|parse|fix|inspect|from|of|old|earlier|existing|"
                        r"prototype|previous)\b", re.I)

EVIDENCE_RE = re.compile(r"--evidence[\s=]+[`'\"]?((?:~|/home/[\w.-]+)/[\w.@+/-]+)")

def _norm(raw, *, deps):
    return os.path.normpath(os.path.expanduser(raw.rstrip(".,);:'\"`")))

def _depth(p, *, deps):
    """Folder levels under HOME (outside HOME: under /)."""
    rel = os.path.relpath(p, deps.HOME)
    return len(p.strip(os.sep).split(os.sep)) if rel.startswith("..") else len(rel.split(os.sep))

def produced_paths(blob, *, deps):
    """{path: covers children} for paths the task itself makes: receipt `--evidence <path>` targets and the targets of
    publish / write / save / export / render steps and report steps. Every mention of such a path is fine (a re-scope
    may say "the old page at <path> is gone, publish a fresh one there"). Children are covered only for a folder-shaped
    target (trailing / or no file extension: "publish to ~/Documents/reports/web/x/") 3+ levels deep, never for a broad
    one like ~/Documents."""
    made = {}

    def put(raw, end):
        p = _call(deps, "_norm", _norm, raw)
        folder = raw.endswith("/") or blob[end:end + 1] == "/" or "." not in os.path.basename(p)
        made[p] = made.get(p, False) or (folder and _call(deps, "_depth", _depth, p) >= 3)

    for m in EVIDENCE_RE.finditer(blob):
        put(m.group(1), m.end(1))
    for m in PATH_RE.finditer(blob):
        before = blob[max(0, m.start() - 90):m.start()]
        line = blob[blob.rfind("\n", 0, m.start()) + 1:m.start()]
        if NEW_PATH_CTX.search(before) or OUTPUT_CTX.search(before) or (REPORT_STEP.match(line) and not READ_WORDS.search(line)):
            put(m.group(1), m.end(1))
    return made

def _made_by_task(p, made, *, deps):
    """p is a produced path, inside a produced folder-shaped target, or the folder (3+ levels deep) of a produced
    path, where the task puts it."""
    p = os.path.normpath(p)
    return any(p == q or (kids and p.startswith(q + os.sep)) or (q.startswith(p + os.sep) and _call(deps, "_depth", _depth, p) >= 3)
               for q, kids in made.items())

def in_ranges(pos, ranges, starts, *, deps):
    """`pos` lies in one of the sorted, disjoint [a, b) `ranges` (`starts` = their a values); bisect, so large texts stay fast."""
    i = bisect.bisect_right(starts, pos) - 1
    return i >= 0 and pos < ranges[i][1]

def code_segments(text, *, deps):
    """(start, text) of every fenced code block and every inline code span outside them."""
    fences = [(m.start(2), m.group(2)) for m in FENCE_RE.finditer(text)]
    inside = [(s, s + len(t)) for s, t in fences]
    starts = [a for a, _ in inside]
    spans = [(m.start(2), m.group(2)) for m in SPAN_RE.finditer(text) if not _call(deps, "in_ranges", in_ranges, m.start(), inside, starts)]
    return fences + spans

def ssh_command_hosts(text, *, deps):
    """[(host, offset)] named by a real `ssh <host>` command in code or by a `Host: <name>` field line."""
    out = []
    for start, seg in _call(deps, "code_segments", code_segments, text):
        # `ssh -T git@github.com` tests a git remote; it names no machine to log in to (review round 3).
        out += [(m.group(1), start + m.start(1)) for m in SSH_CMD_RE.finditer(seg) if not seg.endswith("git@", 0, m.start(1))]
    fences = [(m.start(2), m.end(2)) for m in FENCE_RE.finditer(text)]
    starts = [a for a, _ in fences]
    for m in HOST_FIELD_RE.finditer(text):
        if _call(deps, "in_ranges", in_ranges, m.start(), fences, starts):
            continue
        value = m.group(2).lstrip("`")
        if re.match(r"ssh\s", value):
            out += [(h.group(1), m.start(2) + h.start(1)) for h in SSH_CMD_RE.finditer(value) if not value.endswith("git@", 0, h.start(1))][:1]
        # A bare name counts only when it looks like a machine name (a hyphen, digit or dot: omarchy-rig, box2,
        # vps.example.com); "Host: Vercel, project …" names a service, and a configured "RemoteVPS" needs no check.
        elif (m.group(1) == "Host" and (v := HOST_VALUE_RE.match(value)) and v.group(1).lower() not in HOST_FIELD_WORDS
              and re.search(r"[-\d.]", v.group(1))):
            out.append((v.group(1), m.start(2)))
    return sorted(out, key=lambda x: x[1])

# `Host:` values that are words, not machine names ("Host: TBD", "Host: rig").
HOST_FIELD_WORDS = {"tbd", "none", "unknown", "any", "all", "rig", "local", "this", "same", "both", "either"}

def local_names(*, deps):
    import socket
    return {"localhost", "omarchy-rig", socket.gethostname().split(".")[0]}

def lookup_hosts(text, allowed, local, *, deps):
    """Hosts the card names, from the explicit probe allowlist (conf `staleProbeHosts`) only: real ssh commands,
    `Host:` fields and whole-word mentions ("RemoteVPS" -> remotevps). A name only adds a place to look for a unit or
    path; it never makes a finding. Never derived from ~/.ssh/config: some aliases there are forced-command keys
    (remotevps-ibkrmon-2fa, remotevps-ibkrmon-bridge) whose server-side command runs on any connection."""
    out = []
    for h in allowed:
        if h in out or h in local:
            continue
        if re.search(r"(?<![\w.-])" + re.escape(h) + r"(?![\w-])", text, re.I):
            out.append(h)
    return out

def remote_script(units, paths, *, deps):
    """Read-only probe for one host: systemctl cat (system, then user scope) and test -e (path or its folder)."""
    import shlex
    lines = ["command -v systemctl >/dev/null 2>&1 && SD=1 || SD=0"]
    for i, u in enumerate(units):
        q = shlex.quote(u)
        # Absent only when both scopes say "No files found"; any other failure (no user bus over ssh) is unknown.
        lines.append(f'if [ "$SD" = 0 ]; then echo "u{i} unknown"; elif systemctl cat -- {q} >/dev/null 2>&1; then '
                     f'echo "u{i} system"; elif systemctl --user cat -- {q} >/dev/null 2>&1; then echo "u{i} user"; '
                     f'elif systemctl cat -- {q} 2>&1 | grep -q "No files found" && systemctl --user cat -- {q} 2>&1 | '
                     f'grep -q "No files found"; then echo "u{i} absent"; else echo "u{i} unknown"; fi')

    def expr(raw):
        if raw == "~":
            return '"$HOME"'
        return '"$HOME"/' + shlex.quote(raw[2:]) if raw.startswith("~/") else shlex.quote(raw)
    for i, raw in enumerate(paths):
        parent = os.path.dirname(raw.rstrip("/")) or "/"
        lines.append(f'if [ -e {expr(raw)} ] || [ -e {expr(parent)} ]; then '
                     f'echo "p{i} present"; else echo "p{i} absent"; fi')
    lines.append("echo AG-PROBE-END")
    return "\n".join(lines) + "\n"

def parse_remote(out, units, paths, *, deps):
    """{"unit:<u>": system|user|absent|unknown, "path:<raw>": present|absent}; None when the probe did not finish."""
    if "AG-PROBE-END" not in out:
        return None
    res = {}
    for line in out.splitlines():
        m = re.match(r"([up])(\d+) (\w+)$", line.strip())
        if not m:
            continue
        names = units if m.group(1) == "u" else paths
        i = int(m.group(2))
        if i < len(names):
            res[f"{'unit' if m.group(1) == 'u' else 'path'}:{names[i]}"] = m.group(3)
    return res

def probes(*, deps):
    """Local, cheap probes (tests replace them). `remote` asks one other host over ssh (read-only)."""
    def unit_exists(u):
        for scope in (["--user"], []):
            try:
                if subprocess.run(["systemctl", *scope, "cat", u], capture_output=True, timeout=10).returncode == 0:
                    return True
            except Exception:
                return True  # cannot check: never flag
        return False

    def ssh_hosts():
        hosts = set()
        for f in (os.path.join(deps.HOME, ".ssh/config"),):
            try:
                for line in getattr(deps, "open", open)(f, encoding="utf-8", errors="replace"):
                    m = re.match(r"\s*Host\s+(.+)", line)
                    if m:
                        hosts.update(h for h in m.group(1).split() if "*" not in h)
            except OSError:
                pass
        return hosts

    MODULE_TOOLS = {"mc-isolate"}

    def tool_exists(t):
        import shutil
        # mc-isolate is the module scripts/mc_isolate.py (mc-spawn --isolate), not a CLI on PATH (2026-11-27).
        # Only names known to be modules map to .py; other mc_x.py helpers are no CLI (review 2026-11-27).
        names = (t, t.replace("-", "_") + ".py") if t in MODULE_TOOLS else (t,)
        return bool(shutil.which(t)) or any(os.path.exists(os.path.join(d, n)) for d in (deps.HERE, os.path.join(deps.HERE, "..", "kit", "bin")) for n in names)

    # One run of mc-autogrind has a 120 s step timeout (mc-tick): all remote probes of a run share REMOTE_BUDGET_S.
    dead, memo, spent = set(), {}, [0.0]

    def remote(host, units, paths):
        """Answers for these items on one host: one ssh call for the items not yet known in this run; None = the host
        did not answer (unknown). A host that did not answer is not asked again in this run, and nothing is asked
        once the run's probe budget is spent. Items reach the remote shell only through shlex.quote (remote_script);
        the probe runs systemctl cat and test -e, nothing else. Host keys are checked (never accept a new key)."""
        if host in dead:
            return None
        keys = [f"unit:{u}" for u in units] + [f"path:{p}" for p in paths]
        need_u = [u for u in units if (host, f"unit:{u}") not in memo]
        need_p = [p for p in paths if (host, f"path:{p}") not in memo]
        if need_u or need_p:
            left = deps.REMOTE_BUDGET_S - spent[0]
            if left < 3:
                return None
            t0 = time.monotonic()
            try:
                r = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", "StrictHostKeyChecking=yes",
                                    host, "sh", "-s"], input=_call(deps, "remote_script", remote_script, need_u, need_p), capture_output=True, text=True,
                                   timeout=min(20, left))
                got = _call(deps, "parse_remote", parse_remote, r.stdout, need_u, need_p)
            except Exception:
                got = None
            spent[0] += time.monotonic() - t0
            if got is None:
                dead.add(host)
                return None
            for k in [f"unit:{u}" for u in need_u] + [f"path:{p}" for p in need_p]:
                memo[(host, k)] = got.get(k, "unknown")
        return {k: memo[(host, k)] for k in keys}

    return {"exists": os.path.exists, "unit": unit_exists, "hosts": ssh_hosts, "tool": tool_exists, "remote": remote,
            "local": _call(deps, "local_names", local_names)}

def stale_findings(c, text, by_id, conf, pr, checks=None, *, deps):
    """What the card or its task file assumes that no longer exists, or that a newer owner decision changed.
    [{kind, what, evidence}], [] = fine. Checks: named paths/repos, systemd units, referenced cards, ssh hosts, mc-*
    tools, and the `retired` list (newer owner decisions / AGENTS.md rules). Something the task itself creates
    ("create ~/x", "new foo.service") is not an assumption.
    Card fm-ask-close-and-stale-host: a unit or path that is missing on the rig is looked for on every host the card
    names (lookup_hosts) over ssh; it is gone only when every host answered "absent". No answer = unknown, never gone.
    `checks` (a list) receives one line per unit/path check (mc-autogrind --stale-check)."""
    blob = "\n".join([str(c.get("t") or ""), str(c.get("n") or ""), text or ""])
    out, seen = [], set()

    def add(kind, what, evidence):
        if (kind, what) not in seen:
            seen.add((kind, what))
            out.append({"kind": kind, "what": what, "evidence": evidence})

    def note(line):
        if checks is not None and line not in checks:
            checks.append(line)

    configured = None

    def cfg_hosts():
        nonlocal configured
        if configured is None:
            configured = pr["hosts"]()
        return configured

    made = _call(deps, "produced_paths", produced_paths, blob)
    miss_paths, miss_units = [], []
    for m in PATH_RE.finditer(blob):
        raw = m.group(1).rstrip(".,);:'\"`")
        if any(x in raw for x in ("<", "*", "$", "{")) or blob[m.end():m.end() + 1] in ("*", "<", "{", "$", "[") or "-wt-" in raw or raw.startswith(("~/Library", "/home/runner")):
            continue
        p = os.path.expanduser(raw)
        if raw.startswith("/tmp") or _call(deps, "_made_by_task", _made_by_task, p, made):
            continue
        if pr["exists"](p) or pr["exists"](os.path.dirname(p)):
            note(f"path {raw}: present on the rig")
        elif raw not in miss_paths:
            miss_paths.append(raw)
    for m in UNIT_RE.finditer(blob):
        u = m.group(1)
        if _call(deps, "_is_new", _is_new, blob, m.start()) or u.rsplit(".", 1)[0].lower() in CODE_RECEIVERS:
            continue
        # Card zero-idle-audit: a unitheal fix card (unit-<name>-fix) names its own failed unit; a one-off systemd-run
        # unit is gone after reset-failed by design, so that name is never stale setup for its own fix card.
        own = str(c.get("id") or "")
        if own.startswith("unit-") and own.endswith("-fix") and own == f"unit-{u.rsplit('.', 1)[0].lower()}-fix":
            continue
        if pr["unit"](u):
            note(f"unit {u}: present on the rig")
        elif u not in miss_units:
            miss_units.append(u)
    look = (_call(deps, "lookup_hosts", lookup_hosts, blob, list(conf.get("staleProbeHosts") or []), pr.get("local") or _call(deps, "local_names", local_names))
            if (miss_paths or miss_units) and pr.get("remote") else [])
    answers = {h: pr["remote"](h, miss_units, miss_paths) for h in look}

    def where(key):
        """("present"|"unknown"|"absent", detail) over the looked-at hosts (the rig already said absent)."""
        got = {h: (a.get(key, "unknown") if a is not None else "unknown") for h, a in answers.items()}
        hit = [(h, v) for h, v in got.items() if v in ("present", "system", "user")]
        if hit:
            h, v = hit[0]
            return "present", f"present on {h}" + (f" ({v})" if v in ("system", "user") else "")
        unk = [h for h, v in got.items() if v == "unknown"]
        if unk:
            return "unknown", f"unknown (no answer or no systemctl on {', '.join(unk)}; not on the rig)"
        return "absent", "absent on " + ", ".join(["the rig", *answers])

    for raw in miss_paths:
        state, detail = where(f"path:{raw}")
        note(f"path {raw}: {detail}")
        if state == "absent":
            add("path", f"{raw} is gone", f"neither {raw} nor its folder exists on " + " or ".join(["the rig", *answers]))
    for u in miss_units:
        state, detail = where(f"unit:{u}")
        note(f"unit {u}: {detail}")
        if state == "absent":
            add("unit", f"unit {u} is gone",
                f"systemctl cat {u} and systemctl --user cat {u} find no unit on " + ", ".join(["the rig", *answers]))
    for m in CARD_RE.finditer(blob):
        ref = m.group(1)
        if ref in by_id or ref == c.get("id") or _call(deps, "_is_new", _is_new, blob, m.start()) or ref.startswith(("for-", "with-")):
            continue
        add("card", f"card {ref} does not exist", f"mc get {ref}: no such card")
    for h, pos in _call(deps, "ssh_command_hosts", ssh_command_hosts, blob):
        if h.lower() in ("git", "localhost"):
            continue
        hosts = {x.lower() for x in cfg_hosts()}
        if hosts and h.lower() not in hosts and not _call(deps, "_is_new", _is_new, blob, pos):
            add("host", f"ssh host {h} is not configured", f"~/.ssh/config has no Host {h}")
    for m in TOOL_RE.finditer(blob):
        t = m.group(1)
        # A card id that starts with "mc-" (in a note or the task header) is a card, not a kit tool, unless the text
        # uses it as a command ("run mc-x", "$ mc-x", "mc-x --flag"): a card may share a tool's name.
        as_cmd = (re.search(r"(\brun\s+|\$\s*)$", blob[max(0, m.start() - 8):m.start()], re.I)
                  or re.match(r"\s+-{1,2}\w", blob[m.end():m.end() + 6]))
        if t in ("fm-", "mc-") or (not as_cmd and (t in by_id or t == c.get("id"))) or _call(deps, "_is_new", _is_new, blob, m.start()) or pr["tool"](t):
            continue
        # Card harness-tick-installed-copy: "mc-tick" is a systemd unit (mc-tick.service/.timer), not a PATH tool.
        if pr["unit"](t):
            note(f"tool {t}: present as a systemd unit")
            continue
        # "mc-spawned" / "mc-spawning": an inflected word of a tool that exists names that tool (card omp-task-overlay-repair).
        if not as_cmd and any(t.endswith(s) and len(t) - len(s) > 3 and pr["tool"](t[:-len(s)]) for s in TOOL_SUFFIXES):
            note(f"tool {t}: a word made from an existing tool's name")
            continue
        add("tool", f"tool {t} is gone", f"{t} is not on PATH and not in the kit")
    for rx, changed in conf.get("retired") or []:
        if re.search(rx, blob, re.I):
            hit = re.search(rx, blob, re.I).group(0)
            add("decision", f"assumes \"{hit}\"", changed)
    return out

_SKIPHEAL_STATE_KEYS = (
    "askedMs",
    "url",
    "alreadyAnsweredMs",
    "answeredReason",
    "answeredUrl",
    "decidedMs",
    "decidedReason",
    "postFailedMs",
)

def _skipheal_latched(entry, *, deps):
    """True when a skip-heal ledger entry owns or latched a card (askedMs, alreadyAnsweredMs, or decidedMs)."""
    return isinstance(entry, dict) and bool(entry.get("askedMs") or entry.get("alreadyAnsweredMs") or entry.get("decidedMs"))

def _set_skipheal_state(led, cid, now_ms, why, *, deps, **fields):
    """Write a clean mutually-exclusive skip-heal ledger state, preserving sinceMs and popping stale keys."""
    e = led.setdefault(cid, {"sinceMs": now_ms, "reason": why})
    e.setdefault("sinceMs", now_ms)
    for k in _SKIPHEAL_STATE_KEYS:
        e.pop(k, None)
    e["reason"] = why
    e.update(fields)
    return e

def _valid_discord_msg_url(u, *, deps):
    s = str(u or "").strip()
    return s if getattr(deps, "mc_releasable", mc_releasable).DISCORD_MSG_URL_RE.match(s) else ""

def _extract_skipheal_menu_url(res, cid, qid, single_card=False, *, deps):
    """Extract `(url, kind, meta_url)` for one card from a `/post` response with unified precedence:
    `asks` -> `stillOpen` -> `alreadyAnswered` -> `decided` -> `none`. Never falls back to bare `res['url']`."""
    if not isinstance(res, dict):
        return "", "none", ""
    qid40 = str(qid or "")[:40]
    asks = res.get("asks") or []
    first_valid = ""
    q_count = 0
    for a in asks:
        if not isinstance(a, dict):
            continue
        for q in (a.get("questions") or []):
            if not isinstance(q, dict):
                continue
            q_count += 1
            u = _call(deps, "_valid_discord_msg_url", _valid_discord_msg_url, q.get("url"))
            if not u:
                continue
            if not first_valid:
                first_valid = u
            if q.get("id") in (qid, qid40):
                return u, "asked", ""
    if single_card and q_count == 1 and first_valid:
        return first_valid, "asked", ""

    marker = f"`{cid}`"

    def _matches(entry, items_len):
        if not isinstance(entry, dict):
            return False
        if entry.get("id") in (qid, qid40):
            return True
        if marker in str(entry.get("question") or ""):
            return True
        return bool(single_card and items_len == 1)

    still_open = [x for x in (res.get("stillOpen") or []) if isinstance(x, dict)]
    for so in still_open:
        if _matches(so, len(still_open)):
            u = _call(deps, "_valid_discord_msg_url", _valid_discord_msg_url, so.get("url"))
            if u:
                return u, "stillOpen", ""

    already = [x for x in (res.get("alreadyAnswered") or []) if isinstance(x, dict)]
    for aa in already:
        if _matches(aa, len(already)):
            return "", "alreadyAnswered", _call(deps, "_valid_discord_msg_url", _valid_discord_msg_url, aa.get("url"))

    decided = [x for x in (res.get("decided") or []) if isinstance(x, dict)]
    for dec in decided:
        if _matches(dec, len(decided)):
            return "", "decided", _call(deps, "_valid_discord_msg_url", _valid_discord_msg_url, dec.get("url"))

    return "", "none", ""

def skipheal_due(cards, skipped, explained, led, now_ms, hours=None, *, deps):
    """Update ledger `led` from this run's skips; return [(card, reason, hit)] held > `hours` by a keyword risk rule,
    not asked yet, with no owner action/q. A card that is no longer skipped for such a reason leaves the ledger."""
    if hours is None:
        hours = deps.SKIPHEAL_H
    by = {c.get("id"): c for c in cards}
    now_skip = {cid: why for cid, why in skipped
                if deps.retry_cap(why) or str(why).startswith(deps.SKIPHEAL_REASONS)}
    for cid in [k for k in led if k not in now_skip]:
        c = by.get(cid) or {}
        # an asked or latched card stays in the ledger until it is done, gone or started (review 11-19: no new ask every 24 h)
        if not _call(deps, "_skipheal_latched", _skipheal_latched, led.get(cid)) or c.get("s") in (None, "done", "running"):
            led.pop(cid)
    due = []
    for cid, why in now_skip.items():
        c = by.get(cid) or {}
        if c.get("s") not in (("planned", "backlog", "partial", "blocked") if deps.retry_cap(why) else ("planned",)) \
                or c.get("action") or c.get("q"):
            if not _call(deps, "_skipheal_latched", _skipheal_latched, led.get(cid)):
                led.pop(cid, None)
            continue
        # Post-review M2: an owner answer after the ask ("Try once more" sets triesFrom) ends that ask, so a later cap
        # asks again instead of holding the card with no notice.
        # Post-review R2-m2/R2-m3: only for the retry cap (a risk verdict does not change), and only a digit value.
        tf = int(c["triesFrom"]) if str(c.get("triesFrom") or "").isdigit() else 0
        e0 = led.get(cid) or {}  # post-review R3-m3: the reason that was asked, not this run's reason
        latch_ms = int(e0.get("askedMs") or e0.get("alreadyAnsweredMs") or e0.get("decidedMs") or 0)
        if deps.retry_cap(e0.get("reason")) and latch_ms and tf > latch_ms:
            led.pop(cid, None)
            e0 = {}
        if e0.get("alreadyAnsweredMs") or e0.get("decidedMs"):
            latched_why = e0.get("answeredReason") or e0.get("decidedReason") or e0.get("reason")
            if not latched_why or latched_why == why:
                continue
            led.pop(cid, None)
        e = led.setdefault(cid, {"sinceMs": now_ms, "reason": why})
        e.setdefault("sinceMs", now_ms)
        if e.get("reason") != why and not _call(deps, "_skipheal_latched", _skipheal_latched, e):
            e.update({"sinceMs": now_ms, "reason": why})
        wait_h = 1 if deps.retry_cap(why) else hours  # the retry cap asks after 1 h, not 24 h
        if _call(deps, "_skipheal_latched", _skipheal_latched, e) or now_ms - e["sinceMs"] < wait_h * 3600_000:
            continue
        if e.get("postFailedMs") and now_ms - e["postFailedMs"] < deps.ASK_BACKOFF_H * 3600_000:
            continue
        due.append((c, why, (explained or {}).get(cid) or ""))
    return due

def _heal_qid(cid, *, deps):
    """Stable question ID strictly <= 40 chars so `src/ask/ask-parse.ts` (.slice(0, 40)) never truncates the hash."""
    import hashlib
    h = hashlib.sha1(str(cid or "").encode()).hexdigest()[:8]
    # safe (<=31) + "-" (1) + h (8) <= 40
    safe = re.sub(r"[^a-z0-9-]", "-", str(cid or "card").lower())[:31].strip("-") or "card"
    return f"{safe}-{h}"

def skipheal_ask(due, limit=5, *, deps):
    """(text, ask) for ONE menu about up to `limit` planned cards a keyword risk rule has held > 24 h."""
    qs = []
    for c, why, hit in due[:limit]:
        if deps.retry_cap(why):
            # Card autogrind-never-park (owner 2026-12-26): a card at the retry cap is blocked on a cause card first
            # (mc_retry_cause.hold). This menu is for the rest: the fix did not help, or the cause card itself failed.
            # It offers no park. Any answer resets the retry count (it is progress, mc-autogrind progress_ms).
            # A backlog card here has a park note that names no clear owner order (mc_retry_cause.unclear_park).
            after = "" if c.get("s") == "backlog" else ", also after the work on its cause"
            q = (f"🔁 `{c['id']}`: {c.get('t')}\nAutogrind {why.split(' (')[0]} and the job did not finish{after}. "
                 "Pick one: try once more, or drop it?")
            qs.append({"id": _call(deps, "_heal_qid", _heal_qid, c["id"]), "question": q,
                       "options": [{"label": "Try once more", "description": "Pick this to let autogrind start it again (I move it back to planned; its count restarts from your answer)."},
                                   {"label": "Drop the card", "description": "Pick this if the work is no longer needed. I will close the card."},
                                   "✏️ Other (type or dictate a reply)"],
                       # Card autogrind-auto-decider: no recommendation, so the bot sends it back to Chief to decide
                       # (an auto "Try once more" would reset the count and loop).
                       "multi": False})
            continue
        q = (f"🧱 `{c['id']}`: {c.get('t')}\nAutogrind held this card for {deps.SKIPHEAL_H}+ h on a safety check ({why})."
             f"{f' Matched: ' + getattr(deps, "mc_decisions", mc_decisions).whole_note(hit, c['id'], 300) if hit else ''}\n"
             f"Safety check ({why.split(' (')[0]}): clear this hold and start it, or keep it parked?")
        qs.append({"id": _call(deps, "_heal_qid", _heal_qid, c["id"]), "question": q,
                   "options": [{"label": "Clear check: start it", "description": "Safe for auto-start. Clears this safety check so autogrind starts the card."},
                               {"label": "Keep it parked", "description": "Keep this card parked behind the safety gate until you decide to start it."},
                               {"label": "Drop the card", "description": "Close this card because the work is no longer needed."},
                               "✏️ Other (type or dictate a reply)"],
                   # Card autogrind-auto-decider (owner 2026-11-19): whether a held risk step may start stays an owner
                   # gate (risk settings), so the bot never auto-answers it.
                   "recommended": 0, "multi": False, "gate": "risk"})
    n = len(qs)
    caps = sum(1 for _c, why, _h in due[:limit] if deps.retry_cap(why))
    if caps == n:  # post-review m1: the retry cap waited 1 h and no word matched
        head = f"🔁 Autogrind retry cap: {n} card{'s' if n != 1 else ''} did not finish after the allowed starts."
    elif caps:
        head = f"🤖 Autogrind holds {n} card{'s' if n != 1 else ''}: a safety check or the retry cap stopped automatic start."
    else:
        head = (f"🤖 Autogrind safety check held {n} planned card{'s' if n != 1 else ''} for {deps.SKIPHEAL_H}+ h. "
                f"Review each hold to clear it or keep it parked.")
    text = (f"{head}\n```ask\n{json.dumps({'questions': qs}, ensure_ascii=False)}\n```")
    return text, {"questions": qs}

def _skipheal_from(why, *, deps):
    """Allowed --from states for ask_skipheal() CAS transition (card autogrind-auto-resume-blocked)."""
    return "planned,backlog,partial,blocked" if deps.retry_cap(why) else "planned,backlog"

def ask_skipheal(due, led, dry_run, *, deps):
    """ONE Chief ask for up to 5 held cards; each card goes to waiting with the skip reason (diagnosis) and q = its
    menu, so the master queue shows an owner action link instead of a silent main blocker (R17 then passes)."""
    batch = list(due[:5])
    if not batch:
        return None
    text, _ = _call(deps, "skipheal_ask", skipheal_ask, batch)
    ids = [c["id"] for c, _w, _h in batch]
    if dry_run:
        print(f"skip-heal ask (dry run) for {', '.join(ids)}:\n{text}")
        return None
    now_ms = deps.SP._now_ms()
    try:
        import urllib.request
        req = urllib.request.Request(deps.POST_URL, data=json.dumps({"channel": deps.CHIEF_ID, "text": text}).encode(),
                                     headers={"content-type": "application/json"})
        res = json.loads(urllib.request.urlopen(req, timeout=60).read())
    except Exception as e:
        deps.log(f"skip-heal ask post FAILED for {', '.join(ids)}: {str(e)[:200]}")
        for c, why, _hit in batch:
            _call(deps, "_set_skipheal_state", _set_skipheal_state, led, c["id"], now_ms, why, postFailedMs=deps.SP._now_ms())
        return None
    mc = deps.SP.MC
    single_card = len(batch) == 1
    for c, why, _hit in batch:
        cid = c["id"]
        qid = _call(deps, "_heal_qid", _heal_qid, cid)
        url, kind, meta_url = _call(deps, "_extract_skipheal_menu_url", _extract_skipheal_menu_url, res, cid, qid, single_card=single_card)
        if kind == "alreadyAnswered":
            _call(deps, "_set_skipheal_state", _set_skipheal_state, led, cid, now_ms, why, alreadyAnsweredMs=deps.SP._now_ms(), answeredReason=why, answeredUrl=meta_url)
            deps.log(f"skip-heal ask {cid}: already answered; latched without setting waiting")
            continue
        if kind == "decided":
            _call(deps, "_set_skipheal_state", _set_skipheal_state, led, cid, now_ms, why, decidedMs=deps.SP._now_ms(), decidedReason=why)
            deps.log(f"skip-heal ask {cid}: auto-decided by bot; latched without setting waiting")
            continue
        if not url:
            _call(deps, "_set_skipheal_state", _set_skipheal_state, led, cid, now_ms, why, postFailedMs=deps.SP._now_ms())
            deps.log(f"skip-heal ask {cid}: /post returned no valid menu URL; card NOT set waiting")
            continue
        rq = subprocess.run([mc, "q", cid, url], capture_output=True, text=True, timeout=30)
        note = f"[autogrind: retry cap 1+ h: {why}]" if deps.retry_cap(why) else f"[autogrind: skip rule held it {deps.SKIPHEAL_H}+ h: {why}]"
        rs = subprocess.run([mc, "set", cid, "waiting", note,
                             "--action", ("Answer the autogrind retry question: try once more or drop"
                                          if deps.retry_cap(why) else
                                          "Answer the autogrind safety check: clear check (start it), keep parked, or drop"),
                             "--from", _call(deps, "_skipheal_from", _skipheal_from, why)], capture_output=True, text=True, timeout=30) \
            if rq.returncode == 0 else None
        if rs is None or rs.returncode != 0:
            if rq.returncode == 0:
                subprocess.run([mc, "q", cid, "-"], capture_output=True, text=True, timeout=30)
            _call(deps, "_set_skipheal_state", _set_skipheal_state, led, cid, now_ms, why, postFailedMs=deps.SP._now_ms())
            deps.log(f"skip-heal ask {cid}: card NOT set waiting")
            continue
        _call(deps, "_set_skipheal_state", _set_skipheal_state, led, cid, now_ms, why, askedMs=deps.SP._now_ms(), url=url)
        deps.log(f"skip-heal ask {cid}: {why} -> {url} ({kind})")
    return res

def stale_check_cli(card_id, pr=None, out=print, *, deps):
    """--stale-check <card> (card fm-ask-close-and-stale-host): print each unit/path check and the stale-setup findings
    of one card. Starts nothing, posts nothing, ignores staleOk (it shows what the check sees)."""
    conf = deps.cfg()
    cards = deps.SP.card_list()
    by_id = {c["id"]: c for c in cards}
    c = by_id.get(card_id)
    if not c:
        out(f"no card {card_id}")
        return 2
    tp = deps.task_path(c)
    text = getattr(deps, "open", open)(tp, encoding="utf-8", errors="replace").read(200_000) if tp else ""
    checks = []
    found = _call(deps, "stale_findings", stale_findings, c, text, by_id, conf, pr or _call(deps, "probes", probes), checks)
    for line in checks:
        out(line)
    for f in found:
        out(f"finding: {f['what']} ({f['evidence']})")
    if not found:
        out("findings: none")
    return 0

_PURE_EXPORTS = ('PATH_RE', 'UNIT_RE', 'CODE_RECEIVERS', 'TOOL_SUFFIXES', 'CARD_RE', 'SSH_OPT', 'HOST_NAME', 'SSH_CMD_RE', 'HOST_FIELD_RE', 'HOST_VALUE_RE', 'FENCE_RE', 'SPAN_RE', 'TOOL_RE', 'NEW_CTX', 'CLAUSE', 'OUTPUT_CTX', 'NEW_PATH_CTX', 'REPORT_STEP', 'READ_WORDS', 'EVIDENCE_RE', 'HOST_FIELD_WORDS', '_SKIPHEAL_STATE_KEYS')
_STATEFUL_EXPORTS = ('_is_new', '_norm', '_depth', 'produced_paths', '_made_by_task', 'in_ranges', 'code_segments', 'ssh_command_hosts', 'local_names', 'lookup_hosts', 'remote_script', 'parse_remote', 'probes', 'stale_findings', '_skipheal_latched', '_set_skipheal_state', '_valid_discord_msg_url', '_extract_skipheal_menu_url', 'skipheal_due', '_heal_qid', 'skipheal_ask', '_skipheal_from', 'ask_skipheal', 'stale_check_cli')
