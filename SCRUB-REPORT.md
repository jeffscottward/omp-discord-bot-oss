# Scrub report

Source: the owner's private bot repository, commit 42a8edf (2026-10-26), exported with `git archive` (no history).
The private repository was not changed. History was replaced by ONE orphan commit on the owner's
requests (2026-10-26, and again 2026-11-07 to drop strings the 11-07 review found in old commits).

## Removed
- A newsletter login automation for one account, its timer, buttons and tests.
- An account snapshot tool in `gate/` and two owner-account slash commands.
- A symbol-link feature for finance alerts, its test and its config field.
- Account data-center ping targets in `/net`.
- One-off migration scripts and report generators with fixed home paths or owner data.
- Python build artifacts (`__pycache__/`, now in `.gitignore`).

## Replaced
| Original | Replacement |
|---|---|
| 49 real Discord guild/channel/user/message IDs | synthetic IDs `1000000000000000NN` or config placeholders |
| tailnet name and host (`*.ts.net`) | `my-host.example-tailnet.ts.net` |
| tailnet and LAN IPs | `100.64.0.10`, `192.0.2.10` (documentation ranges) |
| home path, user name, email | `$HOME`, `owner`, `owner@example.com` |
| account services, remote server | generic `status-monitor` proxy, `remote` host |
| finance-domain stack, units and keywords | neutral finance stack (budgets, invoices, taxes); units `example-bot`, `ex-*`, `rebalance` |
| game names, streaming server | `demo-app`, `demo-tool`, `stream server` / `streamsrv` |
| machine names | `main` / "the main host"; optional peer = `second` / "second machine" |
| client project and newsletter names | `Client Co` / `clientco`, `newsletter` |
| GPU model in a test fixture | `NVIDIA Example GPU` |

Kept on purpose:
- The word "broker" for the approval broker and host-exec broker (a process that runs approved commands).
- Generic guards: keyword routing, account-number redaction, read-only status proxy.
- Omarchy as the tested platform (the reminder command depends on it).

## Scan results (2026-10-26)
- Real-ID scan: all 49 real IDs from the private repository, over files and full git history: **0 hits**.
- String scan over files and full history (tailnet, user name, email, newsletter, account services, remote server,
  finance-domain terms, client, game, streaming and machine names): **0 hits**. The pattern list is in the task record.
- `gitleaks dir` and `gitleaks git` (default rules, `.gitleaks.toml`): **no leaks found**. Allowlisted test files
  with fake tokens: `test/quickreply.test.ts`, `test/secretdrop.test.ts`.
- `bunx tsc --noEmit`: pass. `bun test`: 747 pass, 0 fail.
- Commit author and committer: `omp-discord-bot <noreply@users.noreply.github.com>`.

## README validation
The README was rewritten and checked against `src/`, `docs/FEATURES.md` and `docs/UX-DECISIONS.md`.

Added (each checked against the named code): FIRSTMATE router and stacks with `scripts/stack-add.ts`
(`src/router.ts`); transient reply threads in alert channels (`src/main.ts`); master queue sections and count
lines with no "+N more" (`src/masterqueue.ts`); the Needs-you admission rule (`src/needsyou.ts`); ask menus with
✏️ Other and the refusal of numbered-list questions (`src/ask.ts`, `src/http.ts`); two-tier `/models` with
per-provider sessions (`src/models.ts`, `src/omp.ts`); approvals with no expiry (`src/approvals.ts`); secret drop,
handoff, 🩺 Check and 🔁 Retry (`src/secretdrop.ts`, `src/handoff.ts`, `src/diagnose.ts`, `src/failcause.ts`);
mirror channel names and emoji sort (`src/mirror.ts`); voice, reminders and the restart-when-idle gate.

Removed or corrected: the owner channel table; the "30-minute expiry" for approvals; stale code comments in
`src/models.ts`, `src/approvals.ts` and `src/masterqueue.ts`. Detailed internals moved to `docs/REFERENCE.md`.

