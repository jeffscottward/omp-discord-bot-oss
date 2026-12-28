"""Off switches and the rule-to-check registry (card safo-rule-check-registry, owner 2026-11-29).

`mc doctor` prints:
1. every kill/off switch the harness reads, with its live state (ON = normal, OFF = switched off);
2. every hard rule from AGENTS.md / flow.md with the check that enforces it, or "text only" when no
   code enforces it (AGENTS.md: checkable rules belong in a hook, not only in text).

Keep this file the one list. A new kill switch or a new enforcing check gets a row here.
`mc doctor --json` gives the same data for the dashboard. Exit code 0 always (it only reports).
"""
import json
import os
import re
import sys

HOME = os.path.expanduser("~")
STATE = os.path.join(HOME, ".local/state")
_TICKS = os.path.join(HOME, ".local/share/harness-tick/current/harness/ticks")
TICK_STEPS = next((p for n in ("fm-tick.steps", "mc-tick.steps") if os.path.exists(p := os.path.join(_TICKS, n))), os.path.join(_TICKS, "mc-tick.steps"))

# kind: file = OFF while the path exists; env = OFF when the variable has the off value;
# tick = OFF while the mc-tick step line is commented out (or missing).
SWITCHES = [
    {"name": "autogrind", "kind": "file", "path": os.path.join(STATE, "mc-spawn/autogrind.off"),
     "env_override": "MC_AUTOGRIND_OFF", "toggle": "mc-autogrind --off|--on (or the 🤖 Autogrind button)",
     "effect": "no card auto-starts"},
    {"name": "boat", "kind": "file", "path": os.path.join(STATE, "mc-spawn/boat.off"),
     "toggle": "touch/rm the file", "effect": "mc-spawn --boat auto routes every job to the rig"},
    {"name": "mac-overflow", "kind": "file", "path": os.path.join(STATE, "mc-spawn/mac-overflow.off"),
     "toggle": "touch/rm the file",
     "effect": "rig overflow jobs stay queued on rig instead of routing to omarchy-mac over SSH"},
    {"name": "mac-overflow (env)", "kind": "env", "var": "MC_MAC_OVERFLOW", "off_value": "0",
     "toggle": "unset MC_MAC_OVERFLOW",
     "effect": "rig overflow jobs stay queued on rig instead of routing to omarchy-mac over SSH"},
    {"name": "boat-bridge", "kind": "file", "path": os.path.join(STATE, "mc-spawn/boat-bridge.off"),
     "toggle": "touch/rm the file", "effect": "Boat bridge off"},
    {"name": "mc-unblock", "kind": "file", "path": os.path.join(STATE, "mc-unblock/off"),
     "toggle": "touch/rm the file", "effect": "no heal cards, unit starts or judge"},
    {"name": "mc-unblock (env)", "kind": "env", "var": "MC_UNBLOCK_OFF", "off_value": "1",
     "toggle": "unset MC_UNBLOCK_OFF in mc-tick.service env", "effect": "mc-autogrind skips mc-unblock", "service": "mc-tick.service"},
    {"name": "found-by guard", "kind": "env", "var": "MC_FOUND_BY_GUARD", "off_value": "0",
     "toggle": "unset MC_FOUND_BY_GUARD", "effect": "mc add from a job pane needs no --why-not-fixed"},
    {"name": "park guard", "kind": "env", "var": "MC_PARK_GUARD", "off_value": "0",
     "toggle": "unset MC_PARK_GUARD", "effect": "mc set <id> backlog needs no owner message"},
    {"name": "outcome log", "kind": "env", "var": "MC_OUTCOME_LOG", "off_value": "0",
     "toggle": "unset MC_OUTCOME_LOG", "effect": "mc receipt writes no line to ~/.local/state/mc/outcomes.jsonl"},
    {"name": "outcome compare", "kind": "env", "var": "MC_OUTCOME_COMPARE", "off_value": "0",
     "toggle": "unset MC_OUTCOME_COMPARE", "effect": "mc outcomes --compare Winner's-Curse evaluation gate is disabled"},
    {"name": "fresh attempt", "kind": "env", "var": "MC_FRESH_ATTEMPT", "off_value": "0",
     "toggle": "unset MC_FRESH_ATTEMPT", "effect": "mc-spawn --fresh-attempt clean-branch counterfactual retry is disabled"},
    {"name": "cross-model review", "kind": "env", "var": "MC_CROSS_MODEL_REVIEW", "off_value": "0",
     "toggle": "unset MC_CROSS_MODEL_REVIEW", "effect": "rig Step 6 cross-model review prompt wiring and receipt warnings are disabled"},
    {"name": "cross-model review (file)", "kind": "file", "path": os.path.join(STATE, "mc-spawn/cross-model-review.off"),
     "state_dir_env": "MC_SPAWN_STATE", "rel_path": "cross-model-review.off",
     "toggle": "touch/rm the file", "effect": "rig Step 6 cross-model review prompt wiring and receipt warnings are disabled"},
    {"name": "jobguard (4 h guard)", "kind": "tick", "step": "jobguard",
     "toggle": "uncomment the step in mc-tick.steps", "effect": "no 4 h stuck-job prompt"},
    {"name": "autogrind tick", "kind": "tick", "step": "autogrind",
     "toggle": "mc-tick.steps", "effect": "autogrind never runs"},
    {"name": "orphanheal tick", "kind": "tick", "step": "orphanheal",
     "toggle": "mc-tick.steps", "effect": "no finish-PR cards for orphan PRs"},
    {"name": "prwatch tick", "kind": "tick", "step": "prwatch",
     "toggle": "mc-tick.steps", "effect": "cards do not close on PR merge"},
]

