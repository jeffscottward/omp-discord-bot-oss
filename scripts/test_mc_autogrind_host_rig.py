#!/usr/bin/env python3
"""Regression test (card autogrind-host-rig-taskwriter, 2026-11-29): card lessons-calendar-checklist-job ("append the
lessons ... to dev-practice.md on both hosts", card field host=rig, stack vertex) failed 4 times. mc-autogrind wrote its
task with the vertex stack repo as `Repo:` and no `Host: rig`, so mc-spawn sent it to a Boat sandbox, which cannot write
~/.omp/agent/lessons or ssh to the Mac. The rig job sandbox (mc-isolate) cannot do either, so:
- a card that must change the Mac too, or edits a lessons file named without its path, is skipped (Chief starts
  it with mc-spawn --isolate off);
- a task written from a card that needs rig files gets `Host: rig (rig files: ...)`, which mc-spawn keeps on the rig;
  a rig-files-only card also gets `Repo: none (...)` (no stack-default Repo: line) and rig steps;
- a normal repo card (also one citing a report under ~/Documents) keeps its route to Boat, its Repo: line and steps.
Section 7 (card autogrind-job-inherits-repo): a card that names no repo starts in the repo of the job that found it.
"""
import datetime
import importlib.machinery
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import mc_boat  # noqa: E402
import mc_gates  # noqa: E402

loader = importlib.machinery.SourceFileLoader("mc_autogrind", os.path.join(HERE, "mc-autogrind"))
spec = importlib.util.spec_from_loader("mc_autogrind", loader)
AG = importlib.util.module_from_spec(spec)
loader.exec_module(AG)

GH = "git@github.com:owner/vertex-research-public.git"
KW = dict(repo_remote=GH, off_flag="", env_map={"owner/vertex-research-public": "omp-public"})
SRC = "https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001249902592"
fails = []


def check(name, got, want):
    if got != want:
        fails.append(f"{name}: got {got!r}, want {want!r}")


def card(cid, t, n="", **kw):
    return {"id": cid, "t": t, "n": n, "s": "planned", "stack": "vertex", "src": SRC, "cts": 1795961332051, **kw}


def skip(c, task_text=""):
    ctx = {"byId": {c["id"]: c}, "holds": set(), "cfg": dict(AG.DEFAULTS), "now": 0, "recent": {}, "freeze": None,
           "queued": set(), "budget": 6, "stack": c.get("stack"), "taskText": task_text, "explain": {},
           "nowDt": datetime.datetime(2026, 11, 23, 17, 0)}  # Mon 17:00 ET: the service-deploy window is open
    return AG.skip_reason(c, ctx)


def route(text, c=None):
    return mc_boat.explain_boat_route("auto", None, card=c or {"id": "x"}, task_text=text, **KW)


TMP = tempfile.mkdtemp(prefix="mc-autogrind-host-rig-")
AG.MCDIR = TMP  # never write the live tasks dir


def written(c):
    return open(AG.write_task_from_card(c), encoding="utf-8").read()


# 1. The failed card (title + its note as written into its task on 2026-11-29): skipped, never started in a sandbox.
LESSONS_T = ("Append the lessons of card vertex-calendar-spread-checklist-spreadstrader to dev-practice.md on both "
             "hosts")
LESSONS_N = ("Text to append: ~/Documents/reports/web/vertex-calendar-spread-checklist-spreadstrader/"
             "lessons-for-dev-practice.md (6 points: pre-push gate formats SVG and lints Markdown; review before the "
             "first push; /post decided needs channel; neutral kb-chat consult; master rule list files; EGM review "
             "yield). Flow: short. Both hosts (rig file, then Mac over ssh). Not fixed on the spot (other-repo): "
             "~/.omp/agent/lessons is read-only inside the autogrind sandbox and ssh to the Mac is blocked there")
lessons = card("lessons-calendar-checklist-job", LESSONS_T, LESSONS_N, host="rig", area="rig")
check("lessons card: Mac need", mc_gates.card_needs_mac(lessons), True)
check("lessons card: start policy sees an isolate-off need", mc_gates.card_needs_isolate_off(lessons), True)
check("lessons card: skipped", skip(lessons),
      "needs ssh to the Mac (no job sandbox reaches it; Chief: mc-spawn --isolate off)")
now_note = card("lessons-calendar-checklist-job", LESSONS_T, "🤖 auto-decided (owner rule 2026-11-19, no hard gate): "
                "https://discord.com/channels/1/2/3", host="rig")
check("lessons card, current note: still skipped (title says both hosts)", skip(now_note).startswith("needs ssh to the Mac"),
      True)
rig_only_lessons = card("lessons-x", "Append the lessons of card vertex-x to dev-practice.md")
check("lessons file named without path: read-only edit", skip(rig_only_lessons).startswith("edits a read-only host path"),
      True)
check("lessons/<file>.md path: read-only edit",
      skip(card("lessons-y", "Add the review rule to lessons/agent-style.md")).startswith("edits a read-only host path"), True)
check("a repo's own browser.md is no lessons file", skip(card("b", "Update docs/browser.md with the new flags")), None)

# Its task, when one is written (Start-button or Chief path): Host: rig with named needs, short flow, no Repo line.
lt = written(lessons)
host_line = next((ln for ln in lt.splitlines() if ln.startswith("Host:")), "")
check("lessons task: Host line", host_line,
      "Host: rig (rig files: ~/.omp/agent/lessons, ~/Documents/reports/web/vertex-calendar-spread-checklist-spreadstrader/"
      "lessons-for-dev-practice.md; ssh to the Mac (both hosts))")
check("lessons task: Flow short (from the note)", "\nFlow: short\n" in lt, True)
check("lessons task: Repo none", "\nRepo: none (rig files only" in lt, True)
check("lessons task: no GitHub Repo line", any(ln.startswith("Repo: ~") or ln.startswith("Repo: /") for ln in lt.splitlines()),
      False)
check("lessons task: rig steps", "edit the rig files the card names as targets in place" in lt, True)
env, why = route(lt, lessons)
check("lessons task: mc-spawn keeps it on the rig", (env, "rig need: rig files" in why), (None, True))

# 2. A rig-files-only card a rig job sandbox can do (~/.config/gws is writable there): it starts, on the rig.
gws = card("gws-timeout", "Set the GWS CLI timeout to 30 s in ~/.config/gws/settings.json")
check("gws card: not skipped", skip(gws), None)
check("gws card: Host value", AG.card_rig_host(gws), "rig (rig files: ~/.config/gws/settings.json)")
gt = written(gws)
check("gws task: Flow full (no append)", "\nFlow: full\n" in gt, True)
check("gws task: Repo none", "\nRepo: none (" in gt, True)
check("gws task: write_repo_line keeps Repo none", AG.write_repo_line(AG.task_path({"id": "gws-timeout"}) or
                                                                       os.path.join(TMP, "tasks", "gws-timeout-task.md"),
                                                                       os.path.expanduser("~/Github/trading/x"))[1], False)
check("gws task: repo_choice reads Repo none as explicit Repo: none (never falls back to stack repo)",
      AG.repo_choice(gws, gt, "vertex"),
      (None, "explicit Repo: none"))
check("gws task: resolve_run_cwd uses neutral repoless start folder even on vertex stack",
      AG.resolve_run_cwd(gws, gt, "vertex"),
      (AG.DEFAULT_REPOLESS_CWD, "repoless"))
check("gws task: Repo none ignores passing ~/Github path in body",
      AG.repo_choice(gws, gt + "\nSee ~/Github/tools/omp-discord-bot for context.\n", "discord"),
      (None, "explicit Repo: none"))
for variant in ("Repo: N/A\n", "Repo: -\n", "Repo: `-`\n", "Repo: `none`\n"):
    check(f"repo_choice {variant.strip()}",
          AG.repo_choice({"t": "T", "n": ""}, variant, "vertex"),
          (None, "explicit Repo: none"))
check("repo_choice does not false-match Repo: none-existent",
      AG.repo_choice({"t": "T", "n": ""}, "Repo: none-existent\n", "no-such-stack")[1] != "explicit Repo: none",
      True)
