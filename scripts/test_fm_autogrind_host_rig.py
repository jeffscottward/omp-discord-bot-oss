#!/usr/bin/env python3
"""Regression test (card autogrind-host-rig-taskwriter, 2026-11-29): card lessons-calendar-checklist-job ("append the
lessons ... to dev-practice.md on both hosts", card field host=rig, stack vertex) failed 4 times. fm-autogrind wrote its
task with the vertex stack repo as `Repo:` and no `Host: rig`, so fm-spawn sent it to a Boat sandbox, which cannot write
~/.omp/agent/lessons or ssh to the Mac. The rig job sandbox (fm-isolate) cannot do either, so:
- a card that must change the Mac too, or edits a lessons file named without its path, is skipped (FIRSTMATE starts
  it with fm-spawn --isolate off);
- a task written from a card that needs rig files gets `Host: rig (rig files: ...)`, which fm-spawn keeps on the rig;
  a rig-files-only card also gets `Repo: none (...)` (no stack-default Repo: line) and rig steps;
- a normal repo card (also one citing a report under ~/Documents) keeps its route to Boat, its Repo: line and steps.
"""
import importlib.machinery
import importlib.util
import os
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fm_boat  # noqa: E402
import fm_gates  # noqa: E402

loader = importlib.machinery.SourceFileLoader("fm_autogrind", os.path.join(HERE, "fm-autogrind"))
spec = importlib.util.spec_from_loader("fm_autogrind", loader)
AG = importlib.util.module_from_spec(spec)
loader.exec_module(AG)

GH = "git@github.com:owner/vertex-research-public.git"
KW = dict(repo_remote=GH, off_flag="", env_map={"owner/vertex-research-public": "omp-public"})
SRC = "https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001207959552"
fails = []


def check(name, got, want):
    if got != want:
        fails.append(f"{name}: got {got!r}, want {want!r}")


def card(cid, t, n="", **kw):
    return {"id": cid, "t": t, "n": n, "s": "planned", "stack": "vertex", "src": SRC, "cts": 1795961332051, **kw}


def skip(c, task_text=""):
    ctx = {"byId": {c["id"]: c}, "holds": set(), "cfg": dict(AG.DEFAULTS), "now": 0, "recent": {}, "freeze": None,
           "queued": set(), "budget": 6, "stack": c.get("stack"), "taskText": task_text, "explain": {}}
    return AG.skip_reason(c, ctx)


def route(text, c=None):
    return fm_boat.explain_boat_route("auto", None, card=c or {"id": "x"}, task_text=text, **KW)


TMP = tempfile.mkdtemp(prefix="fm-autogrind-host-rig-")
AG.FMDIR = TMP  # never write the live tasks dir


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
check("lessons card: Mac need", fm_gates.card_needs_mac(lessons), True)
check("lessons card: start policy sees an isolate-off need", fm_gates.card_needs_isolate_off(lessons), True)
check("lessons card: skipped", skip(lessons),
      "needs ssh to the Mac (no job sandbox reaches it; FIRSTMATE: fm-spawn --isolate off)")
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

# Its task, when one is written (Start-button or FIRSTMATE path): Host: rig with named needs, short flow, no Repo line.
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
check("lessons task: fm-spawn keeps it on the rig", (env, "rig need: rig files" in why), (None, True))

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
check("gws brief (what fm-spawn reads): local", (env, "rig need: rig files" in why), (None, True))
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
check("host=rig + rigNeed: bare Host (fm-spawn reads the card's rigNeed)",
      AG.card_rig_host(card("g", "Run the bench", host="rig", rigNeed="GPU benchmark")), "rig")
check("receipt text names no rig path", AG.card_rig_host(card(
    "gr", "3D pilot scan on the iPhone", "🧾 Receipt done (11-20): scp model.usdz ~/Documents/reports/web/x/")), None)
check("rig + Mac (a report topic) is no Mac need",
      fm_gates.card_needs_mac(card("ink", "Infographic report for Inkling-2-Mini install (rig + Mac)")), False)
check("negated ssh is no Mac need", fm_gates.card_needs_mac(card("ns", "Tidy the notes", "No ssh to the Mac needed.")), False)
check("blocked ssh is no Mac need",
      fm_gates.card_needs_mac(card("bs", "Tidy the notes", "ssh to the Mac is blocked there.")), False)

# 6. Edits of rig home paths the job sandbox cannot write are skipped; writable ones start.
check("edit of a read-only config: skipped",
      skip(card("wb", "Update ~/.config/waybar/config.jsonc to show the clock")),
      "edits ~/.config/waybar/config.jsonc, which the job sandbox cannot write (FIRSTMATE starts it)")
check("append to ~/Documents outside reports: skipped",
      (skip(card("dn", "Append the summary to ~/Documents/notes/x.md")) or "").startswith("edits ~/Documents/notes/x.md"),
      True)