## Sync 2026-10-31 (UX update)
Source: the private repository's changes from 2026-10-26 to 2026-10-31, copied into this scrubbed tree with a
three-way merge (base = the private commit of the first export, sides = this tree and the private main branch).
No private history or commits were pushed. This repository gets one new commit.

Rules: the same replacement table as above. Also replaced or removed in the new code and tests:
- Real Discord message and channel IDs in comments and test fixtures: synthetic IDs `1000000000000002NN`, or removed.
- Symbol, position and order-engine examples in tests: neutral finance examples (invoices, bills, budgets).
- Live-order hard-limit text in the sweep and task templates: a generic finance hard limit.
- The fm-spawn stack keyword table: copied from `DEFAULT_STACKS` in `src/router.ts` (a test checks they match).
- Missed by the first scrub and fixed now: broker domain names in `src/egress.ts` and in two tests are now
  `broker.example.com` / `broker.example.net`; the blocking behavior is unchanged.
- `OMP_TRADING_CHANNEL_IDS` is now `OMP_FINANCE_CHANNEL_IDS`.
- Test fixes for scrub renames that the first export left failing (channel emoji titles, overflow names, the
  test alert channel name).

CI: `.github/workflows/ci.yml` runs typecheck, `bun test test/`, `bun test src/` and `lint:mentions`. The
restart gate (`scripts/ci-green.sh`) reads a GitLab pipeline when one is configured and skips the check otherwise;
`OMP_RESTART_CI` and `OMP_SAFE_RESTART_CI` select another check command.

Not copied: the private hourly/daily cleanup units that run through the owner's separate harness (`tick-runner`,
`unit-audit`). The standalone `omp-archive-purge` and `omp-stopped-cleanup` timers stay.

## Sync 2026-11-03 (UX update)
Source: the private repository's changes after the 2026-10-31 sync (77 commits, 73 files), copied with the same
three-way merge (base = the private commit of the 2026-10-31 sync, sides = this tree and the private main branch).
Seven files had merge conflicts; each was resolved to the new private code and then scrubbed. No private history
was pushed. This repository gets one new commit.

Replaced or removed in the new code and tests (same table as above):
- Real Discord channel and message IDs in tests and comments: synthetic IDs `1000000000000003NN`, or removed.
- A project name in stacks, caps, tests and a CI fixture: `webapp`; the fixture's GitHub owner is `example-org`.
- The machine name in code and text: `main` / "the main host"; a remote server prefix: `remote:`.
- Symbol, paired-order and copy-service examples in the re-ask tests: neutral order and invoice examples.
- Finance-domain service names in `scripts/fm-freeze`: "finance services such as a budget monitor".
- A fixed home path in `systemd/fm-freeze-check.service`: `%h`.
- The symbol-link import (symbol-link module) that the first scrub removed stays removed.
- Private client project code: none found (name grep over files and history).

Scan results (2026-11-03): real-ID scan (43 IDs from the private repository) over files and full history: **0 hits**.
String scan over files and full history: **0 hits**. The history was rewritten once (owner-approved force-push,
2026-11-03) so every commit uses the noreply author and committer. One existing redaction test fixture with fake order text is
kept on purpose. `gitleaks dir` and `gitleaks git`: **no leaks found**. `bunx tsc --noEmit`, `bun test test/`,
`bun test src/` and `lint:mentions`: pass.

## Sync 2026-11-03 (second UX update)
Source: the private repository's changes after the morning sync (43 commits, 55 files), copied with the same
three-way merge (base = the private commit of the morning sync, sides = this tree and the private main branch).
Nine files had merge conflicts; each was resolved to the new private code and then scrubbed. No private history
was pushed. This repository gets one new commit.

Replaced or removed in the new code and tests (same table as above):
- Broker-specific "priority yield" names: `isFinanceInstruction`, `isFinanceCard`, `financeYield`; the match words
  are generic banking words.