check("repo_choice ignores fenced Repo: none in task body",
      AG.repo_choice({"t": "T", "n": ""}, "```\nRepo: none\n```\n", "no-such-stack")[1] != "explicit Repo: none",
      True)
check("repo_choice unwritten rig-files-only card returns explicit Repo: none",
      AG.repo_choice(gws, "", "vertex"),
      (None, "explicit Repo: none"))
check("resolve_run_cwd unwritten rig-files-only card on vertex stack uses repoless cwd",
      AG.resolve_run_cwd(gws, "", "vertex"),
      (AG.DEFAULT_REPOLESS_CWD, "repoless"))
env, why = route(gt)
check("gws task: local", (env, "rig need: rig files" in why), (None, True))
brief = AG.write_brief(gws, "vertex", os.path.join(TMP, "tasks", "gws-timeout-task.md"), gt)
env, why = route(open(brief, encoding="utf-8").read())
check("gws brief (what mc-spawn reads): local", (env, "rig need: rig files" in why), (None, True))
check("task_preview = written header", AG.task_preview(gws), "\n".join(gt.splitlines()[:3]) + "\n")

# pick(): a card with no task file yet is routed by the header run() will write: rig Claude lane, not Boat Claude.
seen = []


def boat_ok(c, stack, text):
    seen.append(text)
    return route(text, c)[0] is not None


pctx = {"byId": {"gws-timeout": gws}, "holds": set(), "cfg": dict(AG.DEFAULTS), "now": 0, "recent": {}, "freeze": None,
        "queued": set(), "budget": 6, "stackOf": lambda c: c["stack"], "boatOk": boat_ok,
        "repo": lambda c, stack, text: AG.repo_choice(c, text, stack),
        "lanes": {"vertex": {"boatclaude": 1, "claude": 1}}}
gws_nofile = dict(gws, id="gws-timeout-2")
starts, skipped = AG.pick([gws_nofile], pctx, {"vertex": 2})
check("pick: started", [c["id"] for c, _ in starts], ["gws-timeout-2"])
check("pick: rig Claude lane", pctx.get("laneOf", {}).get("gws-timeout-2"), "claude")
check("pick: boatOk saw the Host line", any("\nHost: rig (rig files: ~/.config/gws/settings.json)" in s for s in seen), True)

# Card autogrind-rig-live-check-routing: only the note says Boat lacks the access. pick() must see that before the task
# file exists, so the card takes the rig lane, as the written task does.
lacks = card("vertex-speed-check", "Check the lead speed after the deploy",
             "Needs the rig service and an admin login, which a Boat job does not have")
lctx = {**pctx, "repo": None, "byId": {lacks["id"]: lacks}, "lanes": {"vertex": {"boatclaude": 1, "claude": 1}}, "laneOf": {}}
AG.pick([lacks], lctx, {"vertex": 2})
check("pick: a note that says Boat lacks access takes the rig lane", lctx["laneOf"].get(lacks["id"]), "claude")
check("written task: same route", route(written(lacks), lacks)[0], None)
unit = card("vertex-speed-unit", "Verify the new lead form live after the deploy", "Read MemoryPeak of web-front.service.")
lctx = {**lctx, "byId": {unit["id"]: unit}, "lanes": {"vertex": {"boatclaude": 1, "claude": 1}}, "laneOf": {}}
AG.pick([unit], lctx, {"vertex": 2})
check("pick: a live check whose note names the unit takes the rig lane", lctx["laneOf"].get(unit["id"]), "claude")
check("written live check: same route", route(written(unit), unit)[0], None)
plain = card("vertex-speed-plain", "Check the lead speed after the deploy", "Read the chart code")
lctx = {**lctx, "byId": {plain["id"]: plain}, "lanes": {"vertex": {"boatclaude": 1, "claude": 1}}, "laneOf": {}}
AG.pick([plain], lctx, {"vertex": 2})
check("pick: the same card without that note stays on Boat", lctx["laneOf"].get(plain["id"]), "boatclaude")

# 3. A normal vertex code card citing a report under ~/Documents: no Host line, Repo line kept, Boat route.
code = card("vertex-legend", "Fix the chart legend overlap on the lab page",
            "Report at ~/Documents/reports/web/vertex-legend/ (screenshot). Change src/lab/Chart.tsx and its test.")
check("code card: not skipped", skip(code), None)
check("code card: no Host", AG.card_rig_host(code), None)
ct = written(code)
check("code task: no Host line", "\nHost:" in ct, False)
check("code task: Flow full", "\nFlow: full\n" in ct, True)
check("code task: no Repo none", "Repo: none" in ct, False)
check("code task: normal steps", "2. Do the work in a worktree, with tests" in ct, True)
check("code task: Boat env", route(ct)[0], "omp-public")
check("code task: the stack Repo line is still written", AG.write_repo_line(
    os.path.join(TMP, "tasks", "vertex-legend-task.md"), os.path.expanduser("~/Github/trading/vertex-research-public"))[1],
    True)

# 4. A code card that reads a rig config file: Host: rig (it needs the file), but repo steps and Repo line stay.
viewer = card("vertex-viewer-route", "Add the agent-viewer scope grant route",
              "Implement the endpoint; it reads ~/.config/vertex/agent-viewer.env.")
vt = written(viewer)
check("code+rig file: Host line", "\nHost: rig (rig files: ~/.config/vertex/agent-viewer.env)\n" in vt, True)
check("code+rig file: no Repo none", "Repo: none" in vt, False)
check("code+rig file: normal steps", "2. Do the work in a worktree, with tests" in vt, True)

# 5. Signs that are no rig need.
check("URL path: no Host", AG.card_rig_host(card("u", "Check the page",
                                                 "See https://omarchy-rig.x.ts.net/reports/~/.config/x")), None)
check("boat-only card: no Host", AG.card_rig_host(card("bo", "Edit ~/.config/gws/settings.json", boatOnly=1)), None)
check("bare host=rig: bare Host", AG.card_rig_host(card("h", "Fix the chart legend", host="rig")), "rig")
check("bare host=rig: not rig-files-only", AG.card_rig_files_only(card("h", "Tidy the lab notes", host="rig")), False)
check("host=rig + rigNeed: bare Host (mc-spawn reads the card's rigNeed)",
      AG.card_rig_host(card("g", "Run the bench", host="rig", rigNeed="GPU benchmark")), "rig")
check("receipt text names no rig path", AG.card_rig_host(card(
    "gr", "3D pilot scan on the iPhone", "🧾 Receipt done (11-20): scp model.usdz ~/Documents/reports/web/x/")), None)
check("rig + Mac (a report topic) is no Mac need",
      mc_gates.card_needs_mac(card("ink", "Infographic report for Inkling-2-Mini install (rig + Mac)")), False)
check("negated ssh is no Mac need", mc_gates.card_needs_mac(card("ns", "Tidy the notes", "No ssh to the Mac needed.")), False)
check("blocked ssh is no Mac need",
      mc_gates.card_needs_mac(card("bs", "Tidy the notes", "ssh to the Mac is blocked there.")), False)

# 6. Edits of rig home paths the job sandbox cannot write are skipped; writable ones start.
check("edit of a read-only config: skipped",
      skip(card("wb", "Update ~/.config/waybar/config.jsonc to show the clock")),
      "edits ~/.config/waybar/config.jsonc, which the job sandbox cannot write (Chief starts it)")
check("append to ~/Documents outside reports: skipped",
      (skip(card("dn", "Append the summary to ~/Documents/notes/x.md")) or "").startswith("edits ~/Documents/notes/x.md"),
      True)
check("write to ~/Documents/reports: starts", skip(card("dr", "Write the report to ~/Documents/reports/web/x/index.md")),
      None)
check("edit of ~/.config/gws (writable): starts", skip(card("gw", "Update ~/.config/gws/settings.json: set the request timeout to 30 seconds")), None)
check("read of a read-only config: starts", skip(card("rd", "Check the clock module in ~/.config/waybar/config.jsonc")),
      None)