check("write to ~/Documents/reports: starts", skip(card("dr", "Write the report to ~/Documents/reports/web/x/index.md")),
      None)
check("edit of ~/.config/gws (writable): starts", skip(card("gw", "Update ~/.config/gws/settings.json: set the request timeout to 30 seconds")), None)
check("read of a read-only config: starts", skip(card("rd", "Check the clock module in ~/.config/waybar/config.jsonc")),
      None)
check("repo path edit: starts", skip(card("gh", "Update ~/Github/trading/vertex-research-public/README.md with the new setup steps")), None)
check("placeholder path is no edit target", fm_gates.home_edit_ro("Save the key: secret-drop --dest ~/.config/<app>/<file>"), None)
check("bare top folder is no edit target", fm_gates.home_edit_ro("The tool writes ~/.config when it starts"), None)
# Owner, Crown, trading and secrets gates name the hold first; the sandbox rules never mask them.
check("Crown card with both hosts keeps its Crown hold",
      skip(card("cr", "Route the Crown copier LLM key on both hosts", "Crown copy book reader key")), "Crown (disabled)")
check("secrets card editing ~/.config keeps its secrets hold",
      skip(card("se", "Store the Tailscale API key in ~/.config/tailscale/api-key", tags=["secrets"])),
      "needs secrets/sign-in not on the rig")
# Descriptions, negations, tool names and past results are no edit order; code cards are never held by this rule.
for t, n in (("Fix the notifier state file", "The notifier writes ~/.local/state/omp-notify/last.json on each run."),
             ("Tidy the waybar notes", "The job cannot rewrite ~/.config/waybar/config.jsonc in the sandbox."),
             ("Check the openbb ingest", "vertex-openbb-install resolves to ~/.local/state/vertex/openbb.json here."),
             ("Clean up the boat flag notes", "The sweep wrote a manual ~/.local/state/fm-spawn/boat.off earlier.")):
    check(f"no edit order: {t}", skip(card("d-" + t[:8].replace(" ", "-"), t, n)), None)
check("repo docs/trading.md is no lessons file",
      skip(card("dt", "Add the lessons learned so far to docs/trading.md in the vertex repo")), None)
# The Start press refuses the same cards (fm_start_policy reads fm_gates).
import fm_start_policy  # noqa: E402
for c in (rig_only_lessons, card("wb2", "Update ~/.config/waybar/config.jsonc to show the clock"), lessons):
    r = fm_start_policy.press_refusal(c, [])
    check(f"Start press refuses {c['id']}", (r or {}).get("class"), "isolate-off")
check("Start press starts the gws card", fm_start_policy.press_refusal(gws, []), None)
check("Start press starts the code card", fm_start_policy.press_refusal(code, []), None)
# Review round 3: bot code cards named by a module plus a home path are no rig-files-only work.
for t in ("bwrap sandbox: allow-list writable sub-paths of ~/.cache, ~/.local/state and ~/.omp",
          "fm_host_gate: allow ~/.local/share/omp-discord-bot-live/current/scripts/restart-when-idle.sh in _op_restart",
          "fm-autogrind: skip host-only cards by fields (rigNeed ~/.local/share/harness-tick)",
          "Mount remaining host-control ~/.local/state dirs read-only in the job sandbox"):
    bc = card("bot-" + t[:6].replace(" ", "-"), t, stack="meta-dev")
    check(f"bot code card is not rig-files-only: {t[:30]}", AG.card_rig_files_only(bc), False)
    check(f"bot code card keeps normal steps: {t[:30]}", "2. Do the work in a worktree, with tests" in written(bc), True)
check("noun 'install' is no order", fm_gates.home_edit_ro("The host install writes ~/.local/bin/vertex-openbb-ingest."),
      None)
# "both hosts" in status text is no Mac need; in an order it is.
ntfy = card("ntfy-retry", "Fix the ntfy sender: retry on HTTP 429 in notify.mjs",
            "Setup already done: ntfy.json enabled=true (both hosts). Remaining: add the retry and a test.")
check("status-text both hosts: no Mac need", fm_gates.card_needs_mac(ntfy), False)
check("status-text both hosts: starts", skip(ntfy), None)
check("result text 'updated on both hosts': no Mac need",
      fm_gates.card_needs_mac(card("u2", "Tidy notes", "AGENTS.md updated on both hosts.")), False)
check("order 'Remove … (both hosts)': Mac need",
      fm_gates.card_needs_mac(card("or", "Remove paid OpenRouter Opus fallback (both hosts)")), True)
# A released ingest-install card installs through the host broker: the Start press does not refuse it for the path.
ing = card("ing", "Install the OpenBB ingest wrapper", "Install the wrapper to ~/.local/bin/vertex-openbb-ingest",
           risk="ingest-install", autostart="1")
