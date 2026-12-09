#!/usr/bin/env python3
"""Regression test (card fm-ask-close-and-stale-host, owner 2026-11-19 + FIRSTMATE 2026-11-20): the stale-setup check
of fm-autogrind
- looks for a unit or path that is missing on the rig on the host the card names (allowlist conf staleProbeHosts),
  and an unreachable host is "unknown", never "gone" (card vertex-portfolio-source-state-deploy was held as
  "unit vertex-web.service is gone": the unit is a system unit on RemoteVPS);
- never connects to a forced-command alias (remote-vps-ibkrmon-2fa / -bridge) that a card names;
- takes an ssh host only from a real `ssh <host>` command in code or a `Host:` field (card
  vertex-status-b5-shell-admin was held as "ssh host gave is not configured" from the table text "ssh gave no answer").
The ssh probe is a fake here (CI has no ssh config); the live check is `fm-autogrind --stale-check <card>`."""
import importlib.machinery
import importlib.util
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("fm_autogrind", os.path.join(HERE, "fm-autogrind"))
spec = importlib.util.spec_from_loader("fm_autogrind", loader)
AG = importlib.util.module_from_spec(spec)
loader.exec_module(AG)

FIX = os.path.join(HERE, "..", "test", "fixtures")
VERTEX = open(os.path.join(FIX, "stale-host", "vertex-portfolio-source-state-deploy-task.md"), encoding="utf-8").read()
B5 = open(os.path.join(FIX, "autogrind-overskip", "vertex-status-b5-shell-admin-task.md"), encoding="utf-8").read()
CONF = dict(AG.DEFAULTS)
HOSTS = {"remote-vps", "remote-vps-ibkrmon-bridge", "remote-vps-ibkrmon-2fa", "omarchy-mac", "omarchy-rig", "gitlab-rig"}
fails = []


def check(name, got, want):
    if got != want:
        fails.append(f"{name}: got {got!r}, want {want!r}")


def fake(remote_answer, unit_on_rig=False, path_on_rig=True):
    """Probe set: the rig has every path (unless told otherwise) and no unit; `remote_answer(host, units, paths)`."""
    calls = []

    def remote(host, units, paths):
        calls.append((host, tuple(units), tuple(paths)))
        return remote_answer(host, units, paths)
    return {"exists": lambda p: path_on_rig, "unit": lambda u: unit_on_rig, "hosts": lambda: set(HOSTS),
            "tool": lambda t: True, "remote": remote, "local": {"omarchy-rig", "localhost"}}, calls


def run(text, pr, card_id="vertex-portfolio-source-state-deploy", title="Deploy web with PR #318 after 16:00 ET"):
    checks = []
    found = AG.stale_findings({"id": card_id, "t": title, "n": ""}, text, {card_id: {"id": card_id},
                              "vertex-portfolio-source-state-split": {"id": "x"},
                              "vertex-agent-viewer-scope-grant-route": {"id": "y"}}, CONF, pr, checks)
    return found, checks


UNIT = "vertex-web.service"
present = lambda h, u, p: {**{f"unit:{x}": "system" for x in u}, **{f"path:{x}": "present" for x in p}}
absent = lambda h, u, p: {**{f"unit:{x}": "absent" for x in u}, **{f"path:{x}": "absent" for x in p}}
no_systemd = lambda h, u, p: {**{f"unit:{x}": "unknown" for x in u}, **{f"path:{x}": "absent" for x in p}}
unreachable = lambda h, u, p: None

# 1. The card's real text: the unit is a system unit on RemoteVPS -> present, no finding.
for label, text in (("full text", VERTEX), ("text before the re-scope", VERTEX.split("## Re-scope")[0])):
    pr, calls = fake(present)
    found, checks = run(text, pr)
    check(f"vertex {label}: no finding", [f["what"] for f in found], [])
    check(f"vertex {label}: present on remote-vps", f"unit {UNIT}: present on remote-vps (system)" in checks, True)
    check(f"vertex {label}: one ssh call to remote-vps", [c[0] for c in calls], ["remote-vps"])