check("repo path edit: starts", skip(card("gh", "Update ~/Github/trading/vertex-research-public/README.md with the new setup steps")), None)
check("placeholder path is no edit target", mc_gates.home_edit_ro("Save the key: secret-drop --dest ~/.config/<app>/<file>"), None)
check("bare top folder is no edit target", mc_gates.home_edit_ro("The tool writes ~/.config when it starts"), None)
# Owner, trading and secrets gates name the hold first; the sandbox rules never mask them.
check("secrets card editing ~/.config keeps its secrets hold",
      skip(card("se", "Store the Tailscale API key in ~/.config/tailscale/api-key", tags=["secrets"])),
      "needs secrets/sign-in not on the rig")
# Descriptions, negations, tool names and past results are no edit order; code cards are never held by this rule.
for t, n in (("Fix the notifier state file", "The notifier writes ~/.local/state/omp-notify/last.json on each run."),
             ("Tidy the waybar notes", "The job cannot rewrite ~/.config/waybar/config.jsonc in the sandbox."),
             ("Check the openbb ingest", "vertex-openbb-install resolves to ~/.local/state/vertex/openbb.json here."),
             ("Clean up the boat flag notes", "The sweep wrote a manual ~/.local/state/mc-spawn/boat.off earlier.")):
    check(f"no edit order: {t}", skip(card("d-" + t[:8].replace(" ", "-"), t, n)), None)
check("repo docs/trading.md is no lessons file",
      skip(card("dt", "Add the lessons learned so far to docs/trading.md in the vertex repo")), None)
# The Start press refuses the same cards (mc_start_policy reads mc_gates).
import mc_start_policy  # noqa: E402
for c in (rig_only_lessons, card("wb2", "Update ~/.config/waybar/config.jsonc to show the clock"), lessons):
    r = mc_start_policy.press_refusal(c, [])
    check(f"Start press refuses {c['id']}", (r or {}).get("class"), "isolate-off")
check("Start press starts the gws card", mc_start_policy.press_refusal(gws, []), None)
check("Start press starts the code card", mc_start_policy.press_refusal(code, []), None)
# Review round 3: bot code cards named by a module plus a home path are no rig-files-only work.
for t in ("bwrap sandbox: allow-list writable sub-paths of ~/.cache, ~/.local/state and ~/.omp",
          "mc_host_gate: allow ~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh in _op_restart",
          "mc-autogrind: skip host-only cards by fields (rigNeed ~/.local/share/harness-tick)",
          "Mount remaining host-control ~/.local/state dirs read-only in the job sandbox"):
    bc = card("bot-" + t[:6].replace(" ", "-"), t, stack="meta-dev")
    check(f"bot code card is not rig-files-only: {t[:30]}", AG.card_rig_files_only(bc), False)
    check(f"bot code card keeps normal steps: {t[:30]}", "2. Do the work in a worktree, with tests" in written(bc), True)
check("noun 'install' is no order", mc_gates.home_edit_ro("The host install writes ~/.local/bin/vertex-openbb-ingest."),
      None)
# "both hosts" in status text is no Mac need; in an order it is.
ntfy = card("ntfy-retry", "Fix the ntfy sender: retry on HTTP 429 in notify.mjs",
            "Setup already done: ntfy.json enabled=true (both hosts). Remaining: add the retry and a test.")
check("status-text both hosts: no Mac need", mc_gates.card_needs_mac(ntfy), False)
check("status-text both hosts: starts", skip(ntfy), None)
check("result text 'updated on both hosts': no Mac need",
      mc_gates.card_needs_mac(card("u2", "Tidy notes", "AGENTS.md updated on both hosts.")), False)
check("order 'Remove … (both hosts)': Mac need",
      mc_gates.card_needs_mac(card("or", "Remove paid OpenRouter Opus fallback (both hosts)")), True)
# A released ingest-install card installs through the host broker: the Start press does not refuse it for the path.
ing = card("ing", "Install the OpenBB ingest wrapper", "Install the wrapper to ~/.local/bin/vertex-openbb-ingest",
           risk="ingest-install", autostart="1")
import mc_release_store  # noqa: E402
_rel = mc_release_store.is_released
mc_release_store.is_released = lambda card, profile, home=None: True
try:
    check("released ingest card: no host-path refusal", (mc_start_policy.press_refusal(ing, []) or {}).get("reason"),
          None)
finally:
    mc_release_store.is_released = _rel
# Regex cost: a long sentence with "ssh" stays fast (anchored _NO_SSH_RE).
import time  # noqa: E402
t0 = time.process_time()
mc_gates.mac_need_text({"t": "x", "n": ("word " * 4000) + "ssh to the Mac is blocked"})
check("_NO_SSH_RE on 20k chars under 1 s", time.process_time() - t0 < 1.0, True)
# Review round 3: a released ingest card that must change the Mac is still held; a time-held lessons card is not armable.
ing_mac = card("ingm", "Install the OpenBB ingest wrapper on both hosts", risk="ingest-install", autostart="1")
mc_release_store.is_released = lambda card, profile, home=None: True
try:
    check("released ingest card with a Mac need: held", (skip(ing_mac) or "").startswith("needs ssh to the Mac"), True)
finally:
    mc_release_store.is_released = _rel
held = card("arm-l", "Append the lessons of card vertex-x to dev-practice.md", until="2099-01-01T00:00:00Z")
TG = [{"rule": "until", "reason": "waits until 2099-01-01", "eta": None}]
check("time-held plain card is armable (control)",
      mc_start_policy.armable(TG, card("arm-p", "Tidy the lab page labels for the chart legend", until="2099-01-01T00:00:00Z")),
      [])
check("time-held lessons card is not armable", mc_start_policy.armable(TG, held), None)
check("sandbox_writable", [mc_gates.sandbox_writable(r) for r in (".config/gws/x", ".omp/agent/lessons/a.md",
                                                            ".omp/agent/notes.md", ".local/bin/x", "Documents/reports/a",
                                                            "Documents/a", ".omp/natives/v1/x.node")],
      [True, False, True, False, True, False, False])
check("bare omarchy-mac mention is no Mac need",
      mc_gates.card_needs_mac(card("m", "Note that the keybind was tested on omarchy-mac")), False)
check("receipt text is no Mac need",
      mc_gates.card_needs_mac(card("r", "Tidy notes", "🧾 Receipt done (11-21): live on both hosts")), False)
check("a card about such cards is no Mac need",
      mc_gates.card_needs_mac(card("a", "task writer: add Host: rig for cards that edit rig files or ssh to the Mac")),
      False)
check("ssh omarchy-mac command is a Mac need",
      mc_gates.card_needs_mac(card("s", "Check APFS", "Run `ssh omarchy-mac diskutil list` and record it")), True)

# Card fm-gates-mac-rigneed: mac_need_text reads rigNeed and MAC_NEED_RE matches "ssh to/into/on omarchy-mac|mac-dev".
rn_mac = card("rn-mac", "Upgrade Inkling Vulkan experts", "Build and benchmark", rigNeed="ssh to omarchy-mac")
check("rigNeed 'ssh to omarchy-mac': card_needs_mac", mc_gates.card_needs_mac(rn_mac), True)
check("rigNeed 'ssh to omarchy-mac': needs_isolate_off", mc_gates.card_needs_isolate_off(rn_mac), True)
check("rigNeed 'ssh to omarchy-mac': skip_reason holds",
      (skip(rn_mac) or "").startswith("needs ssh to the Mac"), True)
check("rigNeed 'ssh to mac-dev': card_needs_mac",
      mc_gates.card_needs_mac(card("rn-md", "Check brew", "Verify", rigNeed="ssh to mac-dev")), True)
check("note 'ssh into omarchy-mac': card_needs_mac",
      mc_gates.card_needs_mac(card("n-om", "Check Mac", "Need to ssh into omarchy-mac for logs")), True)
check("note 'ssh on mac-dev': card_needs_mac",
      mc_gates.card_needs_mac(card("n-md", "Check Mac", "Run ssh on mac-dev to inspect")), True)
check("negated rigNeed 'no ssh to omarchy-mac': no Mac need",
      mc_gates.card_needs_mac(card("rn-no", "Local build", "Only rig", rigNeed="no ssh to omarchy-mac needed")), False)

check("MAC_NEED_RE matches full 'ssh to mac-dev' (not truncated to 'ssh to mac')",
      (mc_gates.MAC_NEED_RE.search("ssh to mac-dev") or type("", (), {"group": lambda *_: None})()).group(0),
      "ssh to mac-dev")
