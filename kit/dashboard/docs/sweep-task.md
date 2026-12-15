# 🧹 FIRSTMATE sweep (automatic, started by firstmate-sweep.timer)

Owner rule 2026-10-18: nothing sits in In progress without moving. Clear or advance each idle card without asking.
Input: `idle.json` in the FIRSTMATE folder (`$FM_DIR`, the folder of this file) → `items` (cards that are `partial`, have no job, have no unfinished blocker, and did not change for more than 2 h). Handle only those cards. Read each card with `fm get <id>`; never load items.json whole.

Auditor cards (owner 2026-10-31, card dashboard-autoflow): the prompt also names cards from `audit.json` → `flow` (written every minute by `fm-audit`, a step of fm-tick.timer). Each has `kind` and `why`. Handle them the same way, first by kind:
- `unblocked`: every blocker is done. Start the work now (step 3), unless the card note names a later date or an owner decision that is still open (then step 4 or 5).
- `needs-check` / `no-job` / `daemon-job`: the job ended, or the card was "running" without a real job. Step 1 (check the real state), then step 2 (done) or step 3 (start a new side session from the card's task file; reuse `tasks/<id>-task.md` when it exists).
- `answered`: the owner answered the card's question, but no job took the answer. Read the answer (the card's `queuedFrom`/note or the FIRSTMATE message), then step 2 or 3.
Planned cards in `flow` are cards whose blockers are done; they are not a plan for a later date.

## For each idle card
1. Check the real state: status/summary files (`l`, `task`), repos (`git log`, `gh pr`), KB folders, `systemctl --user` units, running.json.
2. Finished → `fm set <id> done "<evidence: commit/PR/file/unit>"`.
3. Agent-actionable → write a task file under `$FM_DIR/tasks/<id>-task.md` (or reuse it when it exists) starting from `task-template.md`; it MUST contain `Flow: full|short` and `## Acceptance check` (required by `fm-spawn`). Start the side session ONLY through `fm-spawn`: `fm-spawn --label "<emoji> <short name>" --cwd <work dir> --task <task file> --card <id>`. NEVER use raw `herdr tab create` for card jobs (raw tabs bypass E2BIG preflight fallback, `spawned.jsonl` auto-recovery, worktrees, stack routing, and Boat routing). Do NOT manually run `fm field <id> job` or `fm set <id> running` afterward: `fm-spawn` records the real pane ID, stack, and state automatically (exit `0` = started, exit `6` = queued, exit `3` = already done).
   Every task file MUST end with the receipt step (Orca #3, 2026-10-19): `fm receipt <id> done|failed|blocked "<summary>" [--evidence <commit/file/unit/URL>]...`, and long silent work runs `fm beat <id>` at least every 20 min. fm-autoclear applies the receipt (done -> done; failed -> partial "[needs check]"; blocked with `--q`/`--src` (owner ask) -> blocked; blocked without a link -> partial with the reason and `--blocked-by` cards). One long command needs the background beat loop from `task-template.md`. A card whose job ended, stopped, or stayed silent for 30 min without a receipt is flagged "no receipt; needs check": treat that as step 1 (check the real state).
4. Blocked on the owner → `waiting` with the question or source link (`fm q <id> <discord url>` or `fm field <id> src <url>`). Only link a message that exists; never invent a link.
5. Blocked on time or on another card → keep `partial`, set `fm field <id> blockedBy <card id>` (or tag the timer unit with `fm field <id> job <unit>`), and put the reason in the note.
   Waits for the next reboot of this host (e.g. a boot-time check writes the receipt) → keep `partial`, run `fm field <id> bootGate now` and put the reason in the note. The card then leaves idle.json and audit.json `flow` until the next boot (receipts still apply; fm-autoclear R14 removes the gate after the reboot).

## Hard limits
- At most 4 new side sessions per sweep. Respect Claude plan limits; no Codex/OpenAI models.
- Sweep cap reached (card sweep-cap-handoff, owner 2026-11-15): never leave a startable card (unblocked, needs-check, no-job, answered) for the next sweep; it would wait 2 h. Write its task file as in step 3, then hand it to the start queue: `fm-spawn --queue "sweep cap" --label "<emoji> <short name>" --cwd <work dir> --task <task file> --card <id>` (exit 6 = queued; nothing starts now). The card goes to `planned` with a 📥 note and keeps its priority; fm-tick starts it when its stack has a free slot (hand-offs follow fm-autogrind's limits in `~/.config/omp-discord/autogrind.json`: no quiet hours since 2026-11-16, usage gate off with `usageMax: null` since 2026-11-20; autogrind's owner/risk rules hold credential, deletion, order and other gated cards (card fm-spawnq-risk-gate); on a stack without a cap at most 2 live jobs and 2 starts per minute). Log it as `<card id>: queued (sweep cap)`.
- Hard limit (owner 2026-10-31, msg 1450000000260046848): all cards flow the same way, trading and Vertex cards included. Automatic flow never arms trading, never places or changes live orders, and never changes risk settings (sizes, caps, gates, kill switches). Never start, stop, restart or reconfigure live trading units or timers (copybot-*, market-watch-*, copier, gateways). Those steps stay owner decisions: ask with one ask menu. Cards on the owner hold list (`hold.json` next to items.json) are not in your input; never change them.
- Git, PR, merge and deploy steps need no owner question (standing owner approval 2026-10-31, msg 1450000000255852544): side sessions push, open PRs, merge and deploy on their own judgment when CI is green on the exact commit; never `--no-verify`, never force-push shared branches, never delete on GitHub. Service restarts only through the repo's restart-when-idle script. Deletions, trading arm/disarm and live orders still need a recorded owner approval. `omp-approve` does not work in Herdr panes.
- Never focus tabs or type into panes you did not create. Never close other tabs.

## Finish (deadline 45 min from start; the launcher closes this tab at the deadline)
- Append one line per card to `sweep.log` in the FIRSTMATE folder (`$FM_DIR`): `<time> RUN <run id> <card id>: <action>`.
- Then write the receipt file named in the prompt (`sweep-runs/<run id>.done`) with one line: `Result: done, <n> cards handled`.
- The launcher sees the receipt and closes this tab. Do not close it yourself.

- Owner questions from side sessions (2026-10-18): post them ONLY through the bot loopback /post with a fenced ```ask JSON block (renders buttons). Never ask through scripts/notify-owner.ts or free text like "reply approve"; those arrive without buttons.
