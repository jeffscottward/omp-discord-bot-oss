# OMP Agent Harness Overview

This document explains how the full coding-agent harness works from a single Discord server and phone.

## Companion Repositories

| Repository | Role |
|---|---|
| [omp-discord-bot-oss](https://github.com/jeffscottward/omp-discord-bot-oss) | Discord bridge, FIRSTMATE router, Master Queue, ask menus, voice channel interface, Herdr pane mirror, approval gate, and `fm` tracker kit |
| [omp-firstmate-dashboard](https://github.com/jeffscottward/omp-firstmate-dashboard) | Read-only web dashboard for the `fm` work tracker (cards, running jobs, reports, and blocker map) |
| [herdr-mobile-relay](https://github.com/jeffscottward/herdr-mobile-relay) | Mobile web app for approving and monitoring Herdr agent panes from a phone with push notifications and multi-host relays |

## End-to-End Architecture

```
Phone / Desktop (Discord + Dashboard + Herdr Mobile Relay)
        │
        ▼
  omp-discord-bot (systemd user service on main Linux host)
   ├── FIRSTMATE Router ──► Domain Stack Threads (parallel by domain)
   ├── Master Queue     ──► Live board of Running, Queued, Needs You, Blockers
   ├── Ask Menus        ──► Interactive Discord buttons (no free-text ambiguity)
   ├── Herdr Mirror     ──► One Discord channel per active agent pane
   ├── Voice Interface  ──► Local Whisper STT + Kokoro TTS with barge-in
   └── Loopback API     ──► 127.0.0.1:47821 (/post, /health, secret-drop/pickup)
        │
        ├──► Local Host (rig): Herdr panes, git worktrees, local GPU/desktop/systemd jobs
        └──► Remote Sandboxes (Boat / remote hosts): isolated parallel workers
        │
        ▼
  FIRSTMATE Tracker (`fm` CLI + `$FM_DIR/items.json` + receipts)
   ├── `fm-autogrind`  (timer: starts highest-priority unblocked cards in worktrees)
   ├── `fm-autoclear`  (timer: applies worker receipts and deterministic state rules)
   ├── `fm-prwatch`    (timer: syncs GitHub/GitLab PR state and CI checks to cards)
   ├── `fm-coord`      (timer: prevents overlapping branch/PR/file claims across jobs)
   └── `fm-tabwatch`   (timer: detects dead panes and flags orphaned work)
```

## Core Workflow

### 1. Single Front Door: FIRSTMATE
The owner sends every request to one Discord channel (`#firstmate`).
- Quick questions are answered directly.
- Engineering tasks are routed to a domain stack (for example, `infra`, `web`, `ai`, `ops`) via deterministic rules (explicit `stack:<name>` prefix, reply chain, card area, keywords) with an optional judge model fallback.
- Each stack runs in its own persistent thread. Different stacks run in parallel up to `maxParallelStacks`.

### 2. Isolated Worker Sessions (`fm-spawn`)
When a task requires multi-step work, the coordinator spawns a dedicated worker using `fm-spawn`:
- Creates a fresh git worktree (`<repo>-wt-<slug>`) on branch `ws/<slug>` from `origin/<default>` so parallel agents never clobber the main checkout.
- Opens an unfocused Herdr pane (or dispatches to a remote sandbox worker when the task has no local host requirement).
- Mirrors the pane into its own Discord channel so the owner can watch progress or send follow-up instructions.
- Requires a task file with `Flow: full|short` and an `## Acceptance check` section before starting.

### 3. Work Tracker (`fm`) and Receipts
Every unit of work is tracked as a card in `$FM_DIR/items.json` via the `fm` CLI:
- States: `planned` → `running` → `done` (or `waiting` / `open` / `blocked` / `partial`).
- Workers post short status updates (`fm status <card> "<line>"`) and heartbeats (`fm beat <card> "<note>"`) during long runs.
- Workers claim shared resources (`fm claim <card> pr:...|branch:...|file:...|service:...`) before touching them.
- When finished, the worker writes a structured receipt:
  ```bash
  fm receipt <card> done "<summary>" --verified live|tests --evidence <commit-or-url> --decisions-none
  ```
- `fm-autoclear` processes receipts automatically every minute.

### 4. Automated Queue Execution (`fm-autogrind`)
`fm-autogrind` runs on a timer and automatically starts the next highest-priority unblocked card when a stack has a free slot:
- Respects priority (`p0` → `p3`), dependency chains (`blockedBy`), time gates, and safety gates.
- Never auto-starts cards that require human-only gates: security/credential changes, destructive operations, paid costs, or financial/live-order actions.
- Auto-rescopes stale setup references and keeps open PRs owned until merged and verified.

### 5. Human-in-the-Loop Controls
- **Ask Menus:** Agents post structured ```` ```ask ```` JSON blocks via the loopback `/post` API, which the bot renders as Discord buttons.
- **Auto-Decider:** Routine technical decisions are resolved by the agent and posted with a one-tap **Reverse** button so the owner stays informed without being bottlenecked.
- **Approval Gate (`gate/`):** Sensitive local commands (`sudo`, `systemctl`, `git push`, `gh`) can be wrapped behind `omp-approve`, posting an Approve/Deny button to Discord or Herdr Mobile Relay.
- **Secret Drop & Pickup (`scripts/secret-drop.ts`, `scripts/secret-pickup.ts`):** One-time tailnet web forms keep API keys, OAuth codes, and credentials out of chat logs and model context.

### 6. Engineering Quality Gates
Every full-flow change follows a standard lifecycle:
1. Written acceptance check before editing.
2. Implementation in an isolated worktree.
3. Verification on the real target (tests, build, or live browser check).
4. Fresh-context diff review by a separate subagent before opening or merging a PR.
5. Green CI on the exact commit SHA before merge or deploy.
6. Live verification on target and final `fm receipt`.

## Getting Started

1. Follow [docs/SETUP.md](docs/SETUP.md) to configure the bot, `fm` kit, and systemd user units.
2. Copy [docs/AGENTS.example.md](docs/AGENTS.example.md) to `~/.omp/agent/AGENTS.md` and adapt the host names, stacks, and safety rules to your environment.
3. Optional: deploy [omp-firstmate-dashboard](https://github.com/jeffscottward/omp-firstmate-dashboard) on your tailnet and pair [herdr-mobile-relay](https://github.com/jeffscottward/herdr-mobile-relay) for phone approvals.