ro_rigneed = card("ro-rn", "Update ~/.config/waybar/config.jsonc", "Adjust bar spacing", rigNeed="local desktop test")
check("rigNeed with code word ('test') does not bypass card_sandbox_write_ro",
      bool(mc_gates.card_sandbox_write_ro(ro_rigneed)), True)
check("rigNeed with code word ('test') does not flip card_rig_only",
      AG.card_rig_only(ro_rigneed), True)
check("card_rig_host sees Mac need in rigNeed",
      "ssh to the Mac" in (AG.card_rig_host(rn_mac) or ""), True)

# Card autogrind-route-ci-config-to-rig: ci-config cards get Host: rig (rig-only GitLab repo: ...),
# keep normal code steps (never Repo: none rig-files-only), and meta-dev cards about ci-config do not false-positive.
ci_gr = card("safo-review-sha-ci-config-example-org-title-factory",
             "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config and land PR (Host: rig)")
ci_ibkr = card("safo-review-sha-ci-config-ibkr-monitor",
               "Review freshness check: wire review-freshness job + scripts/test_mc_review.py into ibkr-monitor.yml in owner/ci-config (Host: rig)")
ci_meta = card("autogrind-route-ci-config-to-rig",
               "omp-discord-bot: mc-autogrind/mc-spawn route ci-config and boat-gitlab.allow-excluded cards to rig with rigNeed",
               "Not fixed on the spot (other-repo): mc-autogrind/mc-spawn live in omp-discord-bot; no access to rig-only GitLab owner/ci-config (!owner/ci-config).")
check("ci-config card: Host names rig-only GitLab repo",
      AG.card_rig_host(ci_gr),
      "rig (rig-only GitLab repo: owner/ci-config (not in boat-gitlab.allow))")
check("ci-config card: not rig-files-only", AG.card_rig_files_only(ci_gr), False)
ci_task = written(ci_gr)
check("ci-config task: Host header written",
      "\nHost: rig (rig-only GitLab repo: owner/ci-config (not in boat-gitlab.allow))\n" in ci_task, True)
check("ci-config task: no Repo none", "Repo: none" in ci_task, False)
check("ci-config task: routes local with zero warnings",
      (route(ci_task, ci_gr)[0], "WARNING" in route(ci_task, ci_gr)[1]), (None, False))
check("ci-config task_preview matches written header",
      AG.task_preview(ci_ibkr), "\n".join(written(ci_ibkr).splitlines()[:3]) + "\n")
check("meta-dev card about ci-config: no Host", AG.card_rig_host(ci_meta), None)

# Card autogrind-route-legacy-sync-to-rig: scripts/legacy-sync.mjs and ~/Documents/reports/web/chief sync/deploy
# cards get Host: rig (rig files: ...), keep normal code steps (never Repo: none), and meta-dev cards do not match.
ls_sync = card(
    "firstmate-dashboard-sync-force-start",
    "Run scripts/legacy-sync.mjs in ~/Github/tools/mc-dashboard to pull omp-discord-bot commit 5cb1a631cd "
    "(kit/dashboard/web/app.js FORCEN / Force start strip), rebuild dist/client, deploy, and verify "
    "https://omarchy-rig.example-tailnet.ts.net/reports/chief/ shows Force start",
)
mc_web_deploy = card(
    "chief-web-deploy-app",
    "Deploy kit/dashboard/web/app.js to ~/Documents/reports/web/chief/ and verify live",
)
mc_web_noncode = card(
    "chief-web-sync-plain",
    "Sync ~/Documents/reports/web/chief/index.html",
)
ls_meta = card(
    "autogrind-route-legacy-sync-to-rig",
    "omp-discord-bot: mc-autogrind/mc-spawn route scripts/legacy-sync.mjs and ~/Documents/reports/web/chief sync/deploy cards to rig with rigNeed",
    "Not fixed on the spot (other-repo): omp-discord-bot is outside this Boat sandbox (proxy returns 403)",
)
check("legacy-sync card: Host names rig files",
      AG.card_rig_host(ls_sync),
      "rig (rig files: scripts/legacy-sync.mjs (~/Documents/reports/web/chief))")
check("legacy-sync card: not rig-files-only", AG.card_rig_files_only(ls_sync), False)
check("legacy-sync card: not skipped by isolate/ro gates", skip(ls_sync), None)
ls_task = written(ls_sync)
check("legacy-sync task: Host header written",
      "\nHost: rig (rig files: scripts/legacy-sync.mjs (~/Documents/reports/web/chief))\n" in ls_task, True)
check("legacy-sync task: no Repo none", "Repo: none" in ls_task, False)
check("legacy-sync task: routes local with zero warnings",
      (route(ls_task, ls_sync)[0], "WARNING" in route(ls_task, ls_sync)[1]), (None, False))
check("legacy-sync task_preview matches written header",
      AG.task_preview(ls_sync), "\n".join(ls_task.splitlines()[:3]) + "\n")
check("chief web deploy card: Host names rig files",
      AG.card_rig_host(mc_web_deploy),
      "rig (rig files: ~/Documents/reports/web/chief sync/deploy)")
check("chief web deploy card: not rig-files-only", AG.card_rig_files_only(mc_web_deploy), False)
check("chief web deploy card: not skipped by isolate/ro gates", skip(mc_web_deploy), None)
check("non-code chief web sync card: single rig files entry (no duplicate)",
      (AG.card_rig_host(mc_web_noncode) or "").count("rig files:"), 1)
check("meta-dev card about legacy-sync: no Host", AG.card_rig_host(ls_meta), None)

# 7. Card autogrind-job-inherits-repo (2026-12-28): card menu-park-answer-times was found by a job in omp-discord-bot. It
# named no repo, so it started in /tmp, and the push broker refused its push. Such a card starts in the repo of its finder.
GHUB = os.path.realpath(os.path.join(TMP, "Github"))
for rel in ("tools/some-bot", "tools/other-tool", "tools/dashboard-kit", "trading/some-engine"):
    subprocess.run(["git", "init", "-q", os.path.join(GHUB, rel)], check=True)
    subprocess.run(["git", "-C", os.path.join(GHUB, rel), "remote", "add", "origin",
                    f"git@github.com:acme/{os.path.basename(rel)}.git"], check=True)
DEEP = os.path.join(GHUB, "tools/deep-tool")
subprocess.run(["git", "init", "-q", DEEP], check=True)
subprocess.run(["git", "-C", DEEP, "remote", "add", "origin", "git@gitlab.com:grp/sub/deep-tool.git"], check=True)
subprocess.run(["git", "init", "-q", os.path.join(TMP, "outside")], check=True)
BOT, OTHER = os.path.join(GHUB, "tools/some-bot"), os.path.join(GHUB, "tools/other-tool")
AG.REPO_ROOT, AG.BIN_DIR = GHUB, os.path.join(TMP, "no-bin")
AG._REPOS = AG._REMOTES = AG._NESTED = AG._COMMANDS = None
AG.SP.STACKS_FILE = os.path.join(TMP, "no-stacks.json")
AG.SP.SPAWNED = os.path.join(TMP, "spawned.jsonl")
ITEMS = []
AG.SP.card_list = lambda: ITEMS
REPOLESS = (AG.DEFAULT_REPOLESS_CWD, "repoless")


def found(cards=(), spawned=(), text="", stack="infra", n="It misses a park answer on a shared menu.", **kw):
    """Where a card without a repo starts when the job of card `finder` filed it."""
    ITEMS[:] = cards
    with open(AG.SP.SPAWNED, "w", encoding="utf-8") as f:
        f.writelines(json.dumps({"card": "finder", **r}) + "\n" for r in spawned)
    return AG.resolve_run_cwd({"id": "child", "t": "Read the park answers per card", "n": n, "foundBy": "finder", **kw}, text, stack)


