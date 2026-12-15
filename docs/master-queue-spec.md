# 📋 Master queue: layout spec

Card ux-mq-spec-snapshot. Owner picked this fix in the UX audit menu on 2026-11-12:
https://discord.com/channels/1450000000008388608/1450000000641728512/1450000000645922816
(report: https://omarchy-rig.example-tailnet.ts.net/reports/discord-ux-audit-1112/#g-N).

This file is the written contract for every section and row of the Master queue board in FIRSTMATE. The exact text
is pinned by the golden snapshot `test/golden/master-queue.txt` (test `test/masterqueue.snapshot.test.ts`). Code:
`src/masterqueue.ts` (rows and pages), `src/needsyou.ts` (Needs you blocks), `src/mainblocker.ts` (Blockers),
`src/maintpause.ts`, `src/alertpause.ts`, `src/autogrind.ts` (notice, summary and buttons).

## Standing rule: minimal text

**The Master queue is minimal text. No new line, row text, context or callout unless the owner asked for it.** Jobs
from any stack (not only the discord stack) must not change board text without an owner message that asks for it.
Background: the audit found 36 Master-queue complaints (11 → 12 → 13 per week); 72 commits to `src/masterqueue.ts`
since 10-24; 474f604 renamed a section by mistake; 04a61a3 added a `💬 now:` job line nobody asked for.

Owner complaints this rule answers:
- 2026-11-08 Remove the waiting-on-owner callout and the extra running text: https://discord.com/channels/1450000000008388608/1450000000226492416/1450000000557842432
- 2026-11-08 Remove job context injected into the Master queue: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000549453824
- 2026-11-08 Autogrind button: state or action?: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000562036736
- 2026-11-08 / 11-10 noise and markdown complaints listed in the audit: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000566231040 · https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000591396864

## Changing the text

Any change of the rendered text (words, emoji, order, links, spacing, a new row or section) fails
`test/masterqueue.snapshot.test.ts`. To change it:

1. Have the owner's message that asks for the change (a Discord message link).
2. Change the code, then run `UPDATE_MQ_GOLDEN=1 bun test test/masterqueue.snapshot.test.ts`.
3. Update this file: the section/row below and its owner decision link.
4. Commit the code, `test/golden/master-queue.txt` and this file in ONE commit whose body has the line
   `Owner-OK: https://discord.com/channels/<guild>/<channel>/<message>`.

The same test file checks every commit in the history that changed the golden file (a merge only when it resolved a
conflict in the golden file by hand, i.e. wrote text no branch commit has): each one needs
the `Owner-OK:` line (indentation allowed, e.g. a squash body) and, except merges, must change this file too.
Exceptions: a real
`git revert` whose golden text equals the text before the reverted commit (it puts back owner-approved text; a
pasted "This reverts commit" line with other text still needs Owner-OK), and commits listed in
`test/golden/owner-ok-exempt.txt` as `<sha> <owner Discord message link>` (history that cannot be rewritten); every
commit that changes that exemption file needs its own `Owner-OK:` line. Under GitLab/GitHub CI and the restart gate
(`scripts/restart-gate.sh`, env `OMP_GATE_LOCKED`) `UPDATE_MQ_GOLDEN` is ignored and an uncommitted change of the
golden file or this file fails. CI clones full history (`GIT_DEPTH: "0"`, `fetch-depth: 0`); a depth-1 clone fails
the check. Together: CI and the restart gate refuse a committed board text change without an owner link.
Jobs from other stacks: ask the owner (ask menu in your job channel) before step 2.

## The message

- One board in the FIRSTMATE channel, as its own silent messages (`@silent`, no embeds); never injected into another
  message. It stays the last message; only the ⏳ Queue box and 🔔 Needs-you pings may sit below it.
  Card discord-queue-own-message: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000255852544
- While it is at the bottom with the same number of messages, a change edits only the changed messages in place
  (plus the first and last message, so both `updated` times match); with no change nothing is written. It moves (new
  silent posts; the old messages removed in one bulk delete, one delete each as a fallback) only when another message
  sits below it, the number of messages changes, one of its messages is gone or an edit fails. Owner 2026-11-18 (card
  master-queue-rate-limit-fix): https://discord.com/channels/1450000000008388608/1450000000734003200/1450000000868220928
- It moves to the bottom once per burst: 8 s quiet, at most 45 s wait. Owner 2026-11-04:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000423624704
- Messages of at most 1900 characters. A long board continues in more messages: no `(continued)` title (an
  invisible U+2063 mark starts a later message), no blank line at a message start. Owner 2026-11-03:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000373293056 ·
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000411041792
- A section title and its `———————————` rule never end a message: they move to the next message with at least
  their first row (card mq-orphan-section-title, owner 2026-11-03 "no blank gaps at page breaks":
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000411041792).
- It reads from the BOTTOM up: the owner starts at the bottom, so ✍️ Needs you is lowest and inside each list the
  oldest row is lowest. Owner 2026-11-03: https://discord.com/channels/1450000000008388608/1450000000402653184/1450000000406847488
- Every row is shown (no `+N more`); Finished and bots are one count line each (owner 2026-10-24).
- Style: `━━━━━━━━━━━━━━━━━━━━` bars at the top and bottom, `———————————` under each section title, a spacer line
  (zero-width space) between sections, the animated gear for running work (owner 2026-10-23).

## Sections, top to bottom

Golden notation: `[zwsp]` = spacer line (U+200B), `[em]` = em space (U+2003, indent), `[cont]` = later-message mark.
Empty sections are not shown.

Order on the board (card mq-swap-running-and-stats, owner 2026-12-12:
https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001463812096; swaps ⚙️ Running and
📊 Stats from card mq-stats-reorder, owner 2026-11-14:
https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000784334848). The owner reads from the
bottom up. From the bottom: ✍️ Needs you (12), ⚙️ Running (10), 🚧 Blockers (11), ⛔ Blocked (7), `📊 **Stats**`
(sections 3-5 under one title and rule), Needs Check (6), then Paused (9) and Queued (8). Top to bottom the board is:
head (1), notice (2), Queued, Paused, Needs Check, Stats, Blocked, Blockers, Running, Needs you, foot (13). The
numbers below name the sections; they do not give the order. The head (title and 🗂️ Dashboard link) and the notice
lines (for example 🔁 Restart queued) stay at the very top: they are status, not stats (FIRSTMATE pick).

### 📊 Stats heading
```
[zwsp]
📊 **Stats**
———————————
🤖 **Bots:** …
```
- The 📊 Stats block stays together on one message: when it does not fit in the space left, Stats starts a new message.
- When Stats starts a new message, that message opens with one blank line, so a blank line separates the section above
  from 📊 Stats (owner 2026-11-14, msg 1450000000801112064).
- Holds the count lines of sections 3-5 (Bots, Scheduled jobs, Finished, Planned, Backlog, Autogrind, Routed), between
  Needs Check and ⛔ Blocked.

## Row format (all sections; owner 2026-11-26, card mq-unified-rows)

Source: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001128267776.
Every row in every section renders through `itemRow` (`src/board/mqrow.ts`):
- Top line: `[N. ]<state emoji(s)> [<title>](<card page>) · <time>[ · [Chat](<discord url>)]` (cardless items render a plain-text `<title>`). Numbered ranks use plain regular numbers in regular text (`1. `, `2. `, …; no markdown code spans or bold formatting, owner 2026-12-10, msg 1450000001442840576, card queue-plain-numbers, superseding 2026-12-01 monospace rank spans). The title is cut so the top
  line stays within 38 cells (375 px). An emoji counts 2 cells, so a Running row (gear, host, maker, …) gets a
  shorter title.
- Sub-bullets: indented with `\u2003\u2003↳ `, each led by an emoji (🧭 stack, 💬 channel, 📝 note, ⛓️ Blocks N,
  🔎 trace, 👉 steps, 🔓 unblocks) so every sub-line emoji aligns vertically (owner 2026-12-01, msg
  1450000001233125376, card master-queue-emoji-align-indent). Each sub-item is its own indented line, a vertical list
  (owner 2026-11-26, msg 1450000001136656384, card mq-blocks-trace-stacked). No Status line: the top-line emoji is the
  state.
- Needs you: the title opens the dashboard card when the row has a card (plain text for cardless menus), and the Discord
  menu/message link sits uniformly at ` · [Chat](<discord url>)` (no separate `🔗 Open` line).
- Link rule (owner 2026-12-09, card mq-links-uniform-and-stats-audit,
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001430257664; supersedes 2026-11-26 /
  2026-12-01 Discord-on-title + ` · [Card]` rule): across every collapsible section, the item title ALWAYS links to the
  card's dashboard page (`?item=<id>`) when a card exists, and renders as plain text for cardless rows so item titles
  never switch target between dashboard cards and Discord messages. Any Discord message or channel link (job channel,
  source message, ask menu) renders uniformly as a secondary ` · [Chat](<discord url>)` link on the top line. A
  non-Discord link (CI run, queue page) that is not the card page moves to an `↗️ [Open]` bullet.
- Channel links in bullets are short masked links, never native `<#id>` mentions (they show the full name and wrap):
  `💬 [job channel](<url>)`, `🧭 [<stack> stack](<url>)`, labels ≤ 22 characters (owner 2026-11-26,
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001145044992).

### 1. Head
```
━━━━━━━━━━━━━━━━━━━━
📋 **Master queue** · updated <t:NOW:t>
🗂️ [Dashboard](<dash>)
━━━━━━━━━━━━━━━━━━━━
```
- A `━━━━━━━━━━━━━━━━━━━━` bookend rule sits under the title and dashboard link, and another sits above the closing dashboard link
  (card mq-bookends, owner 2026-11-14):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000796917760
- The dashboard link sits right below the title (card mq-top-link, owner 2026-11-03):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000377487360
- No context or stacks line under the head (owner 2026-11-03, card discord-mq-no-ctx):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000390070272
- `updated` is the clock time of the last write (`<t:NOW:t>`, e.g. "4:05 PM"), not Discord's long relative stamp
  ("7 minutes ago"): the board is rewritten only when its rows change, so a bot-computed age would always read
  `0s`. Every write rewrites both stamps (head and foot), so they show the same time (owner 2026-11-14, short time
  units everywhere):
  https://discord.com/channels/1450000000008388608/1450000000700448768/1450000000704643072

### 2. Notice lines (only while paused)
- `⏸️ **Paused**: <reason> (since 10m). Running jobs were interrupted; …` while maintenance Pause all holds
  (card omp-pause-button: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000251658240).
- `🔕 **Owner alerts paused** until <t:…:t> (1h left) · <reason> · \`/alerts resume\` ends it` while owner alerts
  are paused.
- Ages are one number and one letter (`45s`, `5m`, `3h`, `7d`), computed by the bot on each render, never Discord's
  long `<t:…:R>` ("10 minutes ago"); a change of these ages alone rewrites the board at most every 10 min, like the
  row ages (owner 2026-11-14:
  https://discord.com/channels/1450000000008388608/1450000000700448768/1450000000704643072).

### 3. `🤖 **Bots:**` and `⏰ **Scheduled jobs:**` (two count lines)
`🤖 **Bots:** <R> running[ · ⚠️ <N> down (<breakdown>)] → [list](<dash?tab=services&kind=bot>)`
`⏰ **Scheduled jobs:** <S> → [list](<dash?tab=services&kind=timer>)`
- Count lines, not rows (owner 2026-10-24, pick "Count line + link"; card bots-list). Separate lines for bots and
  scheduled jobs (owner 2026-11-14): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000721420288
  Without the bots-page counts file the Bots line says `<N> linked to cards` and there is no Scheduled jobs line.
- The summary lines (Bots, Scheduled jobs, Finished, Planned, Backlog, Autogrind, Routed) sit together with no blank line between them
  (owner 2026-11-14, same message).
- Every summary-line link opens its own filtered dashboard view (card mq-header-deeplinks): Bots `?tab=services&kind=bot`
  (units without a timer), Scheduled jobs `?tab=services&kind=timer`, Planned `?tab=planned`, Backlog `?tab=backlog`,
  Autogrind `?tab=all&by=autogrind`: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000780140544
- `⚠️ N down` names what the down units' cards do: `🩹 healing`, `✍️ needs you`, `⛔ blocked`, `🔧 needs a check`,
  linked to `?tag=unit-down` (the emojis move in front of the link: `(🩹✍️⛔🔧 [1 healing · …](…))`), plus
  `N without a card`; without a unit list newer than 10 min just `⚠️ N down` (card unit-down-triage):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000478150656
- `needs you` only when the card is in the board's ✍️ Needs you list; else it counts as `needs a check` (card
  needs-you-state-e2e): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000553648128

### 4. `🏁 **Finished, last 12 h:**` (one count line)
`🏁 **Finished, last 12 h:** <N>[ (⚠️ <F> failed or stopped)] → [list](<dash?tab=done>)`
- Finished jobs are a count line with a dashboard link, kept 12 h (owner 2026-10-24).
- The `list` link opens the dashboard Done filter (`?tab=done`), which shows finished cards from the last 12 h (`app.js`
  `staleDone` 12 h cutoff; owner 2026-12-09, card mq-links-uniform-and-stats-audit,
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001430257664; supersedes `?tab=running`,
  which only lists currently running cards and active agent panes). Note: the Master Queue count also includes finished
  and failed/stopped bot turns from the last 12 h.
- An auto-retried attempt is not a failure; only the last try counts. A failed or stopped job that a later job in
  the same channel healed drops out (cards mq-retry-count, heal-failed-finished):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000583008256 ·
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000494927872

### 5. `🤖 **Autogrind:**` (one line)
`🤖 **Autogrind:** <N> today[ · ⏸️ off] → [list](<dash?tab=all&by=autogrind>)`. No card list.
- "<N> today", not "started <N> today"; the link lists today's autogrind cards (card mq-header-deeplinks): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000780140544
- Bullets, A-Z (superseded): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000696254464
- One line, "started" not "auto-started", no list: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000717225984

### 6. `✅ 🔧 🔍 **Needs Check**` (no count)
```
✅[📅] [<title>](<dash?item=id>) · <wait>[ · [Chat](<discord url>)]
[em][em]▶️ Restarting: blockers done | ▶️ Restarting with your answer
```
- Rows: blocked cards whose blockers are all done (`▶️ Restarting: blockers done`), or whose owner question was answered
  (`▶️ Restarting with your answer`). The sub-bullet shows that text instead of the stack. Owner 2026-11-13 (card
  mq-check-row-text): https://discord.com/channels/1450000000008388608/1450000000650117120/1450000000654311424
- Owner 2026-11-26 (card zero-idle-pickup, https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001098907648): both rows say what happens next; fm-autogrind starts these cards itself (pickup_reason), no person needed.
- Section title `✅ 🔧 🔍 Needs Check`, no count; rows use ✅ (or `✅📅` when still held by an active future-date / `until` time gate, card master-queue-calendar-emoji: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001317011456), the title links the card page and any Discord link sits at ` · [Chat](…)`, no extra detail
  line. Owner 2026-11-07: https://discord.com/channels/1450000000008388608/1450000000226492416/1450000000490733568
- `✅ Needs check 🔍` replaced "blocker done; needs a check"; 474f604 renamed the SECTION by mistake: the section
  title stays as above, only rows changed. Owner 2026-11-07 (card mq-check-icons):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000486539264
- Waiting time (`3h 5m`), not a clock time. Owner 2026-11-07:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000520093696

### 7. `⛔ **Blocked** (N)`
```
⛔[📅] [<title>](<dash?item=id>) · <wait>[ · [Chat](<discord url>)]
[em][em]🧭 <stack> · <chip> · 🔎 [trace]   (one line when it fits 38 cells, else one line each)
```
- Blocked jobs wait, they are not finished: own section (card fm-job-cap-ci-wait, owner 2026-11-01). Active blocked cards (`s: "blocked"` not already in `✍️ Needs you`, and `s: "partial"` cards with an active blocked receipt, open blocker, or future time gate) stay visible in `⛔ Blocked` without a 12 h expiry (the 12 h cutoff applies only to finished `done`/`failed` rows); `s: "blocked"` cards without a receipt fall back to their note and timestamp (card fix-masterqueue-dashboard-count-mismatch, owner 2026-12-11: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001447034880). A card whose `blockedBy` cards are done while an active future time gate still holds remains in `⛔ Blocked` (`⛔📅`) rather than `Needs Check`, matching the Dashboard `🔐 Blocked` pill.
- Line 3 is ONLY one why-emoji + a ≤4-word chip linked to the blocker; no free-text note (card mq-blocked-compact):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000499122176 (owner msg 1450000000503316480).
  Chips: `⏳ [<blocker card id, 14 chars max>](<its card>)[ +N]` (open blocker cards: the id, not the title, and ⏳,
  not a gear), `🙋 [you](<menu>)` (only with an open owner menu, card ux-owner-row-action; this is the only place a
  blocked row links its question), `🗃️ parked` (backlog blocker), `📅 [until <MMM D[, YYYY]|HH:MM ET>](<why>)` (active future-date / time-gate hold without an open card/owner/parked blocker; line 1 also shows `⛔📅`, card master-queue-calendar-emoji: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001317011456), `⏳ [CI](<first URL>)`, `🔀 [PR](<PR/MR URL>)`,
  `🚀 deploy`, `⛔ blocked` (CI/PR unlinked when the receipt and card carry no URL). The longer place text that
  `cardRows` builds (`⛔ <blocker title> …`, `🗃️ parked: <id>`, `⛔ <reason>`, `· ❓ [question]`) never shows: the chip
  always wins. `<first URL>` is the receipt's first link without a sentence's final `.`, `:`, `!`, `?`, quote or
  markdown (`` ` ``, `*`, `_`, `]`) (card mq-render-small-bugs).
- Replaced: the same day's earlier decision "linked blocker title, gear icon for a running blocker" (card
  mq-blocked-row-links, https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000473956352) gave
  way to the compact chip above. Kept from it: `🗃️ Card` became the plain `[Card]` link.
- A row blocked on an unanswered owner question links that question (today through the `🙋 [you]` chip). Owner
  2026-11-05: https://discord.com/channels/1450000000008388608/1450000000226492416/1450000000440401920
- The full reason stays on the card / dashboard 🧾 Why panel (cards mq-blocked-reason-full, why-link-dashboard):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000369098752 ·
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000394264576
- Waiting time, like Running (owner 2026-11-07, link in section 6).

### 8. `⏳ **Queued** (N)`
Collapsed by default (owner 2026-12-01, card master-queue-show-hide-all:
https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001237319680):
```
<stack tokens> → [list](<dash?tab=running>)
```
- One summary line by default: stack counts sorted descending by count then name (`<stackEmoji> <stack> <n>`, or `<stack> <n>` without emoji; missing stack = `other`), joined by ` · `, ending with ` → [list](<dash?tab=running>)` when a dashboard URL is set (`?tab=running` is the dashboard Jobs view).
- When expanded (owner clicks `▶️ Show all queued (N)`), ALL queued rows render at once (numbered `N.`..`1.`, newest at top, oldest at bottom), automatically chunked across consecutive Master Queue board messages (`<= 1,900` chars each). Clicking `◀️ Hide queued` folds the section back cleanly, editing in place when the message count is unchanged or removing only the bot's own previous board messages when the message count shrinks (never touching non-board FIRSTMATE messages). Expanded state stays in memory across refreshes and resets to collapsed when queued count reaches 0 or after a bot restart.
```
` <n>.` ⏳ [<title>](<dash?item=id>) · ⏳ <wait>[ · [Chat](<discord url>)]
[em][em]↳ 🧭 <stack>
[em][em]↳ 💬 <job place>
```
- Numbered in queue order; `⏳ 8m` replaces the word "waiting" (owner 2026-10-24). Specific queued status emojis (`src/queuestatus.ts`: `📅 <date>` for future-date / time-gate holds from `until`, `[waits until ...]`, or note/title future dates; `✅📅` elapsed time gate; `⛔📅` blocked + future date; `🧊` cooldown; `🛣️` free slot; `🙏👷‍♂️`/`🙏👑`/`🙏🔐`/`🙏🚀`/`🙏🛡️` owner/host/arming gates; `🅿️` parked; `⛔` blocked) replace `⏳` and drop the duplicate `⏳` before `<wait>` while keeping monospace rank alignment (` 1.`..`99.`) intact (cards master-queue-status-emojis, master-queue-calendar-emoji).
### 9. `⏸️ **Paused** (N)`
```
⏸️[📅] [<title>](<dash?item=id>) · <wait>[ · [Chat](<discord url>)]
[em][em]🧭 <stack> · 💬 <job place>
[em][em]⏸️ stopped by Pause all · ▶️ Resume all continues it
```
- Cards that Pause all stopped, until ▶️ Resume all (card pause-resume-emergency, owner 2026-11-07 21:43; appends `📅` as `⏸️📅` when the card also carries an active future-date hold, card master-queue-calendar-emoji):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000545259520

### 10. `⚙️ **Running** (N)` (the live board shows the animated gear emoji)
Collapsed by default (owner 2026-11-22, card discord-queue-collapse:
https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001023410176):
```
<stack tokens> [· <host tokens>] → [list](<dash?tab=running>)
```
- One summary line by default: stack counts sorted descending by count then name (`<stackEmoji> <stack> <n>`, or `<stack> <n>` without emoji; missing stack = `other`), then non-zero host counts in fixed order (`🖥️ <n> rig`, `⛵ <n> boat`, `💻 <n> mac`, `☁️ <n> vps`, omitted when no row has a host), joined by ` · `, ending with ` → [list](<dash?tab=running>)` when a dashboard URL is set. If stack tokens exceed the single-line safety budget, trailing stack tokens fold to `…` while keeping host counts and the list link.
- When expanded (owner clicks `▶️ Show all running (N)`, owner 2026-12-01, card master-queue-show-hide-all: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001237319680), ALL running rows render at once (newest at top, oldest at bottom, no `· page P/K` suffix and no `⬅️ Prev` / `Next ➡️` paging on the Master queue), automatically chunked across consecutive Master Queue board messages (`<= 1,900` chars each). Clicking `◀️ Hide running` folds the section back to the 1-line summary cleanly (editing in place when the message count is unchanged, or removing only the bot's own previous board messages when the message count shrinks, never touching non-board FIRSTMATE messages). Expanded state stays in memory across refreshes and resets to collapsed when running count reaches 0 or after a bot restart.
```
⚙️[<host>]<maker logo><thinking>[⚡][🐝[<n>]] [<title, cut to fit>](<dash?item=id>) · <age>[ · [Chat](<discord url>)]
[em][em]🧭 <stack thread or stack name> · 💬 <job place>[ · 🔎 [trace]]
```
- Model maker logo right after the gear (owner 2026-11-22, card provider-logo-emoji):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001010827264
  App emoji `prov_<maker>` from the job session's live model (newest assistant message, then model_change), by the
  model's maker (antigravity-cli/claude-* = Anthropic). Unknown or no model -> `🤖`. Blocker rows show no logo.
  Then the thinking level (owner 2026-11-22, https://discord.com/channels/1450000000008388608/1450000000230686720/1450000001015021568):
  max 🔥, xhigh 🛰️, high 🚀, medium 🔆, low 🔅, minimal ▫️; no auto-router mark; off or no thinking data: no mark
  (owner 2026-11-22, card board-row-emoji-polish: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001031798784).
  Then ⚡ = fast mode (service tier priority/ultrafast for the job's provider, owner 2026-11-22,
  https://discord.com/channels/1450000000008388608/1450000000230686720/1450000001019215872). The reply tail line uses
  the same marks: `🧩 thinking 🔅 low`.
  Then exactly one `🐝` = live subagents of the working turn, with the count only for 2+ (`🐝3`), no space, no x,
  absent when none (owner 2026-11-22: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001027604480).
- Host emoji right after the gear, before the maker logo, one per row (owner 2026-11-22, cards mq-running-where, board-row-emoji-polish):
  https://discord.com/channels/1450000000008388608/1450000000226492416/1450000001006632960
  `🖥️` = Herdr pane on omarchy-rig (bot runs too), `⛵` = rig pane that runs a live `fm-boat-worker` (Boat.dev
  sandbox), `💻` = omarchy-mac (reserved: no data names a Mac job today, so it never shows), `☁️` = RemoteVPS (bot rows only, so not shown in Running). No live
  data (closed pane, Herdr not reachable, unknown label) -> no emoji; never guessed.
- Title line fits one phone line: the title is cut with `…` so the whole top line (emojis count 2 cells) stays within 38 cells (`src/mqrow.ts`; owner 2026-10-24, card mq-unified-rows 2026-11-26).
- Details on indented lines in plain words; stack first, then the job's own place one level deeper. The stack shows
  once (no second line when the job runs in the stack thread). Every job shows its stack; a stack without a live
  thread shows `🧭 <stack> stack` (card stack-coverage):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000415236096
  Every stack name is a link (card firstmate-stack-no-jobs, owner 2026-11-26): an archived stack thread links as
  `🧭 [<stack> stack](<thread URL>)`; plain text stays only for a stack that never had a thread. No job row shows the
  `firstmate` stack: a card with stack `firstmate` or no stack shows `meta-dev`:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001119879168
- Job place in plain words, never raw Herdr ids: `<#channel>`, `💬 a closed channel`, `<tab>`, `terminal tab`,
  `terminal tab (Herdr not reachable)`, `closed tab` (only when Herdr confirms; no 💻 since 2026-11-22: 💻 means the Mac), `💬 no channel recorded`; a
  place longer than 60 characters is cut with `…`. A card `job` list shows its first place. Service (`.service`,
  `.timer`) and `remotevps:` jobs are bot rows: counted on the 🤖 line, never listed (card mq-plain-english):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000205520896
- Every row with a card links its title uniformly to the dashboard card page (`?item=<id>`), with any Discord job/source
  URL at ` · [Chat](…)` (owner 2026-12-09, card mq-links-uniform-and-stats-audit:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001430257664).
- NO `💬 now:` line, no state text, no "waiting on owner" callout: a running job is a gear. Owner 2026-11-08:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000549453824 ·
  https://discord.com/channels/1450000000008388608/1450000000226492416/1450000000557842432
- Trading cards show their id when the title carries money, sizes or accounts (owner 2026-10-30).
- Each non-empty list section (Queued, Paused, Needs Check, Blocked, Main blockers, Running) ends its own board message so its `▶️ Show all <section> (N)` / `◀️ Hide <section>` toggle attaches directly underneath that section (owner 2026-12-01, card master-queue-collapsible-sections: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001245708288). `⏸️ Pause all` / `▶️ Resume all` and 🤖 Autogrind attach to
  the Running message, so they show directly under Running. The next message opens with a `━━━━━━━━━━━━━━━━━━━━` rule (same
  as the bookends) above the next section (or closing bookend when Needs you is empty). Owner 2026-11-15 (card
  mq-buttons-below-running): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000826277888
### 11. `🚧 **Blockers** (N)`
```
<gear|✍️|⛔|⏰|📅|💤|⏳> [<blocking card, cut to fit>](<dash?item=id>) · <wait>[ · <next HH:MM ET|until MMM D[ 'YY]>][ · [Chat](<discord url>)]
[em][em]⛓️ [Blocks <N>](<dash blocks.html?ids=…>)[ · 🔎 [trace]]   (no Status line)
```
- Blocks N bullet uses ⛓️, the same blocking icon as the Running row (owner 2026-11-26, card mq-emoji-cleanup): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001140850688
- Time-gated idle card blockers show `⏰` with `next HH:MM ET` (for a same-day `until` / note timestamp or `risk: service-deploy` during weekday market hours 04:00–16:00 ET) or `📅` with `until MMM D[ 'YY]` (for a future `until`, `[waits until ...]`, or future-date hold in card note/title) instead of `💤` (cards mq-time-gated-blocker-icon, master-queue-calendar-emoji).
- Same shape as a Running row, a link to the blocking job, the gear instead of the word "running" (card
  mq-blockers-rows, owner 2026-11-14): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000809500672
- Card titles always open the card page (`?item=<id>`), never a Discord message; Discord links sit at ` · [Chat](…)` (owner 2026-12-09,
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001430257664).
- Link audit 2026-11-15 (same msg): a card title never links the ask menu `q`; Blocked chips `⏳ <card>` open that
  card's page, `🚀 deploy` / `⛔ blocked` the card's why page.
- `⏳ CI` is always a link to the CI process (card mq-ci-chip-link, owner 2026-11-25; replaces "only a run/pipeline
  URL"): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001061158912 — first match of: a
  run/pipeline URL in the receipt, else in the card link; the PR `/checks` or MR `/pipelines` page; a commit's
  `/checks` or `/pipelines` page; the card's why page. A bare run id is never joined to a guessed repo (404 risk).
- The 🗂️ dashboard copy (mainblocker.json) keeps the ranked line
  `🚧 **<rank>.** <name> · <status> · ⛔ <N> jobs · ⏱️ <wait> → [CI run|running jobs|job|Card](<link>)`.
- The main blockers sit directly above ⚙️ Running, which sits above ✍️ Needs you (card mq-swap-running-and-stats, owner 2026-12-12, msg 1450000001463812096; before: card mq-stats-reorder / mq-main-blocker, owner msg 1450000000436207616):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000432013312
- One ranked list, one line shape (card blocker-list-format):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000452984832
- Heading + count, no explanatory blurb (card mq-blockers-heading):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000507510784
- A parked backlog blocker holds nothing (card mainblocker-backlog):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000448790528

### 12. `✍️ **Needs you** (N)` (lowest section)
```
✍️ [<title>](<dash?item=id>) · <age>[ · [Chat](<menu or message>)]   (cardless menu: plain `<title> · <age> · [Chat](<menu>)`)
[em][em]👉 1. <first step, 6 words max>[…][ · 🔓 unblocks <N> card(s)]
```
- Every item is an action block: no bars, no "YOUR ACTION" label (card needs-you-action-gate):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000218103808
- At the bottom, right above the dashboard link (card mq-needs-bottom):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000398458880
- Same items as the 🔔 Needs-you board: open owner menus plus cards with a live owner step; only the first step,
  cut to 6 words (`…` = more in the linked message). Menu rows have no 👉 line. Trading cards show their id (when the
  title carries money) and the step `Open the card and do the step it names.` (cards mq-needs-menus,
  needsyou-no-dead-links): https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000528482304

### 13. Foot
```
[zwsp]
━━━━━━━━━━━━━━━━━━━━
📋 **Master queue** · updated <t:NOW:t>
🗂️ [Dashboard](<dash>)
━━━━━━━━━━━━━━━━━━━━
```
- A blank line above the foot (owner 2026-10-24).
- The foot repeats the head's title line with the same updated time, so the top and the bottom both show
  "updated + Dashboard"; last page only (owner 2026-11-14, card mq-stats-reorder:
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000792723456).

### Empty board
```
━━━━━━━━━━━━━━━━━━━━
📋 **Master queue** · updated <t:NOW:t>
🗂️ [Dashboard](<dash>)
━━━━━━━━━━━━━━━━━━━━
———————————
✅ No jobs queued, running or finished in the last 12 h.
━━━━━━━━━━━━━━━━━━━━
📋 **Master queue** · updated <t:NOW:t>
🗂️ [Dashboard](<dash>)
━━━━━━━━━━━━━━━━━━━━
```
With a notice, blockers or autogrind: the notice lines, then the blocker section (a blank line, `🚧 **Blockers** (N)`,
the rule, the blocker lines; decision mq-blockers-heading, section 11) sit between the dashboard link and the
`———————————`; the 🤖, 🏁 and autogrind lines are not shown.
No dashboard URL: no dashboard lines, no `→ [list]` / `→ [running]` links, and no dashboard card title links.

## Buttons (message ending Running)

- Per-section toggles (owner 2026-12-01, card master-queue-collapsible-sections: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001245708288): every non-empty list section gets its own `▶️ Show all <section> (N)` / `◀️ Hide <section>` button directly underneath that section:
  - Queued (`mqqueued:show|hide`), Paused (`mqpaused:show|hide`), Needs Check (`mqcheck:show|hide`), Running (`mqrun:show|hide`), Blocked (`mqblocked:show|hide`), Main blockers (`mqblockers:show|hide`) — all collapsed to 1 summary line by default.
  - Needs you (`mqneeds:show|hide`) — open by default so owner actions stay visible, with a `◀️ Hide needs you` button on the last page.
- All section toggles are owner-only; clicks on an older moved board return an ephemeral notice. Master queue has no `⬅️ Prev` / `Next ➡️` buttons (`!status` keeps single-message pagination). Max 3 buttons per page (1 Discord ActionRow).
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001237319680
- `⏸️ Pause all` only while work runs; `▶️ Resume all` while paused (cards discord-pause-all, discord-pause-hide-idle):
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000272629760 ·
  https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000335544320
- `⏸️ Pause autogrind` / `▶️ Start autogrind`: the button names the ACTION; the board line shows the state. Owner
  2026-11-08: https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000562036736
## Known gaps (pinned as they render today; each has a follow-up card)

- A section title + `———————————` can end a message while its rows start the next one (golden, edge board:
  `🚧 **Blockers** (1)` + rule end message 1, its row starts message 2). Conflicts with "no blank gaps at page
  breaks" (https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000411041792). Card
  mq-orphan-section-title.
- Needs Check rows never show `Needs check 🔍` (section 6). Card mq-check-row-text.
