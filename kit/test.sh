#!/usr/bin/env bash
# kit/test.sh: self-tests for the FIRSTMATE kit. Safe to run at any time: every test uses a scratch folder
# (mktemp) with the example cards from kit/dashboard/fixtures; your real tracker data and settings are not changed.
# Steps: syntax checks (bash -n, shellcheck when installed, python compile, node --check, bun build), unit tests
# (fm, fm-autoclear, fm-tabwatch, auth-pane), smoke runs of the commands on the scratch dashboard, the report server,
# and the dashboard browser tests (skipped with a message when node, puppeteer-core or Chrome is missing).
# Usage: kit/test.sh [--no-browser]
# PUPPETEER_CORE and CHROME_BIN are taken from the environment or from your kit.env when set there.
set -uo pipefail

KIT=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
BROWSER=1
[ "${1:-}" = "--no-browser" ] && BROWSER=0
SCRATCH=$(mktemp -d /tmp/omp-kit-test.XXXXXX)
SRV_PID=""
cleanup() { [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null; rm -rf "$SCRATCH"; }
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
# Card test-tmp-leak (2026-11-01): the tests' temp files (Chrome profiles, Chrome's own temp files) go into the
# scratch folder, which is removed at exit. Before, every run left them in /tmp.
export TMPDIR="$SCRATCH"

# Browser test settings from the user's kit.env (only these two keys; nothing else is read from it).
USER_ENV="${OMP_KIT_ENV:-$HOME/.config/omp-discord/kit.env}"
for k in PUPPETEER_CORE CHROME_BIN; do
  if [ -z "${!k:-}" ] && [ -r "$USER_ENV" ]; then
    line=$(grep -E "^(export )?$k=" "$USER_ENV" | tail -n 1 || true)
    [ -n "$line" ] && eval "export ${line#export }"
  fi
done

# Scratch settings: every kit script reads this file instead of the user's kit.env.
export OMP_KIT_ENV="$SCRATCH/kit.env"
cat > "$OMP_KIT_ENV" <<EOF
REPORTS_WEB_DIR="$SCRATCH/web"
FM_DIR="$SCRATCH/web/firstmate"
FM_STATE_DIR="$SCRATCH/state"
FM_JOB_SESSIONS="$SCRATCH/sessions"
REPORTS_PORT=0
OMP_BOT_ENV="$SCRATCH/no-bot.env"
OMP_BOT_POST_URL="http://127.0.0.1:9/post"
OMP_NOTIFY="$SCRATCH/notify"
HERDR_BIN="$SCRATCH/no-herdr"
FM_TESTS_LIVE=0
EOF
printf '#!/bin/sh\necho "$*" >> "%s/notify.log"\n' "$SCRATCH" > "$SCRATCH/notify"; chmod +x "$SCRATCH/notify"
unset BASE FM_DIR REPORTS_WEB_DIR FM_ITEMS OMP_NOTIFY HERDR_BIN
export PYTHONPYCACHEPREFIX="$SCRATCH/pycache" PYTHONDONTWRITEBYTECODE=1
FM="$SCRATCH/web/firstmate"
mkdir -p "$FM/receipts"
cp -r "$KIT"/dashboard/web/* "$KIT"/dashboard/docs/* "$KIT"/dashboard/fixtures/* "$FM/"

pass=0; fail=(); skip=()
t() { # t NAME COMMAND...: run, keep the output in the scratch log, show a short line
  local name=$1; shift
  if "$@" > "$SCRATCH/out.txt" 2>&1; then pass=$((pass+1)); echo "ok   $name"
  else fail+=("$name"); echo "FAIL $name"; sed -n '1,40p' "$SCRATCH/out.txt" | sed 's/^/     | /'; fi
}
s() { skip+=("$1"); echo "skip $1: $2"; }
has() { command -v "$1" >/dev/null 2>&1; }

echo "== syntax"
SH=("$KIT/install.sh" "$KIT/test.sh" "$KIT/bin/firstmate-tests" "$KIT/bin/longjob" "$KIT/bin/md2html" "$KIT/bin/md2pdf" "$KIT/bin/report-page" "$KIT/bin/skill-eval")
for f in "${SH[@]}"; do t "bash -n $(basename "$f")" bash -n "$f"; done
if shellcheck --version >/dev/null 2>&1; then t "shellcheck" shellcheck -S warning "${SH[@]}"; else s shellcheck "not installed"; fi
PY=("$KIT/bin/fm" "$KIT/bin/fm-autoclear" "$KIT/bin/fm-boatguard" "$KIT/bin/fm-stallheal" "$KIT/bin/fm-jobwatch" "$KIT/bin/fm-tabwatch" "$KIT/bin/firstmate-sweep" "$KIT/bin/auth-pane"
    "$KIT/bin/fm-notify" "$KIT/bin/fm-prwatch" "$KIT/bin/fm_disk.py" "$KIT/bin/fm_e2big.py" "$KIT/bin/fm_panes.py" "$KIT/bin/fm_status_msg.py" "$KIT/dashboard/build-index.py" "$KIT/dashboard/build-running.py" "$KIT/dashboard/tests/fm-unit-test.py"
    "$KIT/bin/test_fm_autoclear_selftest.py" "$KIT/bin/test_fm_stallheal_selftest.py" "$KIT/bin/test_fm_tabwatch_selftest.py"
    "$KIT/dashboard/tests/build-running-boat-test.py" "$KIT/dashboard/tests/build-running-crash-test.py" "$KIT/dashboard/tests/build-running-fm-gates-test.py" "$KIT/dashboard/tests/build-running-link-items-test.py" "$KIT/dashboard/tests/test-build-index.py" "$KIT/dashboard/tests/sweep-notify-test.py" "$KIT/web/serve.py")
for f in "${PY[@]}"; do t "py_compile $(basename "$f")" python3 -m py_compile "$f"; done
if has node; then
  for f in "$KIT"/dashboard/web/*.js "$KIT"/dashboard/tests/*.cjs; do t "node --check $(basename "$f")" node --check "$f"; done
else s "node --check" "node not installed"; fi
if has bun; then
  for f in server.ts daily.ts; do t "bun build reminders-inbox/$f" bun build --target=bun "$KIT/reminders-inbox/$f" --outdir "$SCRATCH/bunout-$f"; done
  for f in "$KIT"/omp-extensions/*.ts; do [ -f "$f" ] && t "bun build omp-extensions/$(basename "$f")" bun build --target=bun "$f" --outdir "$SCRATCH/bunout-ext-$(basename "$f")"; done
  [ -f "$KIT/reports/enhance-html.ts" ] && t "bun build reports/enhance-html.ts" bun build --target=bun "$KIT/reports/enhance-html.ts" --outdir "$SCRATCH/bunout-reports"
  t "reminders daily digest (dry run)" bun "$KIT/reminders-inbox/daily.ts" --dry-run
else s "bun build" "bun not installed"; fi

echo "== unit tests"
t "fm unit tests" env FM_BIN="$KIT/bin/fm" python3 "$KIT/dashboard/tests/fm-unit-test.py"
t "build-running boat panes" python3 "$KIT/dashboard/tests/build-running-boat-test.py"
t "build-running fm_gates fallback" python3 "$KIT/dashboard/tests/build-running-fm-gates-test.py"
t "build-running link_items & heartbeats" python3 "$KIT/dashboard/tests/build-running-link-items-test.py"
t "build-running zombie crash cross-check" python3 "$KIT/dashboard/tests/build-running-crash-test.py"
t "build-index reports cleanup tests" python3 "$KIT/dashboard/tests/test-build-index.py"
[ -f "$KIT/../scripts/test_fm_autogrind_unblock_notify.py" ] && t "autogrind unblock-notify tests" python3 "$KIT/../scripts/test_fm_autogrind_unblock_notify.py"
[ -f "$KIT/../scripts/test_fm_autogrind_unblock_edge_cases.py" ] && t "autogrind unblock edge-case tests" python3 "$KIT/../scripts/test_fm_autogrind_unblock_edge_cases.py"
t "sweep-notify test" env SWEEP_BIN="$KIT/bin/firstmate-sweep" python3 "$KIT/dashboard/tests/sweep-notify-test.py"
t "fm-autoclear --test" python3 "$KIT/bin/fm-autoclear" --test
t "fm-needs-invariant --test" python3 "$KIT/bin/fm-needs-invariant" --test
t "fm-tabwatch --test" python3 "$KIT/bin/fm-tabwatch" --test
t "auth-pane --test" python3 "$KIT/bin/auth-pane" --test
t "fm-stallheal --test" python3 "$KIT/bin/fm-stallheal" --test
t "test_fm_jobwatch.py" python3 "$KIT/bin/test_fm_jobwatch.py"
t "test_fm_disk.py" python3 "$KIT/bin/test_fm_disk.py"
t "test_fm_panes_crash.py" python3 "$KIT/bin/test_fm_panes_crash.py"
t "test_fm_boatguard.py" python3 -W ignore "$KIT/bin/test_fm_boatguard.py"
t "test_fm_status_msg.py" python3 "$KIT/bin/test_fm_status_msg.py"
t "test_fm_retarget.py" python3 "$KIT/bin/test_fm_retarget.py"
t "test_fm_gate_prefix_collision.py" python3 "$KIT/../scripts/test_fm_gate_prefix_collision.py"
t "test_fm_archive.py" python3 "$KIT/../scripts/test_fm_archive.py"
t "test_fm_model_priority.py" python3 "$KIT/../scripts/test_fm_model_priority.py"
t "test_firstmate_archive_sprawl.py" python3 "$KIT/../scripts/test_firstmate_archive_sprawl.py"
t "test_fm_monolith_di.py" python3 "$KIT/../scripts/test_fm_monolith_di.py"
t "graph_py.py --check" python3 "$KIT/../scripts/graph_py.py" --check
if has node; then t "lib.serveFixture unit test" node "$KIT/dashboard/tests/lib-serve-fixture-test.cjs"
else s "lib.serveFixture unit test" "node not installed"; fi

echo "== smoke (scratch dashboard $FM)"
t "fm find" sh -c "python3 '$KIT/bin/fm' find setup | grep -q finish-setup"
t "fm get" sh -c "python3 '$KIT/bin/fm' get demo-job | grep -q '\"s\": \"running\"'"
# Cards needs-ntfy-live-step + needsyou-catch-all-questions: fm needs applies the Needs-you gate (fm_steps.py). A blocked
# card with a named owner step is listed; when the bot published that the step is done, it is left out. Uses a copy of the items.
mkdir -p "$SCRATCH/bot"; cp "$FM/items.json" "$SCRATCH/needs-items.json"
printf '{"sets":[{"setId":"s","channelId":"2","questions":[{"id":"x","question":"Q"}],"createdAt":0,"messageIds":{"0":"105"}}]}' > "$SCRATCH/bot/asks.json"
t "fm needs lists a card with an owner step and no menu" sh -c "FM_ITEMS='$SCRATCH/needs-items.json' FM_BOT_STATE_DIR='$SCRATCH/bot' python3 '$KIT/bin/fm' needs | grep -q needs-your-step"
printf '{"at":4102444800000,"ids":[],"done":["needs-your-step"],"rows":[]}' > "$SCRATCH/bot/needs-you-steps.json"
t "fm needs leaves out a card whose owner step is done" sh -c "! FM_ITEMS='$SCRATCH/needs-items.json' FM_BOT_STATE_DIR='$SCRATCH/bot' python3 '$KIT/bin/fm' needs | grep -q needs-your-step"
rm -f "$SCRATCH/bot/needs-you-steps.json"
t "fm needs" sh -c "FM_ITEMS='$SCRATCH/needs-items.json' python3 '$KIT/bin/fm' q needs-your-step https://discord.com/channels/1/2/105 >/dev/null && FM_ITEMS='$SCRATCH/needs-items.json' FM_BOT_STATE_DIR='$SCRATCH/bot' python3 '$KIT/bin/fm' needs | grep -q needs-your-step"
t "fm set" sh -c "FM_BY=kit-test python3 '$KIT/bin/fm' set plain-progress done 'smoke test' && python3 '$KIT/bin/fm' get plain-progress | grep -q '\"by\": \"kit-test\"'"
mkdir -p "$SCRATCH/fakegh"; printf '#!/bin/sh\necho "{\\"state\\":\\"MERGED\\",\\"mergedAt\\":\\"t\\",\\"mergeCommit\\":{\\"oid\\":\\"abcdef1\\"}}"\n' > "$SCRATCH/fakegh/gh"; chmod +x "$SCRATCH/fakegh/gh"
export FM_PR_OWNERS="owner,ExampleOrgAltAI/example-org-os,ExampleOrgAltAI/docs,o" FM_PR_CHECKOUT_ROOT="$SCRATCH/no-checkouts"
t "fm-prwatch --dry-run" sh -c "python3 '$KIT/bin/fm' field pick-theme l https://github.com/o/r/pull/1 >/dev/null && PATH='$SCRATCH/fakegh':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run | grep -q 'merged abcdef1'"
mkdir -p "$SCRATCH/fakegh2"; printf '#!/bin/sh\necho "{\\"state\\":\\"MERGED\\",\\"mergedAt\\":\\"2026-01-01T00:00:00Z\\",\\"mergeCommit\\":{\\"oid\\":\\"abcdef1\\"}}"\n' > "$SCRATCH/fakegh2/gh"; chmod +x "$SCRATCH/fakegh2/gh"
t "fm-prwatch keeps a card with a blocked receipt after merge" sh -c "FM_BY=kit-test python3 '$KIT/bin/fm' set plain-progress partial 'receipt test' >/dev/null && python3 '$KIT/bin/fm' field plain-progress l https://github.com/o/r/pull/2 >/dev/null && echo '{\"card\":\"plain-progress\",\"result\":\"blocked\",\"tsMs\":1893456000000}' > '$FM/receipts/plain-progress.json' && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run > '$SCRATCH/prw.out'; rm -f '$FM/receipts/plain-progress.json'; grep -q 'plain-progress: receipt blocked after merge' '$SCRATCH/prw.out'"
t "fm-prwatch closes when the blocked receipt is older than the merge" sh -c "echo '{\"card\":\"plain-progress\",\"result\":\"blocked\",\"tsMs\":1700000000000}' > '$FM/receipts/plain-progress.json' && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run > '$SCRATCH/prw.out'; rm -f '$FM/receipts/plain-progress.json'; grep -q 'plain-progress: partial -> done' '$SCRATCH/prw.out'"
t "fm-prwatch keeps a blocked card (owner step left)" sh -c "python3 '$KIT/bin/fm' field needs-your-step l https://github.com/o/r/pull/3 >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run | grep -q 'needs-your-step: blocked card (owner step left)'"
t "fm-prwatch ignores a foreign (upstream) PR" sh -c "FM_BY=kit-test python3 '$KIT/bin/fm' set plain-progress partial 'foreign test' >/dev/null && python3 '$KIT/bin/fm' field plain-progress l https://github.com/biomejs/biome/pull/11978 >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run > '$SCRATCH/prw.out'; grep -q 'plain-progress: foreign PR biomejs/biome#11978' '$SCRATCH/prw.out' && ! grep -q 'plain-progress: partial -> done' '$SCRATCH/prw.out'"
t "fm-prwatch closes an own-repo PR" sh -c "python3 '$KIT/bin/fm' field plain-progress l https://github.com/owner/r/pull/4 >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run | grep -q 'plain-progress: partial -> done'"
t "fm-prwatch closes a Example Org PR under the new org name, not an archived repo or the old name" sh -c "for r in ExampleOrgAltAI/OFM ExampleOrgAI/example-org-os; do python3 '$KIT/bin/fm' field plain-progress l https://github.com/\$r/pull/6 >/dev/null; PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run > '$SCRATCH/prw.out'; grep -q \"plain-progress: foreign PR \$r#6\" '$SCRATCH/prw.out' || exit 1; done; python3 '$KIT/bin/fm' field plain-progress l https://github.com/ExampleOrgAltAI/example-org-os/pull/6 >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run | grep -q 'plain-progress: partial -> done' && python3 '$KIT/bin/fm' field plain-progress l https://github.com/owner/r/pull/4 >/dev/null"
t "fm-prwatch keeps a reopened card after merge" sh -c "PATH='$SCRATCH/fakegh2':\$PATH FM_BY=kit-test python3 '$KIT/bin/fm' set plain-progress done 'closed on merge' >/dev/null && FM_BY=kit-test python3 '$KIT/bin/fm' set plain-progress planned 'live check failed' >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run > '$SCRATCH/prw.out'; grep -q 'plain-progress: reopened after merge, not changed' '$SCRATCH/prw.out' && ! grep -q 'plain-progress: planned -> done' '$SCRATCH/prw.out'"
t "fm-prwatch closes a reopened card once a new PR is linked" sh -c "python3 '$KIT/bin/fm' field plain-progress l https://github.com/owner/r/pull/5 >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run | grep -q 'plain-progress: planned -> done'"
t "fm-prwatch keeps a card made after the merge" sh -c "FM_BY=kit-test python3 '$KIT/bin/fm' add post-merge-deploy planned infra 'Deploy PR 6' >/dev/null && python3 '$KIT/bin/fm' field post-merge-deploy l https://github.com/owner/r/pull/6 >/dev/null && PATH='$SCRATCH/fakegh2':\$PATH python3 '$KIT/bin/fm-prwatch' --dry-run > '$SCRATCH/prw.out'; grep -q 'post-merge-deploy: card made after merge, not changed' '$SCRATCH/prw.out' && ! grep -q 'post-merge-deploy: planned -> done' '$SCRATCH/prw.out'"
t "fm receipt" sh -c "python3 '$KIT/bin/fm' receipt nightly-build done 'smoke' --verified tests --evidence test && test -s '$FM/receipts/nightly-build.json'"
# Card egm-visuals-gate: done naming an EGM document needs a picture (evidence image or one the doc embeds).
export FM_EGM_PICTURE_LOG="$SCRATCH/egm-picture.log" OMP_EGM_PICTURE_OFF_FILE="$SCRATCH/egm-picture-gate.off"
mkdir -p "$SCRATCH/egm/docs/designs/img"
printf '# Plan\ntext only\n' > "$SCRATCH/egm/docs/designs/plain.md"
printf '# Plan\n![flow](img/flow.png)\n' > "$SCRATCH/egm/docs/designs/emb.md"
printf '\211PNG\r\n\032\n0000' > "$SCRATCH/egm/docs/designs/img/flow.png"
cp "$SCRATCH/egm/docs/designs/img/flow.png" "$SCRATCH/egm/shot.png"
EGM_R="cd '$SCRATCH/egm' && python3 '$KIT/bin/fm' receipt nightly-build"
t "fm receipt done refuses an EGM doc without a picture" sh -c "rm -f '$FM/receipts/nightly-build.json'; $EGM_R done 'plan' --flow short --verified tests --evidence docs/designs/plain.md 2>'$SCRATCH/egm.err'; rc=\$?; [ \$rc = 2 ] && grep -q egm-picture-missing '$SCRATCH/egm.err' && ! test -e '$FM/receipts/nightly-build.json'"
t "fm receipt done accepts a PNG in the evidence" sh -c "$EGM_R done 'plan' --flow short --verified tests --evidence docs/designs/plain.md --evidence '$SCRATCH/egm/shot.png' >/dev/null && test -s '$FM/receipts/nightly-build.json'"
t "fm receipt done accepts a document that embeds a picture" sh -c "$EGM_R done 'plan' --flow short --verified tests --evidence docs/designs/emb.md >/dev/null"
t "fm receipt failed records pictureMissing" sh -c "$EGM_R failed 'plan' --evidence docs/designs/plain.md >/dev/null && grep -q '\"pictureMissing\": true' '$FM/receipts/nightly-build.json'"
t "fm receipt done passes with the kill switch" sh -c "touch '$SCRATCH/egm-picture-gate.off' && $EGM_R done 'plan' --flow short --verified tests --evidence docs/designs/plain.md >/dev/null; rc=\$?; rm -f '$SCRATCH/egm-picture-gate.off'; [ \$rc = 0 ]"
t "fm receipt picture checks are logged" sh -c "grep -q '\"result\": \"refuse\"' '$SCRATCH/egm-picture.log' && grep -q '\"result\": \"pass\"' '$SCRATCH/egm-picture.log'"
t "fm refuses a non-Discord q" sh -c "! python3 '$KIT/bin/fm' q pick-theme https://example.com/x 2>/dev/null"
t "build-index.py" sh -c "python3 '$KIT/dashboard/build-index.py' && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert isinstance(d[\"reports\"], list)' '$FM/reports.json'"
t "fm-autoclear --dry-run" python3 "$KIT/bin/fm-autoclear" --dry-run
t "firstmate-sweep --dry-run" python3 "$KIT/bin/firstmate-sweep" --dry-run
t "fm-notify --dry-run" sh -c "python3 '$KIT/bin/fm-notify' --dry-run --kind test --summary 'kit self-test' | grep -q '\"channel\"'"
t "install.sh --check passes when installed commands match kit/bin" sh -c "d='$SCRATCH/chk'; mkdir -p \$d && cp -p '$KIT/bin/fm' \$d/fm && OMP_KIT_ENV=/dev/null REPORTS_WEB_DIR='$SCRATCH/web' FM_DIR='$FM' OMP_EXTENSIONS_DIR='$SCRATCH/no-ext' '$KIT/install.sh' --check --prefix \$d >/dev/null"
t "install.sh --check fails on a drifted copy" sh -c "d='$SCRATCH/chk2'; mkdir -p \$d && echo '# host edit' > \$d/fm && ! OMP_KIT_ENV=/dev/null REPORTS_WEB_DIR='$SCRATCH/web' FM_DIR='$FM' OMP_EXTENSIONS_DIR='$SCRATCH/no-ext' '$KIT/install.sh' --check --prefix \$d 2>/dev/null"
t "install.sh --check passes when installed omp-extensions match" sh -c "d='$SCRATCH/chk-ext-ok'; e='$SCRATCH/ext-ok'; mkdir -p \$d \$e && cp -p '$KIT'/omp-extensions/*.ts \$e/ && OMP_KIT_ENV=/dev/null REPORTS_WEB_DIR='$SCRATCH/web' FM_DIR='$FM' OMP_EXTENSIONS_DIR=\$e '$KIT/install.sh' --check --prefix \$d >/dev/null"
t "install.sh --check fails on drifted omp-extension" sh -c "d='$SCRATCH/chk-ext-drift'; e='$SCRATCH/ext-drift'; mkdir -p \$d \$e && cp -p '$KIT'/omp-extensions/*.ts \$e/ && echo '// drift' >> \$e/e2big-env-guard.ts && ! OMP_KIT_ENV=/dev/null REPORTS_WEB_DIR='$SCRATCH/web' FM_DIR='$FM' OMP_EXTENSIONS_DIR=\$e '$KIT/install.sh' --check --prefix \$d 2>/dev/null"
t "install.sh --check fails on symlinked omp-extension" sh -c "d='$SCRATCH/chk-ext-sym'; e='$SCRATCH/ext-sym'; mkdir -p \$d \$e && cp -p '$KIT'/omp-extensions/*.ts \$e/ && ln -sfn '$KIT/omp-extensions/e2big-env-guard.ts' \$e/e2big-env-guard.ts && ! OMP_KIT_ENV=/dev/null REPORTS_WEB_DIR='$SCRATCH/web' FM_DIR='$FM' OMP_EXTENSIONS_DIR=\$e '$KIT/install.sh' --check --prefix \$d 2>/dev/null"
if has systemctl || has herdr; then
  # build-running.py only reads (herdr pane list, systemctl --user show); it writes running.json in the scratch folder.
  t "build-running.py" sh -c "timeout 120 python3 '$KIT/dashboard/build-running.py' && python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); assert \"services\" in d and d[\"hostLabel\"]' '$FM/running.json'"
  cp "$KIT/dashboard/fixtures/running.json" "$FM/running.json"  # the browser tests expect the fixture
else s "build-running.py" "no systemctl or herdr"; fi

echo "== report server"
PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
REPORTS_PORT=$PORT python3 "$KIT/web/serve.py" >/dev/null 2>&1 &
SRV_PID=$!
t "serve.py serves /firstmate/" python3 - "$PORT" <<'EOF'
import sys, time, urllib.request
for _ in range(50):
    try:
        r = urllib.request.urlopen(f"http://127.0.0.1:{sys.argv[1]}/firstmate/index.html", timeout=2)
        body = r.read().decode()
        assert "app.js" in body and r.headers.get("Cache-Control") == "no-cache"
        req = urllib.request.Request(f"http://127.0.0.1:{sys.argv[1]}/firstmate/items.json", headers={"Range": "bytes=0-9"})
        assert urllib.request.urlopen(req, timeout=2).status == 206
        sys.exit(0)
    except OSError:
        time.sleep(0.1)
sys.exit(1)
EOF
kill "$SRV_PID" 2>/dev/null; SRV_PID=""

echo "== dashboard browser tests (fixtures)"
if [ $BROWSER = 0 ]; then s "browser tests" "--no-browser"
elif ! has node; then s "browser tests" "node not installed"
elif ! export NODE_PATH="${NODE_PATH:-$(npm root -g 2>/dev/null || true)}" || ! (cd "$KIT/dashboard/tests" && node -e 'require("./lib.cjs").chrome(); require(process.env.PUPPETEER_CORE || "puppeteer-core")' >/dev/null 2>&1); then
  s "browser tests" "puppeteer-core or Chrome/Chromium not found (npm i -g puppeteer-core, or set PUPPETEER_CORE / CHROME_BIN in kit.env)"
else
  export FM_WEB_DIR="$KIT/dashboard/web" OUT="$SCRATCH/shots"
  for f in "$KIT"/dashboard/tests/*-e2e.cjs; do t "$(basename "$f")" timeout 240 node "$f"; done
fi

echo
n=${#fail[@]}
echo "$([ "$n" = 0 ] && echo PASS || echo FAIL): $pass passed, $n failed${fail[*]:+ (${fail[*]})}, ${#skip[@]} skipped${skip[*]:+ (${skip[*]})}"
[ "$n" = 0 ]