FINDER = {"id": "finder", "repo": BOT}
check("found-by: the repo field of the finder", found([FINDER]), (BOT, "found-by"))
check("found-by: the start folder of the finder", found([{"id": "finder"}], [{"cwd": BOT}]), (BOT, "found-by"))
check("found-by: the finder is in the archive", found([], [{"cwd": BOT}]), (BOT, "found-by"))
check("found-by: a worktree that is gone", found([], [{"cwd": BOT, "worktree": BOT + "-wt-park-answers"}]), (BOT, "found-by"))
check("found-by: a cwd in a worktree", found([], [{"cwd": BOT + "-wt-park-answers/scripts"}]), (BOT, "found-by"))
check("found-by: the field wins over a start", found([FINDER], [{"cwd": OTHER}]), (BOT, "found-by"))
check("found-by: a broken field falls back to the start", found([{"id": "finder", "repo": TMP + "/gone"}], [{"cwd": BOT}]), (BOT, "found-by"))
check("found-by: the newest start in a repo", found([], [{"cwd": BOT}, {"cwd": OTHER}, {"cwd": "/tmp"}]), (OTHER, "found-by"))
check("found-by: a task file with the note", found([FINDER], text="# Task: x\nFlow: full\n\n## Goal\nRead the answers\n"), (BOT, "found-by"))
# The card itself decides first, and the old start in /tmp stays where the repo of the finder is not known or not meant.
check("no foundBy: no repo", found([FINDER], foundBy=None), REPOLESS)
check("foundBy is a pane: no repo", found([FINDER], foundBy="pane:wB:p538"), REPOLESS)
check("foundBy is the card itself: no repo", found([{"id": "child", "repo": BOT}], foundBy="child"), REPOLESS)
check("the finder had no repo: no repo", found([{"id": "finder"}], [{"cwd": "/tmp"}]), REPOLESS)
check("the finder ran outside ~/Github: no repo", found([], [{"cwd": os.path.join(TMP, "outside")}]), REPOLESS)
check("a start of a different card: no repo", found([], [{"card": "x", "cwd": BOT}]), REPOLESS)
check("the card names its repo", found([FINDER], n="The bug is in other-tool."), (OTHER, "named"))
check("the card has a repo field", found([FINDER], repo=OTHER), (OTHER, "card"))
check("Repo: none", found([FINDER], text="# Task: x\nRepo: none (rig files only)\n"), REPOLESS)
check("other-repo follow-up", found([FINDER], n="Not fixed on the spot (other-repo): the fix is in the mail tool."), REPOLESS)
check("the text rules the repo out", found([FINDER], n="The fix is not in some-bot."), REPOLESS)
OLD_TASK = "# Task: x\nFlow: full\n\n## Context (card note)\nChange the settings.\n"
for n, text in (("Change the settings. Repo: none.", ""), ("Repo: none. Change the settings.", OLD_TASK),
                ("📨 answered 12-28: go ⏪ before: Repo: none", OLD_TASK), ("Repo: -\nChange the settings.", OLD_TASK)):
    check(f"Repo: none in the note: {n}", found([FINDER], n=n, text=text), REPOLESS)
for n in ("Change it. **Repo:** none (settings only)", "Change it. Repo: **none**", 'Change it. Repo: "none"'):
    check(f"Repo: none with marks: {n}", found([FINDER], n=n), REPOLESS)
for n in ("Fix the parser in acme/new-tool.", "acme/new-tool: fix the parser", "Open a PR on `Acme/new-tool`", "acme/new-tool#12 is wrong",
          "Work in the repo acme/new-tool.", "github.com/else/new-tool needs a fix", "See https://github.com/else/new-tool/pull/3.",
          "See https://github.com/else/new-tool/blame/main/src/a.ts#L40.", "See https://github.com/acme/new-tool/milestone/3.",
          "See https://gitlab.com/else/new-tool/-/boards.", "Fix www.github.com/else/new-tool.",
          "See https://omarchy-rig.x.ts.net:8446/else/new-tool/-/boards.", "See https://gitlab.com/grp/sub/new-tool/-/boards.",
          "See http://127.0.0.1:8080/else/new-tool/-/boards.", "See http://127.0.0.1:8080/else/new-tool/-/merge_requests/3."):
    check(f"a repo with no checkout: {n}", found([FINDER], n=n), REPOLESS)
for n in ("The bug is in src/ask/ask-repeat.ts.", "The work is in scripts/mc-spawn.", "A push/pull check on GitLab fails.",
          "GitLab CI/CD fails.", "It does not work in dark/light mode.", "The log is /var/log/acme/x.log.",
          "The cause is not in acme/other-tool.", "The cause is not in github.com/acme/other-tool.",
          "The cause is not in https://gitlab.com/grp/sub/deep-tool.", "The cause is not in grp/sub/deep-tool.",
          "Rotate the token at https://github.com/settings/tokens.", "See https://docs.github.com/en/actions.", "Steps in the repo:\n- read the code\n- add a test",
          "Wrong state in the repo: - the answer is lost", "Tests in the repo: none of them reads a park answer."):
    check(f"a path, a word pair or a ruled-out repo with a checkout: {n}", found([FINDER], n=n), (BOT, "found-by"))
check("the title rules the repo out", found([FINDER], t="Fix the park answers, not in some-bot"), REPOLESS)
check("a ruled-out repo is not replaced by an older start",
      found([FINDER], [{"cwd": OTHER}], n="The fix is not in some-bot."), REPOLESS)
PARTIAL = "The dashboard has a wrong label."
check("a partial word points at a different repo", "dashboard-kit" in AG.repo_choice({"id": "child", "t": "x", "n": PARTIAL}, "", "infra")[1], True)
check("the repo of the finder is stronger than a partial word", found([FINDER], n=PARTIAL), (BOT, "found-by"))
check("a trading repo needs its name in the card", found([{"id": "finder", "repo": os.path.join(GHUB, "trading/some-engine")}]), REPOLESS)
check("a broken Repo: line still asks", found([FINDER], text="Repo: ~/Github/gone/gone\n")[0], None)
check("a clone URL with no checkout still asks", found([FINDER], n="Clone git@github.com:else/new-tool.git.")[0], None)
check("a Example Org card still asks", found([FINDER], n="The Example Org page is wrong.")[0], None)

# The brief says that a job without a repo cannot push, and how it gets a start in the right repo.
child = {"id": "child", "t": "Read the park answers per card", "s": "backlog", "stack": "infra", "foundBy": "kb-refresh", "src": SRC}
TASK = "# Task: x\nFlow: full\n"
for how, cwd, words in (("repoless", "/tmp", "every push from this job is refused"), ("found-by", BOT, f"(its `foundBy` field): `{BOT}`")):
    note = AG.start_folder_note(child, cwd, how, TASK, "infra")
    with open(AG.write_brief(child, "infra", "t.md", TASK, folder_note=note), encoding="utf-8") as f:
        text = f.read()
    check(f"{how}: the brief has the note", words in text and 'Repo: <org>/<repo>" --until' in text, True)
    check(f"{how}: only a job on the rig sets the field", "`mc field child repo <org>/<repo>`" in text, how == "repoless")
    check(f"{how}: the note holds no start", skip(child, text), skip(child, text.replace(note, "")))
    check(f"{how}: the note changes no Boat route", mc_boat.explain_boat_route("auto", None, card=child, task_text=text, **KW),
          mc_boat.explain_boat_route("auto", None, card=child, task_text=text.replace(note, ""), **KW))
for how in ("named", "card", "stack", "stack-default", "task"):
    check(f"{how}: no note", AG.start_folder_note(child, BOT, how, TASK, "infra"), "")
for name, c, text in (("field", {**child, "repo": "gitlab-rig:owner/ci-config"}, TASK),
                      ("title", {**child, "t": "Wire the freshness job into some.yml in owner/ci-config"}, TASK),
                      ("Repo: line", child, TASK + "Repo: gitlab-rig:owner/ci-config\n")):
    check(f"a rig GitLab repo with no checkout ({name}): repoless", AG.resolve_run_cwd(c, text, "infra"), REPOLESS)
    check(f"a rig GitLab repo with no checkout ({name}): no note", AG.start_folder_note(c, "/tmp", "repoless", text, "infra"), "")