# 2. RemoteVPS does not answer (ssh error, timeout) -> unknown, never "gone".
pr, calls = fake(unreachable)
found, checks = run(VERTEX, pr)
check("unreachable: no finding", [f["what"] for f in found], [])
check("unreachable: unknown line", any(x.startswith(f"unit {UNIT}: unknown") for x in checks), True)

# 3. No systemctl on the host -> unknown, never "gone".
pr, _ = fake(no_systemd)
found, _ = run(VERTEX, pr)
check("no systemctl: no finding", [f["what"] for f in found], [])

# 4. Absent on the rig and on RemoteVPS -> gone, and the evidence names both.
pr, _ = fake(absent)
found, checks = run(VERTEX, pr)
check("absent everywhere: finding", [f["what"] for f in found], [f"unit {UNIT} is gone"])
check("absent everywhere: evidence names both hosts", "the rig, remote-vps" in found[0]["evidence"] if found else False, True)

# 5. A card that names no host: the rig answer stands (old behavior), and nothing is probed.
pr, calls = fake(present)
found, _ = run("Restart old-relay.service after the change", pr, card_id="c1", title="Fix relay")
check("no host named: gone", [f["what"] for f in found], ["unit old-relay.service is gone"])
check("no host named: no ssh", calls, [])

# 6. Forced-command aliases are never probed (advisory 2026-11-20): only conf staleProbeHosts.
pr, calls = fake(present)
found, _ = run("Check ibkr-monitor through remote-vps-ibkrmon-2fa and `ssh remote-vps-ibkrmon-bridge status`; "
               "restart ibkr-gone.service", pr, card_id="c2", title="ibkr monitor")
check("forced-command alias: no ssh", calls, [])
check("forced-command alias: rig answer stands", [f["what"] for f in found], ["unit ibkr-gone.service is gone"])

# 7. A path missing on the rig is looked for on RemoteVPS too.
pr, calls = fake(present, path_on_rig=False)
found, checks = run("On RemoteVPS keep /home/ubuntu/vertex/apps/web/dist", pr, card_id="c3", title="web dist")
check("remote path: no finding", [f["what"] for f in found], [])
check("remote path: probed on remote-vps", [(c[0], c[2]) for c in calls], [("remote-vps", ("/home/ubuntu/vertex/apps/web/dist",))])
# 7a. Host: fields as real task files write them (card leaps-golive-all, vertex-history-api-163, remote-vps-cve-mitigation,
#      vertex-p0-push): any case, "Host: ssh remote-vps …", a trailing dot.
pr, _ = fake(present, unit_on_rig=True)
for text in ("- Host: RemoteVPS, unit vertex-history-api.service", "Host: ssh remote-vps systemctl status x",
             "Host: omarchy-rig. Tracker card x", "Host: ssh -p 22 root@remote-vps uptime", "Host: the RemoteVPS box",
             "host: `ssh remote-vps hostname`"):
    check(f"Host field ok: {text[:30]}", [f["what"] for f in run(text, pr, card_id="c8")[0] if f["kind"] == "host"], [])
check("Host field names a host", [h for h, _ in AG.ssh_command_hosts("**Host:** old-vm (the old VM)\nHost: ssh -p 22 u@box2 x")],
      ["old-vm", "box2"])
check("review round 3: service names, git remotes, indented HTTP headers are no host", AG.ssh_command_hosts(
    "Host: Vercel, project vertex-web\n`ssh -T git@github.com`\n\n    GET / HTTP/1.1\n    Host: api.example.com\n"), [])
check("indented and -qp commands", [h for h, _ in AG.ssh_command_hosts(
    "```bash\nif ok; then\n    ssh oldbox uptime\nfi\n```\nThen `ssh -qp 2222 box3 df`.")], ["oldbox", "box3"])
check("Host: words are no host", AG.ssh_command_hosts("Host: TBD\nHost: rig\nHost: n/a"), [])
check("YAML / HTTP Host in code blocks are no ssh host (review round 2)", [f["what"] for f in run(
    "```yaml\ndb:\n  host: postgres\n```\n```http\nGET / HTTP/1.1\nHost: api.example.com\n```\nhost: oldbox", pr, card_id="c9")[0]
    if f["kind"] == "host"], [])