- Finance-domain, project and copy-service names in the `fm` kit and tests: `finance`, `webapp`, `budget`.
- A remote server name: `remote` (`remote:x.service` unit prefix). The machine name: `main` / "the main host".
- The tailnet dashboard URL in a test: `my-host.example-tailnet.ts.net`.
- Real Discord message IDs in comments and tests: removed or synthetic IDs `1000000000000004NN`.
- `fm-prwatch` owner-repo check: `FM_OWNER_REPO_PREFIX` (default `owner/`) instead of a fixed account name.
- The symbol-link import stays removed.

New: README sections Architecture and Prerequisites, and a dashboard screenshot rendered from fake sample data.

Review fixes (fresh-context review, 2026-11-03): a symbol and position in an fm-spawn test fixture and a video-to-trade
hint in an fm-tabwatch fixture replaced; the finance yield trigger now needs "in/at/my/our bank" (plain "bank" no
longer pauses work); `remote:` unit prefix length fix; remaining private gateway/broker project names replaced with
`example-gateway` / `example-broker`.

Scan results (2026-11-03, second update): gitleaks dir/git and trufflehog filesystem/git: **0 findings**. Pattern
grep over files and full history (finance, host, tailnet, home path, email, real Discord IDs): **0 hits**.
`bunx tsc --noEmit`, `bun test test/` (1062 pass), `bun test src/` (84 pass), `kit/test.sh` (51 pass): pass.

## Update 2026-11-07
Source: the private repository's changes since the 2026-11-03 sync (145 commits), ported as one diff onto this
repository's `main` (no private history). Left out: a private daily-cleanup step list. Replaced in the new code with
the same rules as above: finance-domain stack and service names (`finance`, `webapp`, `remote`), the finance
yield (kept under its public name `financeYield`), machine names (`main` / `second`), owner account names in
`FM_PR_OWNERS` (`owner,example-org`), real Discord message IDs in comments and tests (synthetic
`1000000000000000NN`), tailnet host names (`my-host.example-tailnet.ts.net`).

Scan results (2026-11-07): gitleaks dir/git and trufflehog filesystem/git: **0 findings**. Pattern grep over files
and full history: **0 hits**. `bunx tsc --noEmit`, `bun test test/` (1234 pass), `bun test src/` (87 pass),
`kit/test.sh` (59 pass): pass.

Review fixes (fresh-context review, 2026-11-07): a real streaming-server unit and a private gateway name in
`src/rigcmds.ts` (back to `streamsrv` / "example gateway"; the stream command's unit key works again, new test
`test/rigcmds-services.test.ts`), the status-monitor key, a private card name, a game name, a personal task title
and a real session ID in test fixtures, and the JEV redaction fixture. `fm-audit`'s JEV step is now off by default.
These strings remain in the history of commit 3e785a3 (removing them needs a history rewrite, owner's decision).

## Automated Sync & Hardening (2026-12-10)
Ongoing public syncs are now automated via a deterministic, fail-closed pipeline from private `origin/main` (`git archive`, no private git history):
- Order-preserving Discord snowflake anonymizer (maps all real `15*` snowflakes to synthetic Dec-2025 IDs `1450000000000000000 + rank * 1000000`, keeping numeric order and valid timestamps intact).
- Complete case- and separator-aware scrubbing of private org names, VPS names, tailnet hostnames (current and legacy), personal emails, home paths, Tailscale IPs, and private newsletter names while preserving public companion repo URLs.
- Removed private newsletter automation (`src/ops/crownswitch.ts`, `src/ops/crownlogin.ts`) replaced with clean no-op stubs so automated syncs compile without manual conflict resolution; hardcoded OAuth client secret literals stripped to env lookups.
- Added sanitized `docs/taste.example.md` and `docs/voice.example.md` templates and updated `docs/AGENTS.example.md`, `docs/harness-overview.md`, `README.md`, and `.github/workflows/ci.yml` (`fetch-depth: 0`, `graph:check`, Python self-tests).
- Every commit and push passes three independent fail-closed gates: private blocklist scan, universal PII/secret/live-env scanner, and `gitleaks dir`/`gitleaks git` (enforced both before commit and by `.git/hooks/pre-push`).