# A stack with "always": true (Example Org) never asks which repo: `Repo: none` wins over a `repo` field with no checkout. The
# note then sends the job to the owner, because a new start would end in /tmp again, without end.
defaults, AG.STACK_REPOS_FILE = AG.STACK_REPOS_FILE, os.path.join(TMP, "always.json")
with open(AG.STACK_REPOS_FILE, "w", encoding="utf-8") as f:
    json.dump({"stacks": {"example-org": {"always": True, "code": BOT}}}, f)
NONE_TASK = TASK + "Repo: none (rig files only)\n"
for name, c, text, words in (
        ("no field", child, NONE_TASK, "Run `mc field child repo <org>/<repo>`"),
        ("field none", {**child, "repo": "none"}, NONE_TASK, "Run `mc field child repo <org>/<repo>`"),
        ("field with no checkout", {**child, "repo": "someorg/not-here"}, NONE_TASK, "Ask the owner which repo is meant")):
    check(f"always stack, {name}: repoless", AG.resolve_run_cwd(c, text, "example-org"), REPOLESS)
    note = AG.start_folder_note(c, "/tmp", "repoless", text, "example-org")
    check(f"always stack, {name}: the note", words in note, True)
    check(f"always stack, {name}: a new start only when it can help", "--until" in note, "Ask the owner" not in words)
gone = TASK + "Repo: ~/Github/gone/gone\nRepo: gitlab-rig:owner/zz-not-cloned\n"
check("always stack, rig GitLab repo in a second Repo: line: repoless", AG.resolve_run_cwd(child, gone, "example-org"), REPOLESS)
check("always stack, rig GitLab repo in a second Repo: line: no note", AG.start_folder_note(child, "/tmp", "repoless", gone, "example-org"), "")
AG.STACK_REPOS_FILE = defaults

# The receipt in the note starts the card again, in the repo it names. A Boat job may write it (it may not set a card field).
SAID = "Wrong start folder. Repo: acme/other-tool"
UNTIL = "2026-12-28T01:05:00-05:00"
check("Boat may write the receipt", mc_boat.validate_bridge_argv(
    ["receipt", "child", "blocked", SAID, "--until", UNTIL], "child")[0], True)
stopped = {**child, "foundBy": "finder", "s": "blocked", "n": f"🧾 Receipt blocked (12-28 01:00, pane wC:p1): {SAID}", "until": UNTIL}
rec = {"card": "child", "result": "blocked", "summary": SAID, "until": UNTIL, "tsMs": 1798437600000}
check("the receipt starts the card again", AG.pickup_reason(stopped, {"child": rec}, {"child": stopped}, now=1798438200000),
      "time gate passed")
ITEMS[:] = [FINDER]
for text in ("", TASK + "\n## Context (card note)\nIt misses a park answer.\n"):
    check("the start is in the repo of the receipt", AG.resolve_run_cwd(stopped, text, "infra"), (OTHER, "named"))
check("the field moves a card with Repo: none", AG.resolve_run_cwd(
    {**stopped, "repo": "acme/other-tool"}, TASK + "Repo: none (rig files only)\n", "infra"), (OTHER, "card"))

# Card autogrind-desktop-job-sandbox: no job sandbox reaches the desktop session. Card sandbox-relay-hold-release: it reaches the
# tabs of the signed-in Chrome through the browser relay, so a job that needs only these starts, on the rig.
DESKTOP_WHY = "needs the desktop, or more of the signed-in Chrome than its tabs, or pays, deletes or uses a login there (no job sandbox reaches it; Chief: mc-spawn --isolate off)"
CHROME = "rig desktop: the owner's signed-in Chrome on omarchy-rig"
DESKTOP = f"{CHROME}, drive-screen"
for need in (CHROME, "signed-in Google Chrome on the rig", "rig Chrome Instagram session, GPU ASR", "OMP Browser Relay",
             "rig desktop: the signed-in REsimpli session is in Chrome on the rig",
             "headless checks, then the owner's signed-in Chrome", "not headless but the signed-in Chrome",
             "no Boat - the owner's signed-in Chrome", "no Boat and signed-in Chrome", "the owner's signed-in Chrome, headless checks",
             "the site has no API and the job drives the signed-in Chrome",
             "Boat has no access to the owner's signed-in Chrome", "Boat does not have the signed-in Chrome", "nothing works without the signed-in Chrome",
             "not on Boat as the signed-in Chrome is on the rig", "fails without the signed-in Chrome", "headless with owner's Chrome",
             "the signed-in Google Chrome, headless", "cannot run without the signed-in Chrome", "does not work without the owner's Chrome",
             "no Boat because it needs the signed-in Chrome", "Chrome (signed in as the owner)",
             "Chrome signed into Instagram", "the browser-relay", "rig browser with his login",
             "rig desktop\u2019s signed-in Chrome", "headless Chrome and the owner's signed-in Chrome",
             "the owner's signed-in Chrome, no desktop", "browser relay, not JEV", "close the Chrome tabs in the signed-in Chrome",
             "rig files; rig desktop: the owner's signed-in Chrome", "the owner's signed-in Chrome on the rig desktop",
             "rig desktop (the owner's signed-in Chrome)", "omarchy-rig desktop: signed-in Chrome",
             "signed-in Chrome through the browser relay extension",
             "the signed-in Chrome; test profile in ~/.config/google-chrome-headless", "the owner must be signed in: owner's signed-in Chrome",
             "signed-in Chrome because the site needs a sign-in", "signed-in Chrome, pick up the paused subscription page"):
    dc = card("rn-relay", "Check the invoice page", "Read the date", rigNeed=need)
    check(f"relay need {need!r}: starts", skip(dc), None)
    check(f"relay need {need!r}: no isolate-off", mc_gates.card_needs_isolate_off(dc), False)
    check(f"relay need {need!r}: a menu still names it", bool(mc_gates.card_needs_desktop(dc)), True)
    check(f"relay need {need!r}: stays on the rig", mc_boat.explain_boat_route("auto", None, card=dc, task_text="", **KW)[0], None)
check("the same card without a need goes to Boat", mc_boat.explain_boat_route("auto", None, card=card("rn-none", "Check the invoice page", "Read the date"), task_text="", **KW)[0], "omp-public")
for need in ("GPU, desktop, rig files", "live desktop, Chrome, files in home", "desktop: drive-screen + rig Chrome (Gmail)", "hyprctl monitors check",
             "the sandbox has no desktop session", "live desktop screenshot", "the desktop screenshot tool grim",
             "desktop", "drive-screen", "non-headless Chrome on the rig", "Hyprland-only check",
             DESKTOP, "browser relay and the desktop session", "the signed-in Chrome through JEV", "the owner's Chrome, DevTools port",
             "chrome://extensions in the signed-in Chrome", "load unpacked extension in the signed-in Chrome", "restart the browser relay",
             "signed-in Chrome, file picker", "signed-in Chrome with audio", "browser relay; kill Chrome on the rig",
             "the signed-in Chrome, visible (not headless) window", "the signed-in Chrome, ~/.config/google-chrome/Default/Cookies",
             "relaunch the signed-in Chrome", "the signed-in Chrome and ydotool", "the signed-in Chrome, grim screenshot of the window",
             "desktop (grim); the signed-in Chrome", "install the browser relay extension in the signed-in Chrome",
             "rig desktop (arrange the windows of the signed-in Chrome)", "desktop: run the Omacut app",
             "the owner's signed-in Chrome; desktop: run the Omacut app", "desktop: run the Omacut app; the owner's signed-in Chrome",
             "the signed-in Chrome and the desktop's file manager", "desktop: drag a file from Files into the signed-in Chrome"):
    dc = card("rn-desk", "Check the invoice page", "Read the date", rigNeed=need)
    check(f"desktop need {need!r}: held", skip(dc), DESKTOP_WHY)
    check(f"desktop need {need!r}: isolate-off", mc_gates.card_needs_isolate_off(dc), True)
