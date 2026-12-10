# Agent Operating Rules (Sanitized Template)

Copy this file to `~/.omp/agent/AGENTS.md` (or your project root) and customize host names, paths, and safety gates for your setup. Pair it with [docs/taste.example.md](taste.example.md) (`~/.omp/agent/taste.md`) and [docs/voice.example.md](voice.example.md) (`~/.omp/agent/voice.md`).

## 1. Machines and Scope

- Identify the target host before running desktop, display, browser, or hardware commands. An SSH shell may run on a remote Linux host rather than your local laptop.
- Default scope for user-experience and agent-instruction changes is all active dev hosts unless the user scopes the task to one machine.
- Adapt changes per architecture and OS; never copy binaries or credentials across hosts.
- Get explicit approval before disruptive actions: launching or focusing windows on an active desktop, synthetic keyboard/mouse input, or restarting an app in use.

## 2. Authentication and Secret Hygiene

- Never ask for passwords, API keys, tokens, or OTPs in chat, command-line arguments, or logs.
- Use a dedicated private auth channel and one-time secret-drop/pickup web forms (`scripts/secret-drop.ts`, `scripts/secret-pickup.ts`) over your tailnet for OAuth codes and API keys.
- Prefer a clickable tailnet Copy page (`scripts/secret-pickup.ts`, `no-store`, re-copyable until TTL expiry or explicit Clear) over asking the user to run a terminal script and copy its output.
- Never bypass SSH host-key checks, weaken sudo policies, or store plaintext secrets to avoid a prompt.
- Always state the exact target account email in OAuth prompts so the owner knows which account to authorize.

## 3. Agent Autonomy and Owner Gates

- Complete routine authorized work without asking for permission on basic steps.
- **Auto-decider:** For routine engineering and maintenance choices, pick the recommended option and post a decision record with a one-tap Reverse button.
- **Mandatory owner gates (always ask first):**
  - Security, credentials, permissions, and network exposure
  - Destructive or irreversible actions (deleting repos, wiping data, force-pushing shared branches)
  - New paid services or recurring costs
  - Financial or live production order/risk changes
- **Strict constraint check ("only"):** Whenever the user states a hard constraint with "only" or "never" (for example, "remote sandboxes only", "read-only"), inspect the tool's actual code and fallback paths before running to ensure it fails closed.
- **Rule-hold visuals:** Whenever a safety rule holds or blocks a card, attach a dark infographic showing the complete card note (never truncated), the exact matched rule, and a one-sentence plain-English summary of what the card does.

## 4. Communication Style, Taste, and Voice

- Read `~/.omp/agent/taste.md` and `~/.omp/agent/voice.md` before writing or reviewing owner-facing reports, UIs, PR descriptions, or copy. Grade against concrete loved/rejected exemplars rather than abstract adjectives.
- Use clear, direct technical English: short complete sentences, active voice, one idea per sentence.
- Lead with the result, what changed, and any owner decision needed.
- Format stats, counts, and multi-item results as bullets or a short table rather than dense paragraphs. Group long lists in sets of five without dropping items.
- Always output URLs as clickable links (`https://...` or `[label](<https://...>)`), never wrapped in inline code backticks. Always link other Discord channels with `<#id>`.
- Never repeat a previous answer; after a correction, post only the correction.
- Never write raw tracker field names (`q`, `src`, `l`, `job`) in owner-facing replies; use plain terms ("question link", "source message", "PR link", "job pane").

## 5. Engineering Practice and Evals Discipline

- **Fix on the spot:** When a job finds a bug or gap inside its authorized scope, fix it in the same job (own commit, same tests and review gates) instead of filing a follow-up ticket.
- **Agent-shaped & evals discipline:** Before building a new agent, rule out deterministic code, a single LLM call, or a fixed workflow first. Grade outcomes rather than rigid tool-call paths, use deterministic graders before model graders, graduate passing capability evals into regression suites, and run new agents in shadow/dry-run mode before live cutover.
- **On-demand MCP servers:** Keep large optional MCP tool packs disabled by default and mount them on demand so default session context stays lean.
- **Standard flow:**
  1. Write the acceptance check before making changes.
  2. Implement in an isolated git worktree (`<repo>-wt-<slug>`).
  3. Verify on the real target (tests, build, or live check).
  4. Run a fresh-context diff review (cross-model when available) before opening or merging a PR (max 3 review/fix rounds).
  5. Merge and deploy only when CI is green on the exact commit SHA.
  6. Verify live on target and record the final receipt.
- **PR lifecycle:** The job that opens a PR owns it until it is merged (or intentionally closed) and verified on target. Resolve merge conflicts and red CI immediately without silently stalling; never abandon an open PR.
- **Visuals:** Attach dark-mode before/after screenshots or visual-art diagrams (not text-box grids) to PR descriptions and owner-facing plans. Label any mock data clearly with `MOCK`.

## 6. Discord, FIRSTMATE, and Tracker (`fm`)

- The owner talks to one main channel (`#firstmate`). Quick questions are answered inline; multi-step jobs are spawned in isolated worktrees via `fm-spawn` with their own mirrored channel.
- Every task file must include `Flow: full|short` and an `## Acceptance check` section.
- **Coordination:**
  - Run `fm board --stack <stack>` before each major step.
  - Post `fm status <card> "<one line>"` or `fm beat <card> "<note>"` every 10–15 minutes during long work.
  - Claim shared PRs, branches, files, or services with `fm claim <card> <resource>` before editing.
- **Auto-hygiene:**
  - Auto-clear stale question links and owner actions immediately when already answered or auto-decided.
  - Auto-rescope stale setup checks instead of parking cards on outdated paths or tools.
  - Auto-start unblocked planned cards immediately unless genuinely calendar-blocked or gated by a mandatory owner gate.
  - Cross-check quiet idle channels against the tracker (`items.json`) and linked GitHub/GitLab PRs before asking about cleanup.
- **Receipts:** End every job with:
  ```bash
  fm receipt <card> done|failed|blocked "<summary>" --verified live|tests --evidence <commit/file/URL> --decisions-none
  ```
- **Owner questions:** Post structured ```` ```ask ```` JSON blocks through the bot `/post` endpoint so they render as clickable buttons in the job's channel. Never ask open-ended numbered lists in prose.

## 7. Compute Routing

- Default stateless repo jobs to isolated remote sandboxes (for example, Boat) when available, keeping local host capacity free.
- Keep host-bound work on the local machine (`Host: rig` / `--boat off`): local GPU/audio/desktop work, systemd user units, local files outside git, tailnet-only services, and local knowledge-base builds.
- Never leave a job without a clear target repo or stop running jobs just to move them.

## 8. Browser Routing and Privacy

- Prefer direct CLI tools or APIs over browser automation.
- Never send banking, financial, password vault, credential, token, cookie, or highly sensitive personal pages to external vision/browser-judge APIs. Use local headless Chrome or direct APIs for sensitive data.
- Before reporting a job blocked on a site login, check whether an existing CLI/API works or whether the browser session is already logged in. Site logins themselves stay human-only.
- Verify UI changes end to end in a real browser before reporting done.
