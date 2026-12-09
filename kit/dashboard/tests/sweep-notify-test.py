#!/usr/bin/env python3
"""firstmate-sweep alert test (audit 2026-10-25, card pstack-integration): notify.mjs rejects `--kind error` without
`--action`, so the sweep deadline alert must pass one. Runs with a temp HOME and a fake omp-notify; nothing is sent."""
import importlib.machinery, importlib.util, os, subprocess, sys, tempfile

SWEEP = os.environ.get("SWEEP_BIN") or os.path.expanduser("~/.local/bin/firstmate-sweep")
with tempfile.TemporaryDirectory() as home:
    os.makedirs(os.path.join(home, ".local/bin")); os.makedirs(os.path.join(home, "Documents/reports/web/firstmate"))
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
    os.environ["FM_DIR"] = os.path.join(home, "Documents/reports/web/firstmate")
    os.environ["OMP_KIT_ENV"] = os.path.join(home, "kit.env")  # missing file: no host settings
    os.environ.pop("REPORTS_WEB_DIR", None)
    loader = importlib.machinery.SourceFileLoader("firstmate_sweep", SWEEP)
    spec = importlib.util.spec_from_loader("firstmate_sweep", loader)
    mod = importlib.util.module_from_spec(spec); loader.exec_module(mod)
    mod.notify("FIRSTMATE sweep test hit its deadline")
    got = open(args).read().split("\n") if os.path.exists(args) else []
    log = open(mod.LOG).read() if os.path.exists(mod.LOG) else ""
    ok = "--action" in got and got[got.index("--action") + 1].strip() != "" and "notify failed" not in log  # old: "omp-notify failed"
    print(("ok   " if ok else "FAIL ") + "sweep deadline alert passes --action" + ("" if ok else f"  args={got} log={log}"))
    sys.exit(0 if ok else 1)