# check: "<repo-relative path or host path>: <what it does>"; None = text only.
RULES = [
    ("One live job per card", "scripts/mc-spawn: exit 7 when the card has a live job"),
    ("Claim shared PR/branch/file/service first", "kit/bin/mc + kit/bin/mc_coord.py: mc claim exit 4 when held"),
    ("Task file needs Flow: line and Acceptance check", "scripts/mc-spawn: refuses the task file"),
    ("done receipt needs --verified and evidence", "kit/bin/mc: receipt refuses done without them"),
    ("done receipt refuses open owner-decision sections", "kit/bin/mc: receipt (--decisions-none)"),
    ("Job card follow-up needs --why-not-fixed", "kit/bin/mc: found-by guard (MC_FOUND_BY_GUARD)"),
    ("Only the owner parks a card", "kit/bin/mc: set backlog refuses without his message (MC_PARK_GUARD)"),
    ("Never leave an open PR unowned", "kit/bin/mc-orphanheal + kit/bin/mc_prguard.py"),
    ("Blocked time gate needs --until/--window", "kit/bin/mc: receipt refuses prose time gates"),
    ("Card q/src must be Discord message URLs", "kit/bin/mc: need_discord (q/src must be a Discord message link)"),
    ("Boat first; rig only for a named rig need", "scripts/mc_boat.py + kit/bin/mc-boatguard"),
    ("Autogrind skips owner gates, trading, secrets", "scripts/mc-autogrind: skip_reason + config/gate-kinds.json"),
    ("No /post '🤖 decided' text lines", "src/http.ts: /post refuses typed decided lines"),
    ("Exec engine restart only off-hours, no order in flight", "vertex-research-public: vertex:exec:safe-restart"),
    ("Bot restart only on a green-CI commit", "scripts/restart-gate.sh + scripts/restart-when-idle.sh"),
    ("Job running 4 h sends a blocked receipt", "~/.local/bin/mc-jobguard (tick step; see switches)"),
    ("Deploy only when CI is green", None),
    ("About three review/fix rounds per change (guideline, no cap)", None),
    ("Fresh-context review before PR", None),
    ("Step 6 cross-model review wired on rig full-flow jobs",
     "scripts/mc-spawn + scripts/mc_outcomes.py: auto-wires Step 6 assignment and warns on missing reviewerModel when both labs have quota"),
    ("PR description starts with a before/after graphic", None),
    ("Never push/merge to a Cloudflare branch unless checks green", None),
    ("Options only, defined risk; 2% max-loss gate", None),
    ("Never print secrets/tokens in output or Discord", None),
    ("Process match over SSH: exact PIDs or pgrep -x only", "scripts/check-guardrails.ts: rule no-pgrep-f (CI test)"),
    ("Logged-in check before asking owner to log in", None),
]