for need in ("headless Chrome on the rig", "rig files: ~/.local/share/omp-integrations/jev-browser/bridge.py",
             "takes headless rig Chrome dark screenshots", "GPU, no desktop needed", "rig files; works without the signed-in Chrome",
             "desktop and phone screenshots in headless Chrome", "desktop viewport checks, rig files", mc_boat.DESKTOP_GUESS,
             "rig browser tests", "Chrome on the rig, headless", "rig Chrome headless", "no signed-in Chrome",
             "GPU (desktop not needed)", "GPU; the signed-in Chrome is not needed", "the signed-in Chrome on the rig is not needed",
             "headless Chrome, desktop 1440 and phone 390 screenshots", "desktop & mobile screenshots", "Docker Desktop config",
             "rig files: ~/.local/share/applications/x.desktop", "desktop session, core dumps", "GPU", "the desktop-medic service log"):
    check(f"need {need!r}: not held", mc_gates.card_needs_desktop({"rigNeed": need}), None)
for field, val in (("host", f"rig ({DESKTOP})"), ("boat", f"off ({DESKTOP})")):
    check(f"desktop need in the field {field}: held", skip(card("f-desk", "Check the invoice page", **{field: val})), DESKTOP_WHY)
plain = card("h-desk", "Check the invoice page", "Read the date")
# CPU time, not wall clock: the CI host is loaded (load 39 broke main pipeline 4069). The tight limit is per text: one text costs
# about 0.5 s, a quadratic pattern 2.2 s to over 100 s. The sum of the 90 calls is 7 s on an idle host and over 10 s on a busy one.
slow, total = [], 0.0
for bad in ("a-" * 50_000, "no " * 30_000, "chrome " * 15_000, "headless " * 12_000, "not a " * 17_000, "desktop " * 12_000, "signed in " * 10_000,
            "," * 100_000, "; " * 50_000, "(" * 100_000, ",(" * 50_000, "visible " * 12_000, "no " * 30_000 + "pay", "1" * 100_000, "1," * 50_000, "order " * 16_000, "add x " * 16_000, " " * 100_000, "\n" * 100_000, "settle " * 14_000, "desktop (" * 11_000, "install " * 12_000,
            "<!-- mc:limits " * 7_000, "; desktop: " * 10_000, "desktop: signed in " * 6_000, "use a " * 17_000, "no make the " * 9_000, "upgrade x " * 10_000, "no pay " * 14_000, "no " + "x " * 50_000):
    cpu = time.process_time()
    mc_gates.card_needs_beyond_relay({"rigNeed": bad})
    mc_gates.card_needs_beyond_relay({"rigNeed": "signed-in chrome " + bad})
    mc_boat.named_rig_need(bad)
    cpu = time.process_time() - cpu
    total += cpu
    if cpu >= 2:
        slow.append(f"{bad[:20]!r}: {cpu:.1f} s")
check("each 100 KB text costs under 2 s of CPU", slow, [])
check("all 100 KB texts cost under 30 s of CPU", total < 30, True)
check("a guess of mc add keeps the job on the rig", mc_boat.named_rig_need(mc_boat.DESKTOP_GUESS), "desktop")
queued = {"id": "q1", "card": "h-desk", "handoff": "x", "label": "x", "cwd": TMP, "task": ""}
for row, want in (({}, True), ({"isolate": "autogrind"}, True), ({"isolate": "off"}, False), ({"rigNeed": "GPU"}, True)):
    gate = AG.SP.queued_risk_gate({**queued, **row}, [{**plain, "rigNeed": DESKTOP}])
    check(f"queued hand-off {row}: held", (gate or "").startswith("needs the desktop"), want)
check("queued hand-off without the need: starts", AG.SP.queued_risk_gate({**queued, "rigNeed": "GPU"}, [plain]), None)
check("queued hand-off with the need on its row: held",
      (AG.SP.queued_risk_gate({**queued, "rigNeed": DESKTOP}, [plain]) or "").startswith("needs the desktop"), True)
check("desktop need in the task header only: held", skip(plain, f"# Task: x\nFlow: short\nHost: rig ({DESKTOP})\n"), DESKTOP_WHY)
check("autogrind brief with the header after the divider: held",
      skip(plain, f"# Auto-started: x\nFlow: short\n\n---\n# Task: x\nHost: rig ({DESKTOP})\n"), DESKTOP_WHY)
check("Desktop Medic header: starts", skip(plain, "# Task: x\nFlow: short\nHost: rig (desktop session, core dumps)\n"), None)
check("free text is no declared need", skip(card("t-desk", "Tell jobs about the signed-in Chrome", "It hides the desktop"),
                                            "# Task: x\nHost: rig\n\n1. Read about the signed-in Chrome.\n"), None)
check("relay need in the header only: starts", skip(plain, f"# Task: x\nFlow: short\nHost: rig ({CHROME})\n"), None)
check("relay need in the header only: stays on the rig", mc_boat.explain_boat_route("auto", None, card=plain, task_text=f"# Task: x\nFlow: short\nHost: rig ({CHROME})\n", **KW)[0], None)
check("relay need with host rig: stays on the rig", mc_boat.explain_boat_route("auto", None, card={**plain, "host": "rig", "rigNeed": CHROME}, task_text="", **KW)[0], None)
check("relay need in the header only, explicit Boat env: stays on the rig", mc_boat.explain_boat_route("omp-public", None, card={**plain, "boat": "omp-public"}, task_text=f"# Task: x\nFlow: short\nHost: rig ({CHROME})\n", **KW)[0], None)
for mode in ("auto", "omp-public", "", "off"):
    check(f"mc-spawn --boat {mode!r} --rig-need with the relay need: off", mc_boat.guard_boat_off(mode, CHROME), ("off", None))
check("an explicit env with another need keeps its env", mc_boat.guard_boat_off("omp-public", "GPU"), ("omp-public", None))
for act, gate in (("to place an order at IBKR", "trading"), ("to delete the old account", "destructive"), ("and log in with his password", "secrets")):
    for field, val in (("rigNeed", f"{CHROME} {act}"), ("host", f"rig ({CHROME} {act})")):
        if field == "rigNeed":
            check(f"queued hand-off with it only on the row ({act}): held by its gate", gate in (AG.SP.queued_risk_gate({**queued, "rigNeed": val}, [plain]) or ""), True)
        check(f"an action only in {field} ({act}): held by its gate", gate in (skip(card("a-relay", "Check the page", "Read the date", **{field: val})) or ""), True)
check("1Password is more than the tabs", mc_gates.card_needs_beyond_relay({"rigNeed": "the signed-in Chrome and its 1Password"}), "1Password")
check("a password word in the need goes to the owner", "secrets" in (skip({**plain, "rigNeed": "the owner's signed-in Chrome so a password is not needed"}) or ""), True)
for act in ("transfer money to his savings account", "pay the invoice with his credit card", "wire $500", "buy a $20/month subscription",
            "make a payment on the portal", "order a keyboard on Amazon", "book a flight for 300 dollars", "renew the domain",
            "add $20 of credits", "complete the checkout", "top up the account", "donate on the charity page", "start the paid plan",
            "order the new keyboard on Amazon", "order toner cartridges on Amazon", "book the hotel room", "upgrade to Pro", "switch to the paid plan",
            "add credits to the OpenRouter account", "settle the open invoice", "send 2 BTC to the wallet",
            "sign up for the paid plan", "get the annual plan", "upgrade Slack to Business", "go to checkout", "place a bid on eBay",
            "charge his Amex"):
    check(f"payment in the need ({act}): the owner decides", skip({**plain, "rigNeed": f"{CHROME} to {act}"}), DESKTOP_WHY)
    pc = card("p-relay", f"{act.capitalize()} on the vendor page", "Read the page", rigNeed=CHROME)
    check(f"payment in the title ({act}): the owner decides", skip(pc), DESKTOP_WHY)
    check(f"payment in the title ({act}): no start with another approval", mc_start_policy.press_refusal({**pc, "risk": "secrets"}, [])["class"], "isolate-off")
    check(f"payment in the note ({act}): the owner decides", skip(card("p-relay", "Check the vendor page and read the date on it", f"Then {act}.", rigNeed=CHROME)), DESKTOP_WHY)
    check(f"payment in the task ({act}): the owner decides", skip(plain, f"# Task: x\nFlow: short\nHost: rig ({CHROME})\n\n1. {act.capitalize()}.\n"), DESKTOP_WHY)
    check(f"payment, need only on the queue row ({act}): held", AG.SP.queued_risk_gate({**queued, "rigNeed": CHROME}, [{**plain, "n": f"Then {act}."}]), DESKTOP_WHY)
    check(f"no payment ({act}): starts", skip(card("p-relay", "Check the vendor page and read the date on it", f"Do not {act}.", rigNeed=CHROME)), None)
    check(f"no Chrome need ({act}): not this hold", skip({k: v for k, v in pc.items() if k != "rigNeed"}) == DESKTOP_WHY, False)