import fm_release_store  # noqa: E402
_rel = fm_release_store.is_released
fm_release_store.is_released = lambda card, profile, home=None: True
try:
    check("released ingest card: no host-path refusal", (fm_start_policy.press_refusal(ing, []) or {}).get("reason"),
          None)
finally:
    fm_release_store.is_released = _rel
# Regex cost: a long sentence with "ssh" stays fast (anchored _NO_SSH_RE).
import time  # noqa: E402
t0 = time.time()
fm_gates.mac_need_text({"t": "x", "n": ("word " * 4000) + "ssh to the Mac is blocked"})
check("_NO_SSH_RE on 20k chars under 1 s", time.time() - t0 < 1.0, True)
# Review round 3: a released ingest card that must change the Mac is still held; a time-held lessons card is not armable.
ing_mac = card("ingm", "Install the OpenBB ingest wrapper on both hosts", risk="ingest-install", autostart="1")
fm_release_store.is_released = lambda card, profile, home=None: True
try:
    check("released ingest card with a Mac need: held", (skip(ing_mac) or "").startswith("needs ssh to the Mac"), True)
finally:
    fm_release_store.is_released = _rel
held = card("arm-l", "Append the lessons of card vertex-x to dev-practice.md", until="2099-01-01T00:00:00Z")
TG = [{"rule": "until", "reason": "waits until 2099-01-01", "eta": None}]
check("time-held plain card is armable (control)",
      fm_start_policy.armable(TG, card("arm-p", "Tidy the lab page labels for the chart legend", until="2099-01-01T00:00:00Z")),
      [])
check("time-held lessons card is not armable", fm_start_policy.armable(TG, held), None)
check("sandbox_writable", [fm_gates.sandbox_writable(r) for r in (".config/gws/x", ".omp/agent/lessons/a.md",
                                                            ".omp/agent/notes.md", ".local/bin/x", "Documents/reports/a",
                                                            "Documents/a", ".omp/natives/v1/x.node")],
      [True, False, True, False, True, False, False])
check("bare omarchy-mac mention is no Mac need",
      fm_gates.card_needs_mac(card("m", "Note that the keybind was tested on omarchy-mac")), False)
check("receipt text is no Mac need",
      fm_gates.card_needs_mac(card("r", "Tidy notes", "🧾 Receipt done (11-21): live on both hosts")), False)
check("a card about such cards is no Mac need",
      fm_gates.card_needs_mac(card("a", "task writer: add Host: rig for cards that edit rig files or ssh to the Mac")),
      False)
check("ssh omarchy-mac command is a Mac need",
      fm_gates.card_needs_mac(card("s", "Check APFS", "Run `ssh omarchy-mac diskutil list` and record it")), True)

# Card fm-gates-mac-rigneed: mac_need_text reads rigNeed and MAC_NEED_RE matches "ssh to/into/on omarchy-mac|mac-dev".
rn_mac = card("rn-mac", "Upgrade Inkling Vulkan experts", "Build and benchmark", rigNeed="ssh to omarchy-mac")
check("rigNeed 'ssh to omarchy-mac': card_needs_mac", fm_gates.card_needs_mac(rn_mac), True)
check("rigNeed 'ssh to omarchy-mac': needs_isolate_off", fm_gates.card_needs_isolate_off(rn_mac), True)
check("rigNeed 'ssh to omarchy-mac': skip_reason holds",
      (skip(rn_mac) or "").startswith("needs ssh to the Mac"), True)
check("rigNeed 'ssh to mac-dev': card_needs_mac",
      fm_gates.card_needs_mac(card("rn-md", "Check brew", "Verify", rigNeed="ssh to mac-dev")), True)
check("note 'ssh into omarchy-mac': card_needs_mac",
      fm_gates.card_needs_mac(card("n-om", "Check Mac", "Need to ssh into omarchy-mac for logs")), True)
check("note 'ssh on mac-dev': card_needs_mac",
      fm_gates.card_needs_mac(card("n-md", "Check Mac", "Run ssh on mac-dev to inspect")), True)
check("negated rigNeed 'no ssh to omarchy-mac': no Mac need",
      fm_gates.card_needs_mac(card("rn-no", "Local build", "Only rig", rigNeed="no ssh to omarchy-mac needed")), False)

check("MAC_NEED_RE matches full 'ssh to mac-dev' (not truncated to 'ssh to mac')",
      (fm_gates.MAC_NEED_RE.search("ssh to mac-dev") or type("", (), {"group": lambda *_: None})()).group(0),
      "ssh to mac-dev")
ro_rigneed = card("ro-rn", "Update ~/.config/waybar/config.jsonc", "Adjust bar spacing", rigNeed="local desktop test")
check("rigNeed with code word ('test') does not bypass card_sandbox_write_ro",
      bool(fm_gates.card_sandbox_write_ro(ro_rigneed)), True)