# 7b. Shell characters in a unit or path name reach the remote shell only quoted.
script = AG.remote_script(["a;touch x.service"], ["/home/u/$(id)"])
check("unit quoted", "'a;touch x.service'" in script, True)
check("path quoted", "'/home/u/$(id)'" in script, True)

# 8. b5: prose "ssh gave no answer" names no host (card vertex-status-b5-shell-admin).
check("b5 fixture has the prose", "ssh gave no answer" in B5, True)
pr, _ = fake(present, unit_on_rig=True)
found, _ = run(B5, pr, card_id="vertex-status-b5-shell-admin", title="Vertex status B5")
check("b5: no host finding", [f["what"] for f in found if f["kind"] == "host"], [])
for prose in ("| probe | the idle probe returned no reason (probe failed or ssh gave no answer) |",
              "The stale-setup hold \"ssh host gave\" was a false positive.",
              "market-watch on RemoteVPS via ssh read-only", "Fetch origin (ssh fetch fails on the rig)",
              "transient (network reset, ssh kex reset, timeout)", "wrap each ssh in `timeout 50`"):
    check(f"prose is no host: {prose[:40]}", AG.ssh_command_hosts(prose), [])

# 9. Real commands and Host: fields still name hosts (and an unknown one is still flagged).
pr, _ = fake(present, unit_on_rig=True)
check("code command flagged", [f["what"] for f in run("Run `ssh nohost uptime` first", pr, card_id="c4")[0]],
      ["ssh host nohost is not configured"])
check("Host field flagged", [f["what"] for f in run("Host: no-host\n\nSteps", pr, card_id="c5")[0]],
      ["ssh host no-host is not configured"])
check("fenced block flagged", [f["what"] for f in run("```bash\nset -e\nssh -p 2222 nohost2 'df -h'\n```", pr,
                                                      card_id="c6")[0]], ["ssh host nohost2 is not configured"])
check("options and user@", [h for h, _ in AG.ssh_command_hosts(
    "`timeout 50 ssh -o BatchMode=yes -t root@remote-vps systemctl status x` and `cd /x && ssh omarchy-mac fm board`")],
    ["remote-vps", "omarchy-mac"])
check("configured host ok", [f["what"] for f in run("Run `ssh remote-vps hostname`", pr, card_id="c7")[0]], [])

# 10. The remote script quotes every item; a probe without its end marker is "no answer".
script = AG.remote_script(["a.service"], ["~/x y", "/home/u/z"])
check("script quotes ~ path", "\"$HOME\"/'x y'" in script, True)
check("script ends with marker", script.strip().endswith("echo AG-PROBE-END"), True)
check("parse: cut output = None", AG.parse_remote("u0 system\n", ["a.service"], []), None)
check("parse: answers", AG.parse_remote("u0 user\np0 absent\nAG-PROBE-END\n", ["a.service"], ["/x"]),
      {"unit:a.service": "user", "path:/x": "absent"})

# 11. probes()["remote"] end to end: a fake `ssh` on PATH runs the real probe script locally (host ignored); a host that
#     does not answer is asked once per run; known items are not asked again.
import tempfile  # noqa: E402
tmp = tempfile.mkdtemp()
calls = os.path.join(tmp, "calls")
with open(os.path.join(tmp, "ssh"), "w") as f:
    f.write(f'#!/bin/sh\necho "$@" >> {calls}\ncase " $* " in *" deadhost "*) exit 255;; esac\nexec sh -s\n')
os.chmod(os.path.join(tmp, "ssh"), 0o755)
os.environ["PATH"] = tmp + os.pathsep + os.environ["PATH"]
pr = AG.probes()
got = pr["remote"]("remote-vps", ["no-such-unit-zz9.service"], [tmp + "/new-file", "/no-such-dir-zz9/x"])
check("e2e: path in an existing folder", (got or {}).get(f"path:{tmp}/new-file"), "present")
check("e2e: path and folder missing", (got or {}).get("path:/no-such-dir-zz9/x"), "absent")
check("e2e: missing unit", (got or {}).get("unit:no-such-unit-zz9.service") in ("absent", "unknown"), True)
pr["remote"]("remote-vps", ["no-such-unit-zz9.service"], [tmp + "/new-file"])  # memo: no second call
check("e2e: dead host = None", [pr["remote"]("deadhost", ["a.service"], []), pr["remote"]("deadhost", ["b.service"], [])], [None, None])
lines = open(calls).read().splitlines()
check("e2e: one call per host", [ln.split()[-3] for ln in lines], ["remote-vps", "deadhost"])
check("e2e: host keys checked, no prompt", all("StrictHostKeyChecking=yes" in ln and "BatchMode=yes" in ln for ln in lines), True)