# Rules whose enforcer is an on/off switch above: not enforced while that switch is OFF/MISSING.
RULE_SWITCH = {
    "Job running 4 h sends a blocked receipt": ("jobguard (4 h guard)",),
    "Step 6 cross-model review wired on rig full-flow jobs": ("cross-model review", "cross-model review (file)"),
}


def service_env(unit):
    """Environment of a systemd --user unit (the process that reads the switch), {} on error."""
    import shlex, subprocess
    try:
        out = subprocess.run(["systemctl", "--user", "show", unit, "-p", "Environment", "--value"],
                             capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return {}
    return dict(x.split("=", 1) for x in shlex.split(out) if "=" in x)


def tick_steps(path=TICK_STEPS):
    """{step: True (active) | False (commented out)}; {} when the file is missing."""
    out = {}
    try:
        with open(path) as f:
            for line in f:
                m = re.match(r"^(#?)\s*([a-z][\w-]*)\s+\d+\s+\d+\s+\d+\s+\S", line)
                if m:
                    out.setdefault(m.group(2), m.group(1) == "")
                    if m.group(1) == "":
                        out[m.group(2)] = True
    except OSError:
        pass
    return out


def switch_state(sw, env=None, steps=None):
    env = os.environ if env is None else env
    k = sw["kind"]
    if k == "file":
        p = env.get(sw.get("env_override", ""), "")
        if not p and sw.get("state_dir_env") and env.get(sw["state_dir_env"]):
            p = os.path.join(os.path.expanduser(env[sw["state_dir_env"]]), sw["rel_path"])
        p = p or sw["path"]
        return ("OFF", p) if os.path.exists(p) else ("ON", p)
    if k == "env":
        v = env.get(sw["var"])
        if sw.get("service") and env is os.environ:
            v = service_env(sw["service"]).get(sw["var"])
        return ("OFF", f"{sw['var']}={v}") if v == sw["off_value"] else ("ON", f"{sw['var']} unset/other")
    if k == "tick":
        steps = tick_steps() if steps is None else steps
        if sw["step"] not in steps:
            return ("MISSING", "no step line in mc-tick.steps")
        return ("ON", "active step") if steps[sw["step"]] else ("OFF", "step commented out")
    return ("?", "")


def report(env=None, steps=None):
    sws = []
    for sw in SWITCHES:
        st, where = switch_state(sw, env, steps)
        sws.append({"name": sw["name"], "state": st, "where": where, "toggle": sw["toggle"], "effect": sw["effect"]})
    off = {s["name"] for s in sws if s["state"] != "ON"}
    rules = []
    for r, c in RULES:
        dead = [n for n in RULE_SWITCH.get(r, ()) if n in off]
        rules.append({"rule": r, "check": (f"{c} (switched off: {', '.join(dead)})" if dead else c),
                      "enforced": c is not None and not dead})
    return {"switches": sws, "rules": rules}


def render(rep):
    icon = {"ON": "✅", "OFF": "⛔", "MISSING": "⚠️"}
    lines = ["Off switches (⛔ = switched off):"]
    for s in rep["switches"]:
        extra = f"  -> {s['effect']}; toggle: {s['toggle']}" if s["state"] != "ON" else ""
        lines.append(f"  {icon.get(s['state'], '?')} {s['state']:<7} {s['name']:<22} {s['where']}{extra}")
    off = [s["name"] for s in rep["switches"] if s["state"] != "ON"]
    lines.append(f"  {len(off)} off/missing: {', '.join(off) or 'none'}")
    enf = sum(r["enforced"] for r in rep["rules"])
    lines.append(f"Hard rules -> enforcing check ({enf}/{len(rep['rules'])} enforced; rest text only):")
    for r in rep["rules"]:
        lines.append(f"  {'🔒' if r['enforced'] else '📝'} {r['rule']}: {r['check'] or 'text only, not enforced'}")
    return "\n".join(lines)


def main(argv):
    rep = report()
    print(json.dumps(rep, indent=1) if "--json" in argv else render(rep))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