check("rigNeed with code word ('test') does not flip card_rig_only",
      AG.card_rig_only(ro_rigneed), True)
check("card_rig_host sees Mac need in rigNeed",
      "ssh to the Mac" in (AG.card_rig_host(rn_mac) or ""), True)

# Card autogrind-route-ci-config-to-rig: ci-config cards get Host: rig (rig-only GitLab repo: ...),
# keep normal code steps (never Repo: none rig-files-only), and meta-dev cards about ci-config do not false-positive.
ci_gr = card("safo-review-sha-ci-config-example-org-title-factory",
             "Review freshness check: wire review-freshness job into example-org-title-factory.yml in owner/ci-config and land PR (Host: rig)")
ci_ibkr = card("safo-review-sha-ci-config-ibkr-monitor",
               "Review freshness check: wire review-freshness job + scripts/test_fm_review.py into ibkr-monitor.yml in owner/ci-config (Host: rig)")
ci_meta = card("autogrind-route-ci-config-to-rig",
               "omp-discord-bot: fm-autogrind/fm-spawn route ci-config and boat-gitlab.allow-excluded cards to rig with rigNeed",
               "Not fixed on the spot (other-repo): fm-autogrind/fm-spawn live in omp-discord-bot; no access to rig-only GitLab owner/ci-config (!owner/ci-config).")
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

# Card autogrind-route-legacy-sync-to-rig: scripts/legacy-sync.mjs and ~/Documents/reports/web/firstmate sync/deploy
# cards get Host: rig (rig files: ...), keep normal code steps (never Repo: none), and meta-dev cards do not match.
ls_sync = card(
    "firstmate-dashboard-sync-force-start",
    "Run scripts/legacy-sync.mjs in ~/Github/tools/firstmate-dashboard to pull omp-discord-bot commit 5cb1a631cd "
    "(kit/dashboard/web/app.js FORCEN / Force start strip), rebuild dist/client, deploy, and verify "
    "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/ shows Force start",
)
fm_web_deploy = card(
    "firstmate-web-deploy-app",
    "Deploy kit/dashboard/web/app.js to ~/Documents/reports/web/firstmate/ and verify live",
)
fm_web_noncode = card(
    "firstmate-web-sync-plain",
    "Sync ~/Documents/reports/web/firstmate/index.html",
)
ls_meta = card(
    "autogrind-route-legacy-sync-to-rig",
    "omp-discord-bot: fm-autogrind/fm-spawn route scripts/legacy-sync.mjs and ~/Documents/reports/web/firstmate sync/deploy cards to rig with rigNeed",
    "Not fixed on the spot (other-repo): omp-discord-bot is outside this Boat sandbox (proxy returns 403)",
)
check("legacy-sync card: Host names rig files",
      AG.card_rig_host(ls_sync),
      "rig (rig files: scripts/legacy-sync.mjs (~/Documents/reports/web/firstmate))")
check("legacy-sync card: not rig-files-only", AG.card_rig_files_only(ls_sync), False)
check("legacy-sync card: not skipped by isolate/ro gates", skip(ls_sync), None)
ls_task = written(ls_sync)
check("legacy-sync task: Host header written",
      "\nHost: rig (rig files: scripts/legacy-sync.mjs (~/Documents/reports/web/firstmate))\n" in ls_task, True)
check("legacy-sync task: no Repo none", "Repo: none" in ls_task, False)
check("legacy-sync task: routes local with zero warnings",
      (route(ls_task, ls_sync)[0], "WARNING" in route(ls_task, ls_sync)[1]), (None, False))
check("legacy-sync task_preview matches written header",
      AG.task_preview(ls_sync), "\n".join(ls_task.splitlines()[:3]) + "\n")
check("firstmate web deploy card: Host names rig files",
      AG.card_rig_host(fm_web_deploy),
      "rig (rig files: ~/Documents/reports/web/firstmate sync/deploy)")
check("firstmate web deploy card: not rig-files-only", AG.card_rig_files_only(fm_web_deploy), False)
check("firstmate web deploy card: not skipped by isolate/ro gates", skip(fm_web_deploy), None)
check("non-code firstmate web sync card: single rig files entry (no duplicate)",
      (AG.card_rig_host(fm_web_noncode) or "").count("rig files:"), 1)
check("meta-dev card about legacy-sync: no Host", AG.card_rig_host(ls_meta), None)

import shutil  # noqa: E402
shutil.rmtree(TMP, ignore_errors=True)
if fails:
    print("FAIL test_fm_autogrind_host_rig:\n  " + "\n  ".join(fails))
    sys.exit(1)
print("ok test_fm_autogrind_host_rig")