for text in ("Compare the invoice with the plan page", "Cancel the trial subscription", "Read the balance and the paid plan", "Send the invoice date to the channel",
             "Check out the branch and update the plan, then test the widget", "Open the page in order to read the plan", "Read the order status and the book list", "Put the tabs in order and read them"):
    check(f"no payment ({text}): starts", skip(card("p-relay", text, "Read the page", rigNeed=CHROME)), None)
for note in ("The portal has no API, so pay the invoice in the browser", "The invoice is not paid yet, pay it with the saved card",
             "Do not change settings, but pay the invoice", "There is no autopay on the site so pay the $40 bill by hand",
             "Do not wait for the reminder and renew the domain for $12", "Never pay the old invoice; pay the new one", "The portal has no API - pay the invoice in the browser",
             "The portal has no API (pay the invoice in the browser)", "Do not forget to pay the invoice", "Do not stop until you pay the invoice",
             "Use the browser, there is no API to pay the invoice", "There is no way to pay the bill by API", "Log in without 2FA to pay the invoice",
             "Open the portal. There is no API to pay it.", "No payment page works by API so pay it here", "Never pay the old invoice to save time then pay the new one",
             "Do not pay the old invoice! Pay the new one", "| No payment | Delete the listing |", "Deploy: no\n\nDelete the three old listings.",
             "Is it paid? No\nPay the invoice", "Do not delete anything except the three expired listings", "Do not pay unless the total is under $50",
             "Do not buy anything other than the annual plan", "1) Order toner on Amazon", "- [ ] Order toner on Amazon",
             "<!-- mc:limits v1 -->\nPay the invoice of the owner.\n<!-- /mc:limits -->"):
    check(f"a denial hides no payment ({note})", skip(card("p-relay", "Check the vendor page and read the date on it", note, rigNeed=CHROME)), DESKTOP_WHY)
check("a denial in the need hides no payment", skip({**plain, "rigNeed": "the site has no API, so the job pays the invoice in the owner's signed-in Chrome"}), DESKTOP_WHY)
# A structured card (risk code or research) skips the word rules for secrets and most deletions, so the Chrome hold is its only stop.
for act in ("Log in with his password", "Type the OTP", "Copy the API key from the page into the env file", "Close the account for good",
            "Empty the trash", "Permanently erase the messages", "The job deletes the old account", "There is no API to delete the old account"):
    for risk in ({}, {"risk": "code"}, {"risk": "research"}):
        for where in ({"rigNeed": f"{CHROME}; {act}"}, {"rigNeed": CHROME, "n": act}):
            ac = {**card("a-owner", "Check the vendor page and read the date on it", "Read the page"), **risk, **where}
            check(f"owner act ({act}) {risk} {where}: held", bool(skip(ac)), True)
            check(f"owner act ({act}) {risk} {where}: no press", bool(mc_start_policy.press_refusal(ac, [])), True)
for note in ("Do not pay or buy anything", "Never delete a message", "Do not use his password", "Read the login page of the site"):
    check(f"no owner act ({note}): starts", skip(card("a-none", "Check the vendor page and read the date on it", note, rigNeed=CHROME, risk="code")), None)
check("orders on a shop page are a payment (on the vertex stack the trading gate holds them first)",
      skip(card("p-orders", "Place 2 orders on Amazon", "Read the page", stack="infra", rigNeed=CHROME)), DESKTOP_WHY)
check("the hold text in an old note is no payment", mc_gates.card_needs_beyond_relay({"rigNeed": CHROME, "n": f"held: {DESKTOP_WHY}"}), None)
for a, b in ((CHROME, "desktop: run the Omacut app"), ("desktop: run the Omacut app", CHROME), (CHROME, ["desktop"])):
    check(f"queue row {a!r} with card {b!r}: held", (AG.SP.queued_risk_gate({**queued, "rigNeed": a}, [{**plain, "rigNeed": b}]) or ""), DESKTOP_WHY)
check("queue row with the relay need, card with the guess of mc add: starts",
      AG.SP.queued_risk_gate({**queued, "rigNeed": CHROME}, [{**plain, "rigNeed": mc_boat.DESKTOP_GUESS}]), None)
check("a list in the card need is no error", AG.SP.queued_risk_gate({**queued, "rigNeed": CHROME}, [{**plain, "rigNeed": ["GPU"]}]), None)
bo = card("bo-relay", "Check the invoice page", "Read the date", rigNeed=CHROME, boatOnly=1)
bctx = {**pctx, "repo": None, "byId": {bo["id"]: bo}, "laneOf": {}, "waits": {}}
check("boat-only card with the relay need: does not start", AG.pick([bo], bctx, {"vertex": 2, bo["stack"]: 2})[0], [])
check("boat-only card with the relay need: the wait names the conflict", bctx["waits"].get(bo["id"], ("", ""))[1],
      "boat-only card needs the rig (signed-in Chrome or desktop); remove boatOnly or change its repo")
with open(os.path.join(HERE, "..", "config", "autogrind-task-template.md"), encoding="utf-8") as f:
    check("the words of the task template are no payment", mc_gates.card_needs_beyond_relay({"rigNeed": CHROME}, f.read()), None)
brief_card = card("b-relay", "Check the invoice page", "Read the date", rigNeed=CHROME)
with open(AG.write_brief(brief_card, "infra", "t.md", TASK), encoding="utf-8") as f:
    check("the words of the autogrind brief are no payment", mc_gates.card_needs_beyond_relay(brief_card, f.read()), None)
check("a guess of mc add without a host is no such need", mc_boat.explain_boat_route("auto", None, card={**plain, "rigNeed": mc_boat.DESKTOP_GUESS}, task_text="", **KW)[0], "omp-public")
check("the header names the relay, the field the desktop: held", skip({**plain, "rigNeed": "drive-screen"}, f"# Task: x\nFlow: short\nHost: rig ({CHROME})\n"), DESKTOP_WHY)
check("queued hand-off with only the relay need: starts", AG.SP.queued_risk_gate({**queued, "rigNeed": CHROME}, [{**plain, "rigNeed": CHROME}]), None)
check("an owner gate still holds a relay need", "secrets" in (skip(card("s-relay", "Check the invoice page", risk="secrets", rigNeed=CHROME)) or ""), True)
check("Mac need is named first", (skip(card("m-desk", "Check the invoice page", "Read the date", rigNeed="ssh to omarchy-mac; " + DESKTOP)) or "").startswith("needs ssh to the Mac"), True)
check("an owner gate is named first", "secrets" in (skip(card("s-desk", "Check the invoice page", risk="secrets", rigNeed=DESKTOP)) or ""), True)
mc_release_store.is_released = lambda card, profile, home=None: True
try:
    for risk in ("service-deploy", "ingest-install"):
        rc = card("r-desk", "Check the invoice page", "Read the date", risk=risk, autostart="1", rigNeed=DESKTOP)
        mc_release_store.is_released = _rel
        check(f"unreleased {risk} card: never told --isolate off", "--isolate off" in (skip({**rc, "autostart": ""}) or "--isolate off"), False)
        mc_release_store.is_released = lambda card, profile, home=None: True
        check(f"released {risk} card: no profile reaches it", mc_gates.card_needs_isolate_off(rc), True)
        check(f"released {risk} card with only the relay need: starts", skip({**rc, "rigNeed": CHROME}), None)
        check(f"{risk}: never told --isolate off", "--isolate off" in (skip(rc) or "--isolate off"), False)
finally:
    mc_release_store.is_released = _rel

import shutil  # noqa: E402
shutil.rmtree(TMP, ignore_errors=True)
if fails:
    print("FAIL test_mc_autogrind_host_rig:\n  " + "\n  ".join(fails))
    sys.exit(1)
print("ok test_mc_autogrind_host_rig")
