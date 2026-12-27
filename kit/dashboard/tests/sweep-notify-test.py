#!/usr/bin/env python3
"""firstmate-sweep alert + E2BIG preflight + sweep-task.md contract tests.
Runs with a temp HOME and a fake omp-notify; nothing is sent."""
import importlib.machinery, importlib.util, json, os, sys, tempfile, time

SWEEP = os.environ.get("SWEEP_BIN") or os.path.expanduser("~/.local/bin/firstmate-sweep")
DOC = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "sweep-task.md"))
failures = []


def check(name, cond, detail=""):
    print(("ok   " if cond else "FAIL ") + name + ("" if cond else f"  {detail}"))
    if not cond:
        failures.append(name)


def _write(path, content):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(content)


def _providers_doc(pct=10):
    return {
        "generatedAt": int(time.time() * 1000),
        "providers": [{
            "id": "anthropic",
            "state": "full" if pct >= 100 else "ok",
            "rows": [{"account": "a@example.com", "name": "Claude", "window": "5h",
                      "status": "exhausted" if pct >= 100 else "ok", "pct": pct}],
        }],
    }


with tempfile.TemporaryDirectory() as home:
    os.makedirs(os.path.join(home, ".local/bin"))
    fm_dir = os.path.join(home, "Documents/reports/web/firstmate")
    os.makedirs(fm_dir)
    args = os.path.join(home, "args")
    fake = os.path.join(home, ".local/bin/omp-notify")
    with open(fake, "w") as f:  # same rule as notify.mjs: error alerts need a real --action
        f.write(f'#!/bin/sh\nprintf "%s\\n" "$@" > {args}\ncase " $* " in *" --action "*) exit 0;; esac\necho INVALID_ARGUMENTS >&2; exit 2\n')
    os.chmod(fake, 0o755)
    os.environ["HOME"] = home
    # Hermetic (incident unit:firstmate-tests 2026-11-13): firstmate-tests exports kit.env (FM_DIR, OMP_NOTIFY = the
    # real omp-notify) and the kit firstmate-sweep prefers $OMP_NOTIFY / fm-notify over ~/.local/bin/omp-notify.
    # Point every setting at the temp HOME so the fake sender is used and nothing real is posted or logged.
    os.environ["OMP_NOTIFY"] = fake
    os.environ["FM_DIR"] = fm_dir
    os.environ["OMP_KIT_ENV"] = os.path.join(home, "kit.env")  # missing file: no host settings
    os.environ.pop("REPORTS_WEB_DIR", None)
    loader = importlib.machinery.SourceFileLoader("firstmate_sweep", SWEEP)
    spec = importlib.util.spec_from_loader("firstmate_sweep", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)

    # 0. An open sweep tab blocks a second sweep under the old and the new label (card chief-rename-leftover-wording)
    assert {"🧹 Chief sweep", "🧹 FIRSTMATE sweep"} <= set(mod.SWEEP_LABELS), mod.SWEEP_LABELS

    # 1. Deadline alert passes --action
    mod.notify("Chief sweep test hit its deadline")
    got = open(args).read().split("\n") if os.path.exists(args) else []
    log = open(mod.LOG).read() if os.path.exists(mod.LOG) else ""
    check("sweep deadline alert passes --action",
          "--action" in got and got[got.index("--action") + 1].strip() != "" and "notify failed" not in log,
          f"args={got} log={log}")

    # 2. sweep-task.md uses fm-spawn (never raw herdr tab create or manual fm field job overwrite)
    if os.path.isfile(DOC):
        doc_text = open(DOC, encoding="utf-8").read()
        check("sweep-task.md uses fm-spawn in step 3",
              "fm-spawn --label" in doc_text and "Flow: full|short" in doc_text and "## Acceptance check" in doc_text)
        check("sweep-task.md forbids raw herdr tab create and removes manual job overwrite",
              "herdr tab create --workspace" not in doc_text and 'Then `fm field <id> job "<tab label>"`' not in doc_text)

    # 3. firstmate-sweep E2BIG context preflight defaults to 0 (disabled; card neon-first-e2big-root-fix),
    # and switches to Opus only when FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES is explicitly enabled.
    cfg_path = os.path.join(home, ".omp", "agent", "config.yml")
    _write(cfg_path, "modelRoles:\n  default: antigravity-cli/gemini-4-neon:high\n")
    _write(os.path.join(home, ".omp", "agent", "AGENTS.md"), "x" * 76_000)
    # Host ~/.claude/CLAUDE.md must NOT be counted
    _write(os.path.join(home, ".claude", "CLAUDE.md"), "h" * 50_000)
    prov_path = os.path.join(fm_dir, "providers.json")
    _write(prov_path, json.dumps(_providers_doc(10)))
    env_t = {"FM_SPAWN_OMP_CONFIG": cfg_path, "FM_PROVIDERS_JSON": prov_path, "FM_NEON_LANE_JSON": os.path.join(home, "no-lane.json")}
    env_80k = {**env_t, "FM_SPAWN_E2BIG_CONTEXT_MAX_BYTES": "80000"}

    # Default (threshold unset = 0): even >121 KB context + prompt stays on Neon high
    env_args_def, info_def = mod._e2big_preflight_env_args(fm_dir, "a" * 50_000, env=env_t, home=home, dry=True)
    check("firstmate-sweep keeps default Neon when threshold unset even above 121 KB",
          env_args_def == [] and info_def is None, f"got={env_args_def} info={info_def}")

    # Explicit 80 KB threshold: 76 KB + 1 KB prompt = 77 KB < 80 KB -> stays on default Antigravity
    env_args_small, info_small = mod._e2big_preflight_env_args(fm_dir, "a" * 1_000, env=env_80k, home=home, dry=True)
    check("firstmate-sweep keeps default below 80 KB (ignoring ~/.claude/CLAUDE.md)",
          env_args_small == [] and info_small is None, f"got={env_args_small} info={info_small}")

    # Explicit 80 KB threshold: 76 KB + 5 KB prompt = 81 KB >= 80 KB -> switches to Opus
    env_args_big, info_big = mod._e2big_preflight_env_args(fm_dir, "a" * 5_000, env=env_80k, home=home, dry=True)
    check("firstmate-sweep switches to Opus when explicit 80 KB threshold exceeded",
          env_args_big == ["--env", "OMP_AUTOSTART_ARGS=--model anthropic/claude-opus-5-5"]
          and isinstance(info_big, dict) and info_big.get("reason") == "e2big_preflight_fallback",
          f"got={env_args_big} info={info_big}")

    # Exhausted Anthropic -> skips fallback under explicit 80 KB threshold
    _write(prov_path, json.dumps(_providers_doc(100)))
    env_args_exh, info_exh = mod._e2big_preflight_env_args(fm_dir, "a" * 5_000, env=env_80k, home=home, dry=True)
    check("firstmate-sweep skips fallback when Anthropic quota is exhausted",
          env_args_exh == [] and isinstance(info_exh, dict) and info_exh.get("reason") == "e2big_preflight_skipped",
          f"got={env_args_exh} info={info_exh}")

sys.exit(1 if failures else 0)
