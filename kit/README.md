# Chief kit

The Chief kit is the set of tools that runs next to the Discord bot: the tracker CLI (`mc`), the tracker
automation (auto-clear, sweep, tab watch), the Chief dashboard (a phone-friendly web page), the report server,
the iOS Reminders inbox, and their systemd user units. On the owner's machine these files lived outside the repo.
This folder holds portable copies. All personal values (paths, URLs, channel ids, host names) are settings in one
file: `~/.config/omp-discord/kit.env`.

Setup steps for the whole bot (Discord app, Tailscale, iPhone Shortcut, voice): see `docs/SETUP.md`.

## Install

```bash
kit/install.sh --dry-run      # show what it does; writes nothing outside /tmp
kit/install.sh                # install (idempotent)
kit/install.sh --enable       # also daemon-reload and enable + start the timers, path units and services
kit/test.sh                   # self-tests on a scratch copy (your data is not changed)
```

`install.sh` does these steps:

1. Creates `~/.config/omp-discord/kit.env` from `kit.env.example` when it is missing (mode 600). Edit it.
2. Links every `kit/bin/*` command (and the repo's `scripts/mc-spawn`) into `~/.local/bin` (or `--prefix DIR`).
3. Copies the dashboard app (`dashboard/web/*`) and the agent instructions (`dashboard/docs/*.md`) into `MC_DIR`.
   It creates an empty `items.json` when there is none (`--fixtures`: the example cards). It never overwrites
   tracker data (`items.json`, `running.json`, `receipts/` …).
4. Renders `kit/systemd/*` into `~/.config/systemd/user/` (`@KIT@`, `@MC_DIR@`, `@BUN@` are replaced).
5. With `--enable` only: `systemctl --user daemon-reload` and `enable --now` for each timer, path unit and
   long-running service it installed, except the units in `KIT_SKIP_UNITS`.

An existing file that differs from the kit copy (for example your own edited unit) is kept, and the installer
tells you. `--force` replaces it and saves the old file as `<name>.bak-kit-<time>`. With a scratch home
(`HOME=/tmp/x kit/install.sh`), the installer never calls `systemctl`.

Source of truth (card sma-fm-set-cas, 2026-11-03): `kit/bin` is the only copy of `mc`, `mc-autoclear`, `mc-prwatch`
and `mc-tabwatch`. On the rig, `~/.local/bin/<name>` is a symlink to `kit/bin/<name>` in the main checkout, so a
merged change is live after `git pull`. Do not edit the files in `~/.local/bin`; edit `kit/bin` and merge.

Compare-and-set: automated writers call `mc set <id> <state> [note] --from <state they read>[,...]`. mc checks the
card state under the tracker lock and exits 3 ("card moved", nothing written) when the card left that state; the
writer then skips the card until its next run. Manual `mc set` without `--from` has no check.

## Settings (`kit.env`)

Every key, its default and its meaning are in [`kit.env.example`](kit.env.example). Format: `KEY=VALUE` lines;
double quotes expand `$HOME` and earlier keys, single quotes keep the text (use them for regex values). A variable
that is already set in the environment wins over the file. Use another file with `OMP_KIT_ENV=/path/kit.env`.

Main keys: `REPORTS_WEB_DIR`, `MC_DIR` (must be `$REPORTS_WEB_DIR/chief`), `MC_DASHBOARD_URL`, `REPORTS_PORT`,
`REPORTS_BIND`, `OMP_BOT_REPO`, `OMP_BOT_POST_URL`, `MC_ALERTS_CHANNEL`, `MC_CHANNEL`, `OMP_NOTIFY`, `HERDR_BIN`,
`AUTH_PANE_NOTIFY_TRANSPORT`, `MC_HOST_LABEL`, `MC_SERVICE_GROUPS`, `MC_PEER_*` (optional second machine), `REMINDERS_*`, `MC_TESTS_LIVE`,
`PUPPETEER_CORE`, `CHROME_BIN`, `KIT_SKIP_UNITS`.

## Pieces

| Piece | What it does | Unit / timer | Source on the owner's machine |
|---|---|---|---|
| `bin/mc` | Tracker CLI: find/get/set/add cards, question links (`q`), fields, theme tags (`mc tag`, `mc find --tag`, `mc board --tag`; dashboard `?tag=`), worker receipts, heartbeats. Writes `items.json` under a file lock. | – | `~/.local/bin/mc` |
| `bin/mc-autoclear` | Deterministic tracker rules (R1–R12): closes cards from status reports and receipts, moves cards between running/partial, flags silent jobs, writes `idle.json`. No LLM calls. `--test` runs its self-test. | `mc-autoclear.timer` (every minute) | `~/.local/bin/mc-autoclear` |
| `bin/mc-boatguard` | Boat-only watchdog (card boat-only-guard-and-watchdog, owner 2026-11-28 "Boat servers ONLY"): a `running` card with field `boatOnly 1` whose job runs in a local rig pane made by mc-spawn (newest spawned.jsonl row without `mode: boat`, pane unfocused and in the job folder, no newer receipt) gets that pane closed, `job` cleared and the card set back to `planned`; one #omp-alerts line per incident. Hand-made, focused and moved panes are only alerted. No LLM. `--dry-run`, `--test`. | run FIRST by `mc-autoclear` (`mc-tick`, every minute, 25 s limit; 3 failed runs in a row alert #omp-alerts) | none (called by path) |
| `bin/mc-tabwatch` | Closes finished `mc-spawn` Herdr tabs; alerts on tab and sign-in pile-ups. `--test`. | `mc-tabwatch.timer` (2 min) | `~/.local/bin/mc-tabwatch` |
| `bin/mc-coord` + `bin/mc_coord.py` | Live coordination between running jobs (owner 2026-11-04, card agent-coordination-protocol). `mc_coord.py`: claims (`mc claim/release/claims`), status lines (`mc status`, `mc beat` notes) and the board (`mc board`) in `MC_DIR/coord.json` under its own lock. `mc-coord`: per-stack coordinator, no LLM, no tab: finds two jobs in one checkout, a card with two live panes, stale claims and jobs waiting on a held resource; posts ONE deduped line per stack in its Chief stack thread, prompts only mc-spawned unfocused OMP panes, writes a split/merge proposal in the card field `coord`. Off while pause-all or the maintenance pause is on. `--dry-run --json`. | `mc-coord.timer` (5 min) | new |
| `bin/mc-sweep` | Starts ONE OMP sweep session in a new Herdr tab for idle cards (`idle.json`), with a 45 min deadline. | `mc-sweep.timer` (2 h) | `~/.local/bin/mc-sweep` |
| `bin/mc-tests` | Runs the dashboard contract tests; `--alert` posts once per incident. | `mc-tests.timer` (30 min) + `mc-tests.path` (mc/app.js changed) | `~/.local/bin/mc-tests` |
| `bin/mc-prwatch` | Closes cards whose linked GitHub PR (`l`, `src`, `q`) merged; a PR closed unmerged → partial "needs check". A card made after the merge/close (deploy, install) is kept. Running/job cards and `MC_SKIP_AREAS` are only logged. Needs a logged-in `gh`. `--dry-run`. | `mc-prwatch.timer` (1 min) | `~/.local/bin/mc-prwatch` |
| `bin/auth-pane` | Opens ONE Herdr sign-in pane per login (no sign-in loops); one notice per pane. `--test`. | – | `~/.local/bin/auth-pane` |
| `bin/mc-notify` | Default alert sender (new): posts `--kind/--summary/--action` to `MC_ALERTS_CHANNEL` through the bot's `/post`. Set `OMP_NOTIFY` to use another sender. | – | new (replaces the owner's `omp-notify` for other users) |
| `bin/longjob` | Wrapper for the bot's `gate/longjob.ts` (status every 5 min in the long-running-jobs channel). | – | `~/.local/bin/longjob` |
| `bin/md2pdf` | Markdown → phone-friendly PDF (md2html + headless Chrome; shared dark report.css). | – | `~/.local/bin/md2pdf` |
| `bin/md2html` | Markdown → HTML page with the shared report stylesheet (`reports/report.css`). | – | `~/.local/bin/md2html` |
| `bin/report-page` | Markdown → `~/Documents/reports/web/<topic>/index.html` linking `/reports/assets/report.css`; rule: `docs/report-writing.md`. | – | `~/.local/bin/report-page` |
| `scripts/mc-audit` (repo) | Dashboard auditor (owner 2026-10-31): finds stuck cards every minute (blockers done, running without a job, needs check, answered but idle, blocker unclear) and fixes them: lists them in `audit.json` `flow` for `mc-sweep` (and starts the sweep, at most every 20 min), or posts ONE ask menu in Chief for unclear blockers. `--report`, `--dry-run`, `--test`. `install.sh` links it. | a step of the owner's `mc-tick.timer` (1 min); run it after `mc-autoclear` | `~/.local/bin/mc-audit` → repo |
| `scripts/mc-autogrind` (repo) | Autogrind (owner 2026-11-07, card mc-autogrind): when a stack has a free job slot, starts the next planned card, then backlog (`priority` field p0..p3, then age) through `mc-spawn`; max 2 per run, 20 per day, none above 90% total Claude /usage, none 23:00-07:00 ET; each job gets a worktree of the repo the card names. Skips owner actions/questions, blocked, owner-manual, parked/deferred/time-gated cards, backlog cards with an owner note, and parked/deferral/"paused" title/note text (unless `autostart`, the owner's release; condition waits such as "hold until ..." always apply); `--report`/`--explain` never start anything, pause gates, KB builds, trading orders/arming/engine deploys, secrets/sign-ins. Stale setup (a named path/unit/card/host/tool is gone or a newer owner decision changed it): not started; card waiting + ONE Chief ask with context. Kill switch: `--off`/`--on` (flag `~/.local/state/mc-spawn/autogrind.off`) or the bot's 🤖 Master queue button. `--report`, `--dry-run`, `--test`. `install.sh` links it. | a step of the owner's `mc-tick.timer` (every 5 min, after `mc-autoclear`) | `~/.local/bin/mc-autogrind` → repo |
| `scripts/mc_ci_fallback.py` (repo) | Example Org CI on the rig while the Boat wallet is empty (card gr-ci-boat-wallet-fallback): mc-autogrind starts it as the unit `mc-ci-fallback` when there is work. It sets or deletes the variable `CI_RUNS_ON` of example-org-os and starts the CI runs that wait for Boat again. Off: `~/.local/state/mc-spawn/ci-fallback.off`. Check: `mc_ci_fallback.py status`. See `docs/gr-ci-boat-wallet-fallback/plan.md` |
| `scripts/mc-spawn` (repo) | Starts a side session for a card in a new Herdr tab. Not duplicated here; `install.sh` links it. | – | `~/.local/bin/mc-spawn` → repo (already the live copy) |
| `dashboard/web/` | The Chief dashboard (index.html, app.js, manifest, icons). Reads `items.json`, `running.json`, `reports.json`, `changes.json`, `limits.json`. | served by `omp-reports-web` | `~/Documents/reports/web/chief/` |
| `dashboard/build-index.py` | Writes `reports.json` (every report under `REPORTS_WEB_DIR`) and `changes.json`. | `mc-index.timer` (1 min) + `mc-index.path` (items.json changed) | same folder |
| `dashboard/build-running.py` | Writes `running.json`: OMP jobs from Herdr, user units (grouped by `MC_SERVICE_GROUPS`), the user or system units that unfinished cards name in `job`, optional peer host over ssh. Read-only. | `mc-running.timer` (30 s) | same folder |
| `dashboard/docs/` | `task-template.md`, `sweep-task.md` (agent instructions), `deeplink-contract.md` (URL + UI contracts). Copied into `MC_DIR`. | – | same folder |
| `dashboard/tests/` | `mc-unit-test.py`, `sweep-notify-test.py`, legacy v1 browser tests (`*-e2e.cjs`), Dashboard v2 default-route smoke check (`v2-smoke.cjs`, puppeteer-core) with a shared `lib.cjs`. | via `mc-tests` | same folder |
| `dashboard/fixtures/` | Example data (10 fake cards, running/reports/changes/limits) for tests and demos. | – | new |
| `web/serve.py` | Static report server: Range requests (iOS audio/video) and `no-cache`. Loopback only; publish with `tailscale serve /reports`. | `omp-reports-web.service` | `~/.local/share/omp-reports-web/serve.py` |
| `reminders-inbox/` | iOS Reminders inbox (`server.ts`: POST /reminders, GET /delete-queue, GET /add-queue) and the 8 AM digest (`daily.ts`). | `reminders-inbox.service`, `reminders-daily.timer` | `~/Github/tools/reminders-inbox/` |
| `install.sh`, `test.sh` | Installer and self-tests (see above). | – | new |

Data written at run time (never in the repo): `MC_DIR/{items,running,reports,changes,idle,limits}.json`,
`receipts/`, `sweep-runs/`, `*.log`; `~/.local/state/{mc-spawn,mc-tabwatch,auth-pane,mc-tests}/`;
`~/.cache/{mc-autoclear,mc-dashboard}/`; `REMINDERS_DIR`.

## Not included (and why)

| Piece | Reason |
|---|---|
| `mc-dbsync.{service,timer,path}`, `mc-trailbase.service`, `mc-front-preview.service` | Dashboard v4 (Vike + TrailBase) from a separate, experimental repo; the v3 dashboard in this kit does not need it. |
| `darkfactory-*`, `omp-procedura-*`, `mw-vps-*`, `github-discord-feed`, `omp-postboot.service` | Owner-only services. |
| Trading pieces (market watch, broker monitors, peer trading host) | Owner-only. The peer-host view in `build-running.py` is generic (`MC_PEER_*`); the owner's values live only in his own kit.env. |
| `omp-lofi-radio.service`, `omp-discord-bot.service`, `omp-tts.service`, `omp-whisper.service`, `channel-cleanup.*` | Already in the repo (`systemd/`); installed by `scripts/bootstrap.sh`. |
| `omp-notify` (owner's ntfy/Discord alert sender) | Owner-specific; `bin/mc-notify` replaces it. Point `OMP_NOTIFY` at your own sender if you have one. |
| `state-semantics-by-e2e.cjs` | Depends on the owner's live cards. |
| `tailscale serve` configuration | A manual step: `tailscale serve --bg --set-path /reports http://127.0.0.1:8790` (see `docs/SETUP.md`). |
| Backups (`*.bak*`, `*.before-*`), logs, tracker data, task files, screenshots | Private run-time data. |

## Tests

```bash
kit/test.sh                 # all self-tests on a scratch copy; browser tests skip when node/puppeteer-core/Chrome are missing
kit/test.sh --no-browser    # without the browser tests
mc-tests             # installed contract tests (fixture copy of your installed app)
mc-tests --live      # browser tests against the live dashboard (MC_DASHBOARD_URL; maps /reports/chief/ to /v1/ for legacy v1 suites and runs v2-smoke on /reports/chief/ while mc-front.service is active; MC_V2_SMOKE=0 skips v2 smoke); data replaced in the browser only
mc-tests --v4 <front> <data> [--only a,b] [--out dir] [-- <before cmd>]  # only the v4 browser suites against these URLs (shared runner of mc-dashboard scripts/v4-parity.mjs); no lock, no state files
kit/bin/mc-autoclear --test; kit/bin/mc-tabwatch --test; kit/bin/auth-pane --test
```

The browser tests need Node.js, `puppeteer-core` (`npm i -g puppeteer-core`, or set `PUPPETEER_CORE` to a
`node_modules/puppeteer-core` folder) and Chrome or Chromium (`CHROME_BIN`).