# 12. The run budget: once REMOTE_BUDGET_S is spent, every remote answer is unknown and no ssh starts.
budget, AG.REMOTE_BUDGET_S = AG.REMOTE_BUDGET_S, 0
try:
    pr0 = AG.probes()
    check("budget spent = None", pr0["remote"]("remote-vps", ["other-unit.service"], []), None)
    check("budget spent: no ssh", len(open(calls).read().splitlines()), len(lines))
finally:
    AG.REMOTE_BUDGET_S = budget

# 13. --stale-check prints each check and the findings (the live acceptance line), and starts nothing.
out = []
AG.SP.card_list = lambda: [{"id": "vertex-portfolio-source-state-deploy", "t": "Deploy web", "n": "", "staleOk": "1"},
                           {"id": "vertex-portfolio-source-state-split"}, {"id": "vertex-agent-viewer-scope-grant-route"}]
AG.task_path = lambda c: os.path.join(FIX, "stale-host", "vertex-portfolio-source-state-deploy-task.md")
rc = AG.stale_check_cli("vertex-portfolio-source-state-deploy", pr=fake(present)[0], out=out.append)
check("cli rc", rc, 0)
check("cli line", f"unit {UNIT}: present on remote-vps (system)" in out, True)
check("cli ignores staleOk and ends with findings", out[-1], "findings: none")
check("cli unknown card", AG.stale_check_cli("no-such-card", pr=fake(present)[0], out=out.append), 2)

# 14. No user bus over ssh: `systemctl --user` fails without "No files found" -> unknown, never absent.
sysd = tempfile.mkdtemp()
with open(os.path.join(sysd, "systemctl"), "w") as f:
    f.write('#!/bin/sh\ncase "$1" in --user) echo "Failed to connect to bus: No medium found" >&2; exit 1;; esac\n'
            'echo "No files found for $3." >&2\nexit 1\n')
os.chmod(os.path.join(sysd, "systemctl"), 0o755)
os.environ["PATH"] = sysd + os.pathsep + os.environ["PATH"]
check("no user bus = unknown", (AG.probes()["remote"]("remote-vps", ["bus-test.service"], []) or {}).get("unit:bus-test.service"), "unknown")
with open(os.path.join(sysd, "systemctl"), "w") as f:
    f.write('#!/bin/sh\n[ "$1" = --user ] && shift\necho "No files found for $3." >&2\nexit 1\n')
check("both scopes not found = absent", (AG.probes()["remote"]("remote-vps", ["bus-test.service"], []) or {}).get("unit:bus-test.service"), "absent")

# 15. Large task texts stay fast (code blocks and spans are found once; fence membership by bisect).
import time  # noqa: E402
t0 = time.monotonic()
for blob in ("```\n" * 50_000, "`x` " * 50_000, "Host: a-b\n" * 20_000, "```\nssh box1 x\n```\n" * 10_000):
    AG.ssh_command_hosts(blob)
check("200 KB texts parse in < 10 s", time.monotonic() - t0 < 10, True)

# tool probe (2026-11-27): fm-isolate is the module scripts/fm_isolate.py, not a CLI; it is no "gone" tool.
tool = AG.probes()["tool"]
check("tool: fm-isolate exists as fm_isolate.py", tool("fm-isolate"), True)
check("tool: a missing tool is still missing", tool("fm-no-such-tool-xyz"), False)
check("tool: fm_gates.py module is no fm-gates CLI", tool("fm-gates"), False)

if fails:
    print("FAIL\n" + "\n".join(fails))
    sys.exit(1)
print("ok: stale-setup host checks (vertex-web on remote-vps, unreachable = unknown, forced-command aliases skipped, "
      "prose ssh is no host)")
