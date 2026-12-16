/**
 * Pure row builders, layout/pagination renderers, and message drop helpers for the Master queue board.
 *
 * Extracted from `src/masterqueue.ts`. All public symbols remain re-exported from `src/masterqueue.ts`.
 */
import { HOST_EMOJI } from "../mirror/hostlabel.ts";
import type { FinalJobState } from "../jobs/jobstate.ts";
import { UNKNOWN_MARK } from "../providers/provider.ts";
import { boardDelete } from "../channels/fmguard.ts";
import { LAST_ROUTED_PREFIX, ROUTED_ROW_PREFIX } from "../channels/fmclean.ts";
import { safeSubject } from "../router/router.ts";
import { WORKING_EMOJI } from "../config.ts";
import { channelMention, safeTitle } from "../format/mention.ts";
import { cardIdOf, traceTag, type TraceEntry } from "./unblocklinks.ts";
import { actionSteps, isTradingCard, itemLink, linkLabel, liveQ, needsYouEntries, needsYouGroup, type BoardChannel, type BoardMsg, type MenuRow } from "./needsyou.ts";
import { cutTitle, itemRow } from "./mqrow.ts";
import { edges, openRefs, parkedRefs } from "./blockers.ts";
import { fixMaskedLinks } from "../format/maskedlinks.ts";
import { maintButton } from "../ops/maintpause.ts";
import { autogrindButton } from "./autogrind.ts";
import { cardFutureDateGate, hasExplicitFutureUntil, isArmingCard, queueStatus } from "./queuestatus.ts";
import { blockerHead, blockerLines, GH_RUN, GL_PIPE, mainBlockers } from "./mainblocker.ts";
import { crownOn, isCrownItem } from "../ops/crownswitch.ts";
import {
  blockedSummaryLine, blockersSummaryLine, checkSummaryLine, COLLAPSED_META,
  needsSummaryLine, paginateRunningRows, pausedSummaryLine, queuedButtons,
  queuedSummaryLine, runningButtons, runningSummaryLine, sectionButtons,
  type MasterButtonDef, type MasterToggleMeta, type ToggleSection,
} from "./runningcollapse.ts";
import {
  age, asItems, CARD_STATE_ICON, cardItemUrl, cardLink, cardRef, cardStack,
  cutWords, DISCORD_MSG, firstSentence, GEAR_TOKEN, jobChannelUrl, jobHost,
  jobPlace, KEEP_FINISHED_MS, MASTER_HEAD, nowLine, num, prUrl, receiptBlockers,
  receiptReason, RULE, SUB, whyLink,
  type DoneJob, type FinishedView, type FmCard, type LiveJob, type Receipt,
  type Resolvers, type Row, type RowState,
} from "./masterqueue-types.ts";
import { botCounts, downUnits, type DownUnit } from "./masterqueue-store.ts";

const NEEDS_WHERE = { waiting: "your action", open: "your answer to a question", blocked: "your step" } as const;
const STOP_NOTE_RE = /⏹️ ?(?:Stopped|Paused)|⏸️ ?frozen|stopped by (?:the )?owner/i;
const UNIT_JOB_RE = /\.(?:service|timer)$|^remotevps:/i;
const RECEIPT_SLACK_MS = 120_000; // matches fm-autoclear RECEIPT_SLACK_S = 120
const RECEIPT_NOTE_RE = /^🧾 Receipt (?:done|failed|blocked)\b/i;

/**
 * Owner 2026-10-24: ✍️ Needs you on the board (owner 2026-11-03: at the bottom). Card mq-needs-menus: the SAME items as the 🔔 Needs-you board
 * (src/needsyou.ts needsYouEntries): open question menus plus waiting/open/blocked-on-you cards. A card whose q is a
 * menu shows once. The "Waiting on bots / Blocker unclear" summaries stay off this board.
 */
export function needsRows(cards: FmCard[], now: number, dash: string, menus: MenuRow[] = [], crown = crownOn()): Row[] {
  // Crown OFF (owner 2026-11-08, card crown-all-off): no Crown cards in Needs you.
  // Filter the entries, not the input: blocker roots stay computed from every card.
  const entries = needsYouEntries(asItems(cards), menus).filter((e) => crown || e.kind === "menu" || !isCrownItem(e.item));
  return entries.map((e): Row => {
    if (e.kind === "menu") {
      const linked = cards.find((x) => (e.menu.card && x.id === e.menu.card) || (e.menu.link && x.q === e.menu.link) || x.id === e.menu.key);
      const arming = linked ? isArmingCard(linked) : isArmingCard({ id: e.menu.key, t: e.menu.label });
      return { key: `menu:${e.menu.key}`, title: e.menu.label, link: e.menu.link, where: "your pick in a question menu", steps: [], ...(arming ? { arming: true } : {}), state: "needs", at: e.menu.createdAt, ...(linked && dash ? { card: cardItemUrl(linked.id, dash) } : {}) };
    }
    const c = e.item;
    const trading = isTradingCard(c);
    const title = trading ? safeSubject(c.t, c.id) : (c.t ?? c.id);
    const where = e.unblocks ? `${NEEDS_WHERE[e.group]} (unblocks ${e.unblocks} card${e.unblocks === 1 ? "" : "s"})` : NEEDS_WHERE[e.group];
    const steps = trading ? ["Open the card and do the step it names."] : actionSteps(c.action ?? "");
    const arming = isArmingCard(c);
    return { key: `need:${c.id}`, title, link: itemLink(c, dash) || undefined, where, steps, ...(e.unblocks ? { unblocks: e.unblocks } : {}), ...(arming ? { arming: true } : {}), state: "needs", at: c.cts || now, ...(dash ? { card: cardItemUrl(c.id, dash) } : {}) };
  });
}

/**
 * Card rows: cards with a `job` field, plus active blocked/paused cards. Finished (`done` / `failed`) rows expire
 * after 12 h (`KEEP_FINISHED_MS`), while active blocked cards (`s: "blocked"` not already in `✍️ Needs you`, or
 * `s: "partial"` with an active blocked receipt, open blocker, or future time gate) stay visible in `⛔ Blocked`
 * until they are unblocked, restarted, paused, moved to backlog, or done.
 * Card mq-blocked-reason-full: the reason is its first sentence (≤ 100 chars, cut at a word) plus a "why" link to the
 * worker receipt (when a receipt exists; otherwise falls back to the card note / timestamp). A card blocked by other
 * cards (blockedBy) shows "waits for <title> (<state>)"; when every blocker card is done and no future time gate
 * holds, the row is 🔧 "blocker done; needs a check" (fm-autoclear R15 flags the card too).
 */
/**
 * Card answered-menu-clears-block (owner 2026-11-05): `answered` = menu message ids the owner already answered
 * (needsyou.ts answeredMenuIds). A blocked card whose question is answered, or that the owner answered after the
 * blocked receipt (`queued` newer than the receipt), is a 🔧 "▶️ Restarting with your answer" row without a question link.
 */
export function cardRows(cards: FmCard[], receipts: Map<string, Receipt>, now: number, dash: string, res?: Resolvers, answered: Map<string, string> = new Map(), skipped?: Map<string, string>, needsCardIds?: Set<string>): Row[] {
  const rows: Row[] = [];
  const byId = new Map(cards.map((c) => [c.id, c]));
  // Blockers resolve like the dashboard and fm-audit (src/blockers.ts): id or title, reverse `blocks` edges, a
  // passed time gate counts as cleared.
  const items = asItems(cards);
  const itemById = new Map(items.map((i) => [i.id, i]));
  const blockEdges = edges(items);
  // Owner 2026-10-24 ("are these not the same thing?"): cards that share one job session show it once.
  const sessionOwner = new Map<string, string>();
  for (const c of cards) {
    if (!c.id) continue;
    const r = receipts.get(c.id);
    const rAt = num(r?.tsMs);
    // partial only: fm-spawn's queue sets a re-queued card to planned, and an old reason must not show there.
    // Card pause-resume-emergency (owner 2026-11-07 21:43: "moved into a paused list in the master queue once they
    // have been confirmed to be paused"): `fm set <id> paused` (Pause all) makes the card partial with a
    // "⏹️ Paused: …" note and removes its job. It gets a ⏸️ Paused row until ▶️ Resume all restores it. The pause note
    // is newer than any earlier receipt, so it wins over a blocked or failed receipt (review finding).
    const pausedCard = c.s === "partial" && /^⏹️ Paused:/.test(String(c.n ?? "").trim());
    // Card sweep-cap-handoff (owner 2026-11-15): ⛔ Blocked membership follows the card's blocker edges, not an old
    // receipt. A blocked receipt that named blocker cards holds the card only while the card still has blocker edges
    // (open → Blocked, all done → ▶️ Restarting: blockers done) or a parked mark. When the sweep or the overseer cleared those edges the
    // card is no longer blocked (vertex-status-remove-unknown-enums sat under Blocked for 2 h after its unblock). A
    // blocked receipt that named no card (CI wait, outside service) keeps its reason row (owner 2026-11-01).
    const blockers = blockEdges.get(c.id) ?? [];
    // Card mainblocker-backlog (owner 2026-11-05): a parked (backlog, not a gate) blocker holds nothing; the row only
    // names it ("🗃️ parked: <id>") and never says "blocker done".
    const item = itemById.get(c.id) ?? { id: c.id };
    const parkedIds = parkedRefs(item, itemById, blockEdges);
    const open = openRefs(item, itemById, now, blockEdges);
    // Named blocker cards (id or title, as edges() resolves refs), minus refs fm-autoclear dropped when it copied the
    // receipt (note mark "[dropped receipt blockedBy: …]"): those never became an edge, so no edge "was cleared".
    // fm-autoclear writes "[dropped receipt blockedBy: <ref> (<reason>), …]", cut at 300 chars (the "]" may be gone).
    const dropMark = [...String(c.n ?? "").matchAll(/\[dropped receipt blockedBy: ([^\]]*)(?:\]|$)/g)].map((m) => `, ${m[1]!.toLowerCase()}`).join("");
    const namedCards = receiptBlockers(r).filter((ref) => !dropMark.includes(`, ${ref.toLowerCase()} (`)).map((ref) => cardRef(ref, itemById)).filter((id): id is string => !!id && id !== c.id);
    const edgesGone = namedCards.length > 0 && blockers.length === 0 && parkedIds.length === 0;
    const hasBlockedReceipt = r?.result === "blocked" && !edgesGone;
    // Exclude s: "blocked" cards already surfaced in ✍️ Needs you so a card never duplicates across Needs you and Blocked.
    const inNeedsYou = c.s === "blocked" && (needsYouGroup(item) !== null || Boolean(needsCardIds?.has(c.id)));
    // Card master-queue-calendar-emoji: detect active future-date holds across card.until, receipt.until, [waits until ...], and note/title dates.
    const dateGate = cardFutureDateGate(c, now, hasBlockedReceipt ? { receiptUntil: r?.until, receiptSummary: r?.summary } : undefined);
    // Active blocked cards never expire after KEEP_FINISHED_MS (12 h is strictly for finished done/failed rows).
    // For partial cards, gate on !c.job (a live job supersedes a stale blocked receipt) and match Dashboard rules:
    // open blockers always hold (even after queued), while receipt-less time-gate promotion uses explicit until/[waits until].
    const blocked = !pausedCard && !inNeedsYou && (
      c.s === "blocked"
      || (c.s === "partial" && !c.job && (hasBlockedReceipt || open.length > 0 || (!num(c.queued) && hasExplicitFutureUntil(c, now))))
    );
    if (inNeedsYou || (!c.job && !blocked && !pausedCard)) continue;
    const job = c.job ?? "";
    const trading = isTradingCard(c);
    // Trading cards: subject, or the id when the title carries money, sizes or account data (owner 2026-10-30).
    const title = trading ? safeSubject(c.t, c.id) : (c.t ?? c.id);
    const jobTags = (Array.isArray(job) ? job : String(job).split(",")).map((x) => String(x ?? "").trim()).filter(Boolean);
    const first0 = jobTags[0] ?? "";
    const paneTags = jobTags.filter((t) => !UNIT_JOB_RE.test(t));
    const panePlaces = paneTags.map((t) => res?.job?.(t));
    // Keep first-tag place for running rows (golden fixture "Two places, first shown"); promoted planned/partial rows use the live working pane.
    const place = first0 ? res?.job?.(first0) : undefined;
    const session = place?.session; // only live Herdr sessions are grouped
    // Only cards that get a job row may own or share a session (blocked/waiting cards are not listed here).
    const listed = c.s === "running" || c.s === "partial" || c.s === "planned";
    // Owner 2026-11-02: rows that share a session show the same place link as the first row, not "same session as …".
    const sharedWith = session && listed ? sessionOwner.get(session) : undefined;
    if (session && listed && !sharedWith) sessionOwner.set(session, jobPlace(job, res));
    const qUrl = c.q ?? "";
    const qMid = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/(\d+)$/.exec(qUrl)?.[1];
    // Card ux-owner-row-action (owner 2026-11-13): only an open menu (buttons) makes the row point at the owner.
    const qLive = qMid !== undefined && liveQ(qUrl);
    // Card zero-idle-pickup: a card that still waits for an open blocker is not restarted (fm-autogrind skips it), so
    // its row keeps the ⛔ blocker text even after the owner answered. A card whose blockedBy is done while an active
    // future dateGate still holds remains ⛔ Blocked (aligning Master Queue and Dashboard counts).
    const pickup = blocked && !open.length && ((qMid !== undefined && answered.has(qMid)) || num(c.queued) > rAt);
    const cleared = blocked && (pickup || (!dateGate && blockers.length > 0 && !open.length && !parkedIds.length));
    const waitsFor = open.slice(0, 2).map((id) => {
      const b = byId.get(id);
      const t = !b ? id : isTradingCard(b) ? safeSubject(b.t, b.id) : linkLabel(safeTitle(b.t ?? b.id, b.id, b.id)); // no markdown or pings from titles
      // Owner 2026-11-07: the blocker title is the link (same link as its Running row); its state is an icon, not "(running)".
      const icon = b?.s === "running" ? GEAR_TOKEN : (CARD_STATE_ICON[b?.s ?? ""] ?? "❔");
      const link = b ? cardLink(b, dash) : undefined;
      const label = cutWords(t, 40);
      return `${icon} ${link ? `[${label}](<${link}>)` : label}`;
    });
    const rawReason = hasBlockedReceipt && r?.summary
      ? r.summary
      : c.n ? String(c.n).replace(/^⛔\s*/, "") : undefined;
    const reason = firstSentence(receiptReason(rawReason));
    // Card zero-idle-pickup: fm-autogrind restarts a cleared card on its next run, unless an `until` time gate holds it
    // (e.g. a PR guard run cap); then the row names that time instead of promising a restart now.
    const untilMs = dateGate?.ms ?? 0;
    const later = untilMs > now ? ` after <t:${Math.floor(untilMs / 1000)}:f>` : "";
    const where = !blocked
      ? (sharedWith ?? jobPlace(job, res))
      : pickup
        ? `▶️ Restarting with your answer${later}`
        : cleared
          ? "▶️ Restarting: blockers done"
          : open.length
            ? `⛔ ${waitsFor.join(", ")}${open.length > 2 ? ` +${open.length - 2} more` : ""}`
            : parkedIds.length
              ? `🗃️ parked: ${parkedIds.slice(0, 3).map((id) => cutWords(id, 40)).join(", ")}${parkedIds.length > 3 ? ` +${parkedIds.length - 3} more` : ""}`
              : `⛔ ${trading ? safeSubject(reason, "blocked") : reason}`;
    // The why link opens the card's receipt (receipts/<file>, the exact text that the row cuts; the card note may have
    // changed since) in the dashboard's 🧾 Why panel, not as raw JSON (owner 2026-11-03, card why-link-dashboard;
    // deeplink-contract.md ?why= ?receipt=). The file name is kept: it may differ from the card id.
    const why = blocked && dash && hasBlockedReceipt && r ? { why: whyLink(dash, c.id, r.file ?? `${c.id}.json`) } : {};
    // Owner 2026-11-05: a card blocked on an unanswered owner question links that question directly (open menus only).
    const question = blocked && !cleared && qLive ? { question: qUrl } : {};
    const chip = blocked && !cleared ? { chip: reasonChip({ open, texts: [hasBlockedReceipt ? r?.summary : undefined, c.l], prUrl: prUrl(c.l) ?? (hasBlockedReceipt ? prUrl(r?.summary) : undefined), byId, dash, parked: parkedIds.length > 0, qUrl: qLive ? qUrl : "", why: why.why, reason, ...(dateGate ? { untilLabel: dateGate.chipLabel } : {}) }) } : {};
    const base = { key: `card:${c.id}`, title, link: jobChannelUrl(c, res) ?? (c.src && DISCORD_MSG.test(c.src) ? c.src : undefined) /* card mq-unified-rows: name -> job channel, else source message */, ...(dash ? { card: cardItemUrl(c.id, dash) } : {}), ...(res?.guild ? { guild: res.guild } : {}), where, ...why, ...question, ...chip, ...stackOf(cardStack(c, res), res) };
    // Owner 2026-10-24: background services and scheduled jobs are not queue jobs; they get their own section.
    const first = first0;
    const unitTag = jobTags.find((t) => UNIT_JOB_RE.test(t));
    // Never treat `idle` as stale (masterqueue-types.ts: working OMP panes report idle between turns).
    // Stale only when every non-unit pane tag is gone/done/blocked (or no pane tags remain).
    const jobStale = paneTags.length === 0
      || panePlaces.every((p) => Boolean(p?.gone || p?.agent === "done" || p?.agent === "blocked"));
    if (UNIT_JOB_RE.test(first) || (unitTag && jobStale)) {
      // Title = the bot's own name; the card it belongs to goes on the second line.
      const chosenUnit = UNIT_JOB_RE.test(first) ? first : unitTag!;
      const bot = chosenUnit.replace(/^remotevps:/, "RemoteVPS ").replace(/\.(service|timer)$/, "");
      if (c.s !== "done") rows.push({ ...base, title: bot, where: `Card: ${title}`, state: "bot", at: num(c.cts) || now });
      continue;
    }
    const cAt = num(c.cts);
    const stoppedCard = STOP_NOTE_RE.test(String(c.n ?? ""));
    // Account for R11 stamping c.cts seconds after rAt (mirrors fm-autoclear RECEIPT_SLACK_S = 120).
    const receiptEnded = Boolean(
      r && rAt > 0 && (rAt >= cAt - RECEIPT_SLACK_MS || RECEIPT_NOTE_RE.test(String(c.n ?? "").trim())),
    );
    const liveWorkingPane = !stoppedCard && !receiptEnded && panePlaces.some((p) => p?.agent === "working");
    // Card fix-queued-already-running-limbo: never show a genuinely live working job under ⏳ Queued.
    if (c.s === "running" || ((c.s === "planned" || c.s === "partial") && !pausedCard && !blocked && liveWorkingPane)) {
      // Card job-title-follows-answer: what the job does now, and whether its pane works or waits on the owner.
      const nowText = nowLine(c);
      // The card's q only while that menu is unanswered (a running card keeps q after the answer).
      const qOpen = qMid !== undefined && !answered.has(qMid) ? { ownerQ: qUrl } : {};
      const runPlace = c.s === "running" ? place : (panePlaces.find((p) => p?.agent === "working") ?? place);
      rows.push({ ...base, state: "running", at: cAt || now, ...(nowText ? { now: nowText } : {}), ...(runPlace?.agent ? { agent: runPlace.agent } : {}), ...(runPlace?.host ? { host: runPlace.host } : {}), ...(runPlace?.mark ? { mark: runPlace.mark } : {}), ...(runPlace?.bees ? { bees: runPlace.bees } : {}), ...(runPlace?.think ? { think: runPlace.think } : {}), ...(runPlace?.fast ? { fast: true } : {}), ...qOpen });
    } else if (c.s === "partial" || c.s === "planned" || c.s === "blocked") {
      if (pausedCard) rows.push({ ...base, where: "⏸️ stopped by Pause all · ▶️ Resume all continues it", ...(dateGate ? { timeGate: true } : {}), state: "paused", at: cAt || now });
      else if (c.s !== "blocked" && r?.result === "failed" && now - rAt < KEEP_FINISHED_MS) rows.push({ ...base, state: "failed", at: rAt });
      else if (blocked) rows.push({ ...base, ...(dateGate ? { timeGate: true } : {}), state: cleared ? "check" : "blocked", at: (hasBlockedReceipt ? rAt : 0) || cAt || now });
      else {
        const rawSkip = skipped?.get(c.id);
        const suppressedAlreadyRunning = jobStale && /already (?:has a job|running)/i.test(String(rawSkip ?? ""));
        const qs = queueStatus(c, rawSkip, now, { jobStale });
        const qWhere = qs.icon !== "⏳" ? `${qs.icon} ${qs.label}` : (suppressedAlreadyRunning ? "⏳ queued" : base.where);
        rows.push({ ...base, where: qWhere, queueIcon: qs.icon, ...(qs.arming ? { arming: true } : {}), state: "queued", at: cAt || now });
      }
    } else if (c.s === "done") {
      const at = rAt || cAt;
      if (at && now - at < KEEP_FINISHED_MS) rows.push({ ...base, state: r?.result === "failed" ? "failed" : "done", at });
    }
  }
  return rows;
}

function stackOf(stack: string | undefined, res?: Resolvers): Pick<Row, "stack" | "stackChannel" | "stackUrl"> {
  if (!stack) return {};
  const ch = res?.stackChannel?.(stack);
  // Owner 2026-10-26 (no-unknown-channel): keep only a stack thread id that resolves; a dead id is dropped here.
  const ok = ch && channelMention(ch, "") !== "";
  const url = ok ? undefined : res?.stackUrl?.(stack);
  return { stack, ...(ok ? { stackChannel: ch } : {}), ...(url ? { stackUrl: url } : {}) };
}

/** A commit page: GitHub `/commit/<sha>` or GitLab `/-/commit/<sha>`. */
const COMMIT_URL = /https?:\/\/[^\s<>()[\],;`"']+?\/(?:-\/)?commit\/[0-9a-f]{7,40}/;

/**
 * The link of a "⏳ CI" chip (card mq-ci-chip-link, owner 2026-11-25 msg 1450000001082130432: the chip always opens
 * the CI process; plan docs/mq-ci-chip-link/plan.md). First match wins:
 *   1. a run/pipeline URL in the receipt summary, else in the card link (`texts` in that order);
 *   2. the PR checks page (GitHub) / MR pipelines page (GitLab): always the head commit's current CI;
 *   3. a commit's checks (GitHub) / pipelines (GitLab) page;
 *   4. the card's why page (undefined without a dashboard).
 * A bare "run <id>" in text is never joined to the PR's repo: the run can belong to another repo (an upstream run
 * named on a fork's card), and that guessed page is a 404 (decided 2026-11-25, job channel msg 1450000001094713344).
 */
export function ciChipUrl(o: { texts: unknown[]; prUrl?: string; why?: string }): string | undefined {
  const texts = o.texts.map((t) => String(t ?? ""));
  for (const t of texts) {
    // The earlier of the two kinds in the text wins.
    const hits = [GH_RUN.exec(t), GL_PIPE.exec(t)].filter((m) => m !== null).sort((a, b) => a.index - b.index);
    if (hits[0]) return hits[0][0];
  }
  if (o.prUrl) return `${o.prUrl}/${o.prUrl.includes("/-/merge_requests/") ? "pipelines" : "checks"}`;
  const commit = texts.map((t) => COMMIT_URL.exec(t)?.[0]).find(Boolean);
  if (commit) return `${commit}/${commit.includes("/-/commit/") ? "pipelines" : "checks"}`;
  return o.why;
}

/**
 * One "why" emoji + a ≤4-word reason chip for a Blocked row, linked to the blocker (owner 2026-11-07, card
 * mq-blocked-compact: no free-text note in the queue; the full note stays on the card/dashboard).
 */
export function reasonChip(o: { texts?: unknown[]; prUrl?: string; open: string[]; byId: Map<string, FmCard>; dash: string; parked: boolean; qUrl: string; why?: string; reason: string; untilLabel?: string }): string {
  const ln = (label: string, url?: string) => (url ? `[${label}](<${url}>)` : label);
  if (o.open.length) {
    const b = o.byId.get(o.open[0]!);
    const more = o.open.length > 1 ? ` +${o.open.length - 1}` : "";
    // Link audit 2026-11-15 (owner msg 1450000000834666496): a card-id label opens that card's page, not a message.
    return `⏳ ${ln(cutWords(o.open[0]!, 14), b ? cardItemUrl(b.id, o.dash) : undefined)}${more}`;
  }
  if (o.qUrl) return `🙋 ${ln("you", o.qUrl)}`;
  if (o.parked) return `🗃️ parked`;
  if (o.untilLabel) return `📅 ${ln(`until ${o.untilLabel}`, o.why)}`;
  const r = o.reason.toLowerCase();
  const [e, w] = /\b(ci|pipeline|checks?)\b/.test(r) ? ["⏳", "CI"]
    // Card ux-owner-row-action (owner 2026-11-13): "🙋 you" only with an open menu (qUrl above); a reason that merely
    // mentions the owner or a key/login, with no menu to answer, is not shown as on-owner.
    : /\b(pr|mr|merge|review)\b/.test(r) ? ["🔀", "PR"]
    : /\b(deploy|restart|service)\b/.test(r) ? ["🚀", "deploy"]
    : ["⛔", "blocked"];
  // "CI" opens the CI process (ciChipUrl; card mq-ci-chip-link replaces the 2026-11-15 run-URL-only rule);
  // "deploy"/"blocked" open the card's why page (the full receipt reason).
  if (w === "CI") return `${e} ${ln(w, ciChipUrl({ texts: o.texts ?? [], ...(o.prUrl ? { prUrl: o.prUrl } : {}), ...(o.why ? { why: o.why } : {}) }))}`;
  return `${e} ${ln(w, w === "PR" ? o.prUrl : o.why)}`;
}

/**
 * Card flow-unblock-engine (owner addendum 2026-11-26): ⛔ Blocked rows get their trace link; Running rows get one only
 * when other cards wait for them ("Blocking": `⛓️ N` + link). Rows without a card or without a trace stay as they are.
 */
export function withTraces(rows: Row[], traces: Map<string, TraceEntry>): Row[] {
  if (!traces.size) return rows;
  return rows.map((r) => {
    const e = traces.get(cardIdOf(r.card) ?? "");
    if (!e) return r;
    // Owner 2026-11-26 (https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001136656384): a
    // 🧹 needs-check row links its trace too, so a "clears at <time>" line has its why one tap away.
    if (r.state === "blocked" || r.state === "check") return { ...r, trace: traceTag(e) };
    const n = e.blocks?.length ?? 0;
    return r.state === "running" && n ? { ...r, trace: `⛓️ ${n} ${traceTag(e)}` } : r;
  });
}

export function botRows(live: LiveJob[], done: DoneJob[], now: number, res?: Resolvers, cards: FmCard[] = [], dash = ""): Row[] {
  // Owner 2026-11-07 (card mq-card-link-all): a bot job whose channel is an open card's job pane links that card.
  // Open cards win; a Finished job may belong to a card that has just gone done, so done cards are the fallback.
  const byChannel = new Map<string, string>();
  if (dash && res?.job) for (const c of [...cards.filter((c) => c.s !== "done"), ...cards.filter((c) => c.s === "done")]) {
    for (const job of [c.job ?? []].flat()) { const ch = res.job(job)?.channelId; if (ch && !byChannel.has(ch)) byChannel.set(ch, c.id); }
  }
  const cardOf = (j: { channelId: string }) => { const id = byChannel.get(j.channelId); return id ? { card: cardItemUrl(id, dash) } : {}; };
  // Bot runs execute inside this bot process, which runs on omarchy-rig (card mq-running-where).
  const rows: Row[] = live.map((j) => ({ key: `job:${j.id}`, ...cardOf(j), ...(res?.guild ? { guild: res.guild } : {}), title: j.title, ...(j.link ? { link: j.link } : {}), where: j.channelId ? channelMention(j.channelId, "💬 a closed channel") : "💬 no channel recorded", state: j.state, at: j.since, ...(j.state === "running" ? { host: "rig" as const } : {}), ...stackOf(j.stack, res) }));
  const liveIds = new Set(live.map((j) => j.id));
  // Owner 2026-11-07 (card heal-failed-finished): a failed or stopped job is never left idle in Finished. When a
  // later job ran in the same channel (still live, or finished ok), that later job healed it, so the row drops.
  const healed = healedJobs(live, done);
  for (const d of done) {
    if (liveIds.has(d.id) || now - d.at >= KEEP_FINISHED_MS || healed.has(d.id)) continue;
    rows.push({ key: `job:${d.id}`, ...cardOf(d), ...(res?.guild ? { guild: res.guild } : {}), title: d.title, ...(d.link ? { link: d.link } : {}), where: d.channelId ? channelMention(d.channelId, "💬 a closed channel") : "💬 no channel recorded", state: d.state, at: d.at, ...stackOf(d.stack, res) });
  }
  return rows;
}

/**
 * Failed/stopped job ids that a later job healed. A stopped job: any later job in the same channel (live now, or
 * finished ok after it) took over. A failed job with a link: only a later run of the SAME message (same link: the
 * auto retry or 🔁 retry), so an unrelated message in a busy channel never hides a real failure. A failed job
 * without a link (automatic continue, card autocontinue-fable-429): any later job in the same channel heals it.
 */
export function healedJobs(live: Pick<LiveJob, "id" | "channelId" | "link">[], done: Pick<DoneJob, "id" | "channelId" | "state" | "at" | "link">[]): Set<number> {
  const out = new Set<number>();
  for (const d of done) {
    if (d.state === "done" || !d.channelId) continue;
    const anyLater = d.state === "stopped" || !d.link;
    const same = (o: { channelId?: string; link?: string }) => o.channelId === d.channelId && (anyLater || o.link === d.link);
    const later = live.some((j) => same(j) && j.id > d.id) || done.some((o) => same(o) && o.state === "done" && o.id > d.id && o.at >= d.at);
    if (later) out.add(d.id);
  }
  return out;
}


const ICON: Record<RowState, string> = { queued: "⏳", running: "⚙️", done: "✅", failed: "❌", stopped: "🛑", blocked: "⛔", check: "✅", bot: "🤖", needs: "✍️", paused: "⏸️" };
export const TITLE_MAX = 26;
const FINISHED: Partial<Record<RowState, true>> = { done: true, failed: true, stopped: true, blocked: true, check: true };

/** Prefix a bullet with an emoji unless it already starts with one. */
export function lead(s: string, emoji: string): string {
  return !s || /^(\p{Extended_Pictographic}|\u2060GEAR)/u.test(s) ? s : `${emoji} ${s}`;
}

/** Card mq-unified-rows (owner 2026-11-26): every section renders through the shared itemRow (src/mqrow.ts). */
/** Longest label of a channel link in a row bullet (owner 2026-11-26, msg 1450000001170210816). */
export const CHANNEL_LABEL_MAX = 22;

export function rowLine(r: Row, now: number, n?: number, gear = "⚙️", dash = ""): string {
  const label = linkLabel(safeTitle(r.title, r.key.replace(/^[a-z]+:/, ""), r.key));
  const cardUrl = r.card ?? (dash && /^(?:card|need):(.+)$/.test(r.key) ? cardItemUrl(r.key.replace(/^(?:card|need):/, ""), dash) : undefined);
  const base = { title: label, ...(r.link ? { link: r.link } : {}), ...(cardUrl ? { cardUrl } : {}), ...(n !== undefined ? { n } : {}) };
  // Owner 2026-10-25 (needs-you-action-gate): a Needs-you row carries its steps; the title opens the action.
  if (r.state === "needs") {
    const steps = (r.steps ?? []).map((x, i) => `${i + 1}. ${x}`).join(" ");
    return itemRow({ ...base, icon: r.arming ? "✍️🛡️" : ICON.needs, when: age(now - r.at), bullets: [steps ? `👉 ${steps}` : "", r.unblocks ? `🔓 unblocks ${r.unblocks} card${r.unblocks === 1 ? "" : "s"}` : ""] });
  }
  const when = r.state === "bot" ? `on ${age(now - r.at)}` : r.state === "blocked" || r.state === "check" || r.state === "paused" ? age(now - r.at) /* owner 2026-11-07: waiting time, like Running */ : FINISHED[r.state] ? `<t:${Math.floor(r.at / 1000)}:t>` : r.state === "running" || (r.state === "queued" && r.queueIcon && r.queueIcon !== "⏳") ? age(now - r.at) : `⏳ ${age(now - r.at)}`; // owner 2026-10-24: emoji instead of the word "waiting"
  // A blocked row carries one why chip (card mq-blocked-compact) + trace; a check row its check text.
  // Owner 2026-11-26 (msg 1450000001170210816): a native <#id> mention shows the full channel name and wraps on the
  // phone; with the guild known it becomes a short masked link (label ≤ CHANNEL_LABEL_MAX).
  const chan = (s: string, label: string) => (r.guild ? s.replace(/<#(\d+)>/g, (_m, id: string) => `[${label}](<https://discord.com/channels/${r.guild}/${id}>)`) : s);
  const fix = (s: string) => chan(s.replaceAll(GEAR_TOKEN, gear), "job channel");
  const whereText = r.state === "blocked" || r.state === "check" ? (r.where.includes("](<") ? r.where : cutWords(r.where, 100)) : r.where.length > 60 ? `${r.where.slice(0, 59)}…` : r.where;
  const where = lead(fix(whereText), /^<#/.test(whereText) ? "💬" : "📝");
  const question = r.question ? `❓ [question](<${r.question}>)` : "";
  const trace = r.trace ?? "";
  // Owner 2026-10-24/2026-11-03: every job shows its stack, as a link to a DIFFERENT channel (not twice).
  const stackRef = r.stackChannel ? channelMention(r.stackChannel, "") : "";
  const stackShown = stackRef ? `🧭 ${chan(stackRef, cutTitle(`${r.stack ?? "job"} stack`, CHANNEL_LABEL_MAX))}` : r.stack ? (r.stackUrl ? `🧭 [${cutTitle(`${r.stack} stack`, CHANNEL_LABEL_MAX)}](<${r.stackUrl}>)` : `🧭 ${r.stack} stack`) : "";
  const stack = !stackShown || r.where === stackRef ? "" : stackShown;
  if (r.state === "check") return itemRow({ ...base, icon: r.timeGate ? "✅📅" : ICON.check, when, bullets: [where, trace] });
  if (r.state === "blocked") return itemRow({ ...base, icon: r.timeGate ? "⛔📅" : ICON.blocked, when, bullets: r.chip ? [stack, lead(fix(r.chip), "📝"), trace] : [stack, where, question] });
  if (r.state === "bot") return itemRow({ ...base, icon: ICON.bot, when, bullets: [where] });
  // Card board-row-emoji-polish / provider-logo-emoji / mq-running-where: gear, lane, maker, thinking, fast, bees.
  const icon = r.state === "running"
    ? `${gear}${r.host ? HOST_EMOJI[r.host] : ""}${r.mark ?? UNKNOWN_MARK}${r.think ?? ""}${r.fast ? "⚡" : ""}${r.bees ? `🐝${r.bees > 1 ? r.bees : ""}` : ""}`
    : r.state === "queued" && r.queueIcon
      ? r.queueIcon
      : r.state === "paused" && r.timeGate
        ? "⏸️📅"
        : ICON[r.state];
  return itemRow({ ...base, icon, when, bullets: [stack, where, r.state === "running" ? trace : ""] });
}

/** Board text (≤ limit chars): Running, Queued, Finished (12 h, newest first). Rows that do not fit are counted. */
/**
 * Board text (≤ limit chars): Running, Queued, Finished (12 h, newest first). Each section gets a share of the
 * space (Running 55 %, Queued 20 %, the rest Finished; unused space moves on), so no section is crowded out.
 * Rows that do not fit are counted per section ("+N more on the dashboard").
 */
export { RULE, SUB };
/** Owner 2026-10-23: same style as the ⏳ Queue box (━ bars around the board, ——— under each section title, animated gear). */
/** Counts written by ~/.local/bin/bots-page (every 10 min). */

export function botsLine(c: { running: number; scheduled: number; down: number } | null, down: DownUnit[] | null, dash: string, linked: number, needIds?: Set<string>): string {
  const n = Math.max(down?.length ?? 0, c?.down ?? 0);
  let s = c ? `${c.running} running · ${c.scheduled} scheduled` : `${linked} linked to cards`;
  if (!n) return s;
  s += ` · ⚠️ ${n} down`;
  if (!down) return s;
  // Owner 2026-11-08 (card needs-you-state-e2e, msg 1450000000570425344): "needs you" only when the card is in the
  // board's ✍️ Needs you list (a live menu/Approve to act on). The harness says "needs you" from its own phase even
  // when the menu was already answered or never posted; that row is a 🔧 needs a check (ours), not the owner's.
  const states = down.map((u) => (u.state === "needs you" && needIds && !needIds.has(u.card) ? "check" : u.state));
  const by = (x: DownUnit["state"] | "check") => states.filter((s) => s === x).length;
  const parts = [["🩹", "healing"], ["✍️", "needs you"], ["⛔", "blocked"], ["🔧", "check"]] as const;
  const what = parts.flatMap(([e, x]) => (by(x) ? [`${e} ${by(x)} ${x === "check" ? "needs a check" : x}`] : [])).join(" · ");
  const untracked = n - down.length ? `${what ? " · " : ""}${n - down.length} without a card` : "";
  return `${s} (${what && dash ? `[${what}](<${dash}?tag=unit-down>)` : what}${untracked})`;
}
// Owner 2026-11-03: no "(continued)" title on later pages; an invisible mark (U+2063) still lets the bot find its own pages.
export const MASTER_CONT = "\u2063";
/**
 * Board pages (each ≤ limit chars). Owner 2026-10-24: every row is shown, no "+N more"; a long board continues in
 * more messages. Sections: Running, Queued, Blocked (receipt reason), Finished (12 h), then 🤖 Bots and scheduled jobs.
 */
/** Owner 2026-11-13: how much work is left. Owner 2026-11-14 (msg 1450000000763363328): planned and backlog on
 *  their own lines, in the same "**Name:**" format as the other summary lines. */
export function leftLine(cards: FmCard[], dash: string): string {
  const planned = cards.filter((c) => c.s === "planned").length;
  const backlog = cards.filter((c) => c.s === "backlog").length;
  // Card mq-header-deeplinks (owner 2026-11-14): each line opens its own filtered dashboard view.
  const list = (tab: string) => (dash ? ` → [list](<${dash}?tab=${tab}>)` : "");
  return `📋 **Planned:** ${planned}${list("planned")}\n🗃️ **Backlog:** ${backlog}${list("backlog")}`;
}

/** Pre-built collapsible section rows (oldest-first) for layoutMaster. */
type SectionPlan = {
  queuedCount: number;
  queuedRows: string[];
  pausedCount: number;
  pausedRows: string[];
  checkCount: number;
  checkRows: string[];
  runningCount: number;
  runRows: string[];
  blockedCount: number;
  blockedRows: string[];
  blockersCount: number;
  blockersRows: string[];
  needsCount: number;
  needsRows: string[];
};

export type RenderMasterOpts = {
  /** Running rows shown (default false: one summary line with counts per stack and host). */
  runningExpanded?: boolean;
  /** Queued rows shown (default false: one summary line with counts per stack). */
  queuedExpanded?: boolean;
  /** Paused rows shown (default false: one summary line with counts per stack). */
  pausedExpanded?: boolean;
  /** Needs Check rows shown (default false: one summary line with counts per stack). */
  checkExpanded?: boolean;
  /** Blocked rows shown (default false: one summary line with counts per stack). */
  blockedExpanded?: boolean;
  /** Main blockers rows shown (default false: one summary line with active blocker count). */
  blockersExpanded?: boolean;
  /** Needs you rows shown (default true so owner actions stay visible, while still collapsible). */
  needsExpanded?: boolean;
  /** Stack emoji for the collapsed summary lines (main.ts: the stack catalog). */
  stackEmoji?: (stack: string) => string | undefined;
};
export type MasterRenderResult = {
  pages: string[];
  meta: MasterToggleMeta;
  /** Collapsible section ending on page i (whose Show/Hide button attaches directly underneath), or null. */
  pageSections: (ToggleSection | null)[];
  /** Page index carrying global controls (Pause/Resume, Autogrind): the Running page if present, else the last page. */
  controlsPage: number;
};

/**
 * Card master-queue-collapsible-sections (owner 2026-12-01, msg 1450000001270874112): every list section on the
 * Master queue has its own independent Show all / Hide toggle directly underneath that section.
 */
export function renderMasterView(rows: Row[], now: number, dash: string, limit = 1900, gear = "⚙️", notice = "", top: string[] = [], summary = "", left = "", opts: RenderMasterOpts = {}): MasterRenderResult {
  const summaryMax = Math.max(80, limit - 300);
  const blockersExpanded = Boolean(top.length && opts.blockersExpanded);
  const blockersRows = !top.length
    ? []
    : blockersExpanded
      ? top.map((l) => l.replaceAll(GEAR_TOKEN, gear))
      : [blockersSummaryLine(top.length, dash, summaryMax)];
  if (!rows.length) {
    const emptyPlan: SectionPlan = {
      queuedCount: 0, queuedRows: [],
      pausedCount: 0, pausedRows: [],
      checkCount: 0, checkRows: [],
      runningCount: 0, runRows: [],
      blockedCount: 0, blockedRows: [],
      blockersCount: top.length, blockersRows,
      needsCount: 0, needsRows: [],
    };
    const laid = layoutMaster(rows, now, dash, limit, gear, notice, top, summary, left, emptyPlan);
    return {
      pages: laid.pages.map(fixMaskedLinks),
      pageSections: laid.pageSections,
      controlsPage: laid.controlsPage,
      meta: { ...COLLAPSED_META, blockersCount: top.length, blockersExpanded },
    };
  }
  const running = rows.filter((r) => r.state === "running").sort((a, b) => a.at - b.at);
  const queued = rows.filter((r) => r.state === "queued").sort((a, b) => a.at - b.at);
  const paused = rows.filter((r) => r.state === "paused").sort((a, b) => a.at - b.at);
  const check = rows.filter((r) => r.state === "check").sort((a, b) => a.at - b.at);
  const blocked = rows.filter((r) => r.state === "blocked").sort((a, b) => a.at - b.at);
  const needs = rows.filter((r) => r.state === "needs").sort((a, b) => a.at - b.at);

  const runningExpanded = Boolean(running.length && opts.runningExpanded);
  const queuedExpanded = Boolean(queued.length && opts.queuedExpanded);
  const pausedExpanded = Boolean(paused.length && opts.pausedExpanded);
  const checkExpanded = Boolean(check.length && opts.checkExpanded);
  const blockedExpanded = Boolean(blocked.length && opts.blockedExpanded);
  const needsExpanded = Boolean(needs.length && (opts.needsExpanded ?? true));

  const line = (r: Row, n?: number) => rowLine(r, now, n, gear, dash);
  const queuedRows = !queued.length ? [] : queuedExpanded ? queued.map((r, i) => line(r, i + 1)) : [queuedSummaryLine(queued, dash, opts.stackEmoji, summaryMax)];
  const pausedRows = !paused.length ? [] : pausedExpanded ? paused.map((r) => line(r)) : [pausedSummaryLine(paused, dash, opts.stackEmoji, summaryMax)];
  const checkRows = !check.length ? [] : checkExpanded ? check.map((r) => line(r)) : [checkSummaryLine(check, dash, opts.stackEmoji, summaryMax)];
  const runRows = !running.length ? [] : runningExpanded ? running.map((r) => line(r)) : [runningSummaryLine(running, dash, opts.stackEmoji, summaryMax)];
  const blockedRows = !blocked.length ? [] : blockedExpanded ? blocked.map((r) => line(r)) : [blockedSummaryLine(blocked, dash, opts.stackEmoji, summaryMax)];
  const needsRows = !needs.length ? [] : needsExpanded ? needs.map((r) => line(r)) : [needsSummaryLine(needs, dash, opts.stackEmoji, summaryMax)];

  const plan: SectionPlan = {
    queuedCount: queued.length, queuedRows,
    pausedCount: paused.length, pausedRows,
    checkCount: check.length, checkRows,
    runningCount: running.length, runRows,
    blockedCount: blocked.length, blockedRows,
    blockersCount: top.length, blockersRows,
    needsCount: needs.length, needsRows,
  };
  const laid = layoutMaster(rows, now, dash, limit, gear, notice, top, summary, left, plan);
  return {
    pages: laid.pages.map(fixMaskedLinks),
    pageSections: laid.pageSections,
    controlsPage: laid.controlsPage,
    meta: {
      runningCount: running.length, runningExpanded,
      queuedCount: queued.length, queuedExpanded,
      pausedCount: paused.length, pausedExpanded,
      checkCount: check.length, checkExpanded,
      blockedCount: blocked.length, blockedExpanded,
      blockersCount: top.length, blockersExpanded,
      needsCount: needs.length, needsExpanded,
    },
  };
}

export function renderMasterPages(rows: Row[], now: number, dash: string, limit = 1900, gear = "⚙️", notice = "", top: string[] = [], summary = "", left = "", opts: RenderMasterOpts = {}): string[] {
  return renderMasterView(rows, now, dash, limit, gear, notice, top, summary, left, opts).pages;
}

function layoutMaster(rows: Row[], now: number, dash: string, limit: number, gear: string, notice: string, top: string[], summary: string, left: string, plan: SectionPlan): { pages: string[]; pageSections: (ToggleSection | null)[]; controlsPage: number } {
  const foot = dash ? `🗂️ [Dashboard](<${dash}>)` : "";
  // Owner 2026-11-03 (card mq-top-link): the dashboard link also sits near the top, right below the title.
  // Owner 2026-11-14 (short ages): the board is rewritten only when its rows change, so a bot-computed "updated 0s"
  // would never move; the clock time of the last write (<t:…:t>, "4:05 PM") replaces Discord's long "7 minutes ago".
  // Owner 2026-11-14 (msg 1450000000813694976, card mq-bookends): a ━ rule under the title + dashboard link and one above
  // the closing dashboard link, so the board content sits between two bookends.
  const stamp = `${MASTER_HEAD} · updated <t:${Math.floor(now / 1000)}:t>`;
  const head = [RULE, stamp, foot, foot && RULE].filter(Boolean).join("\n");
  // Owner 2026-11-04 (msg 1450000000452984832, card mq-main-blocker): the 🚧 Main blocker section sits directly ABOVE
  // ✍️ Needs you (near the bottom, where the owner starts reading). An empty board shows it below the notice, with
  // the same heading + rule (card mq-blockers-heading; card mq-render-small-bugs).
  if (!rows.length) {
    const blockers = plan.blockersRows.length ? ["\u200b", blockerHead(plan.blockersCount), SUB, ...plan.blockersRows] : [];
    return {
      pages: [[head, notice, ...blockers, SUB, "✅ No jobs queued, running or finished in the last 12 h.", left, RULE, stamp, foot, RULE].filter(Boolean).join("\n")],
      pageSections: [plan.blockersCount > 0 ? "blockers" : null],
      controlsPage: 0,
    };
  }
  const finished = rows.filter((r) => FINISHED[r.state] && r.state !== "blocked" && r.state !== "check").sort((a, b) => b.at - a.at);
  const bots = rows.filter((r) => r.state === "bot").sort((a, b) => a.title.localeCompare(b.title));
  // Board notice (owner alert pause, src/alertpause.ts) right below the head.
  const lines: string[] = notice ? [notice] : [];
  // Owner 2026-11-03 (msg 1450000000423624704): the whole board reads from the BOTTOM up, so the owner never scrolls.
  // Bottom to top: ✍️ Needs you, Running, Queued, Blocked, Needs a check, Finished, Bots. Inside each list the
  // oldest row is lowest (seen first from the bottom); the section title stays above its rows.
  const sectionEnds = new Map<number, ToggleSection>();
  const section = (title: string, ls: string[], key?: ToggleSection) => {
    if (!ls.length) return;
    lines.push("\u200b", title, SUB, ...ls.reverse());
    if (key) sectionEnds.set(lines.length, key);
  };
  const needs = rows.filter((r) => r.state === "needs").sort((a, b) => a.at - b.at);
  // Owner 2026-10-24 (pick "Count line + link"): bots and scheduled jobs are one count line, not rows.
  const needIds = new Set(needs.map((r) => r.key.replace(/^need:/, "")));
  // Owner 2026-11-14: bots and scheduled jobs are separate lines; the summary lines sit together with no blank lines.
  const counts = botCounts();
  const all = botsLine(counts, downUnits(now), dash, bots.length, needIds);
  // Card mq-header-deeplinks: bots open the long-running services, scheduled jobs the timer units (?kind=bot|timer).
  const svc = (kind: string) => (dash ? ` → [list](<${dash}?tab=services&kind=${kind}>)` : "");
  const botText = counts ? all.replace(`${counts.running} running · ${counts.scheduled} scheduled`, `${counts.running} running`) : all;
  const failed = finished.filter((r) => r.state !== "done").length;
  const group = [
    `🤖 **Bots:** ${botText}${svc("bot")}`,
    ...(counts ? [`⏰ **Scheduled jobs:** ${counts.scheduled}${svc("timer")}`] : []),
    `🏁 **Finished, last 12 h:** ${finished.length}${failed ? ` (⚠️ ${failed} failed or stopped)` : ""}${dash ? ` → [list](<${dash}?tab=done>)` : ""}`, // card mq-links-uniform-and-stats-audit (owner 2026-12-09): ?tab=done lists finished cards from the last 12 h (app.js staleDone)
    ...(left ? [left] : []),
    ...(summary ? [summary] : []),
  ];
  // Owner 2026-12-12 (card mq-swap-running-and-stats, msg 1450000001488977920): swap ⚙️ Running and 📊 Stats so
  // top to bottom reads Queued, Paused, Needs Check, 📊 Stats, ⛔ Blocked, 🚧 Blockers, ⚙️ Running, ✍️ Needs you.
  // Running sits directly above Needs you near the bottom (seen immediately without scrolling).
  // Card master-queue-collapsible-sections: each non-empty list section ends its own page so its Show/Hide toggle
  // button sits directly underneath that section.
  section(`⏳ **Queued** (${plan.queuedCount})`, [...plan.queuedRows], "queued");
  section(`⏸️ **Paused** (${plan.pausedCount})`, [...plan.pausedRows], "paused");
  section("✅ 🔧 🔍 **Needs Check**", [...plan.checkRows], "check");
  const statsAt = lines.length;
  lines.push("\u200b", "📊 **Stats**", SUB, ...group);
  const statsEnd = lines.length;
  section(`⛔ **Blocked** (${plan.blockedCount})`, [...plan.blockedRows], "blocked");
  if (plan.blockersRows.length) {
    lines.push("\u200b", blockerHead(plan.blockersCount), SUB, ...plan.blockersRows);
    sectionEnds.set(lines.length, "blockers");
  }
  section(`${gear} **Running** (${plan.runningCount})`, [...plan.runRows], "running");
  // Owner 2026-11-03 (card mq-needs-bottom): ✍️ Needs you sits at the BOTTOM, right above the dashboard link.
  section(`✍️ **Needs you** (${plan.needsCount})`, [...plan.needsRows]);
  // Owner 2026-11-14 (msg 1450000000809500672, card mq-stats-reorder): the bottom repeats the title line with the
  // same updated time as the top, between the bookend rule and the dashboard link (last page only).
  lines.push("\u200b", RULE, stamp, ...(foot ? [foot] : [])); // owner 2026-10-24: blank line above; card mq-bookends: rule
  const pages: string[] = [];
  const pageSections: (ToggleSection | null)[] = [];
  let cur = [head];
  let len = head.length;
  // Keep the 📊 Stats block together on one page; when it does not fit in the space left, Stats starts a new page.
  const statsLen = lines.slice(statsAt, statsEnd).reduce((n, x) => n + Math.min(x.length, limit - 199) + 1, 0);
  // Card restart-fix-76a0f6f: the closing block (spacer, rule, updated line, dashboard link) never sits alone on a
  // page: the last row before it only goes on a page that also has room for the whole closing block. With one
  // ✍️ Needs you row, its heading (from the spacer above it) moves with it, so no heading ends a page without rows.
  const closeAt = lines.length - (foot ? 4 : 3);
  const keepAt = sectionEnds.has(closeAt) ? -1 : plan.needsRows.length === 1 ? closeAt - 4 : closeAt - 1;
  const keepLen = keepAt >= 0 ? lines.slice(keepAt + 1).reduce((n, x) => n + Math.min(x.length, limit - 199) + 1, 0) : 0;
  for (const [i, raw] of lines.entries()) {
    const l = raw.length > limit - 200 ? `${raw.slice(0, limit - 201)}…` : raw;
    const ended = sectionEnds.get(i);
    if (ended) {
      pages.push(cur.join("\n"));
      pageSections.push(ended);
      cur = ended === "running" && i !== closeAt ? [`${MASTER_CONT}${RULE}`] : [];
      len = ended === "running" && i !== closeAt ? cur[0]!.length + 1 : MASTER_CONT.length;
    }
    const canSplit = cur.length > 0 && !(cur.length === 1 && cur[0] === `${MASTER_CONT}${RULE}`);
    const keep = i === keepAt && canSplit && len + l.length + 1 + keepLen + RULE.length + 1 > limit;
    // Card mq-orphan-section-title: a section title and its rule never end a page; the spacer, title, rule and
    // first row move to the next page together.
    const sec = i !== statsAt && raw === "\u200b" && lines[i + 2] === SUB && i + 3 < lines.length && canSplit;
    const secLen = sec ? lines.slice(i, i + 4).reduce((n, x) => n + Math.min(x.length, limit - 199) + 1, 0) : 0;
    const orphan = sec && len + secLen + RULE.length + 1 > limit;
    if ((i === statsAt && cur.length > 1 && len + statsLen + RULE.length + 1 > limit) || keep || orphan || len + l.length + 1 + RULE.length + 1 > limit) {
      pages.push(cur.join("\n"));
      pageSections.push(null);
      cur = [];
      len = MASTER_CONT.length;
    }
    // Owner 2026-11-03: the invisible page mark sits INSIDE the first line of a later page, never on its own line
    // (an own line showed as a blank gap between list items). A page never starts with a blank spacer line, except
    // the spacer above 📊 Stats (owner 2026-11-14, msg 1450000000817889280: blank line between Blocked and Stats).
    if (!cur.length) {
      if (l.replace(/[\u200b\s]/g, "") === "" && i !== statsAt && !(i === closeAt && sectionEnds.get(closeAt) !== "running")) continue;
      cur.push(`${MASTER_CONT}${l}`);
    } else cur.push(l);
    len += l.length + 1;
  }
  cur.push(RULE);
  pages.push(cur.join("\n"));
  pageSections.push(plan.needsCount > 0 ? "needs" : null);
  const runIdx = pageSections.indexOf("running");
  const controlsPage = runIdx >= 0 ? runIdx : pages.length - 1;
  return { pages, pageSections, controlsPage };
}
/**
 * Button row for a single Master queue page (card master-queue-collapsible-sections): that page's own section
 * Show all / Hide toggle (when `section` is set), plus global controls (⏸️ Pause all / ▶️ Resume all when active
 * or paused, and 🤖 Autogrind) when `includeControls` is true. Max 3 buttons -> always fits in 1 ActionRow.
 */
export function pageButtons(section: ToggleSection | null, includeControls: boolean, paused: boolean, active: boolean, autogrindOn: boolean, meta: MasterToggleMeta): MasterButtonDef[] {
  return [
    ...(section ? sectionButtons(section, meta) : []),
    ...(includeControls ? [...(paused || active ? [maintButton(paused)] : []), autogrindButton(autogrindOn)] : []),
  ];
}
/** Running + global controls button row (Queued and other sections now have their own rows under each section). */
export function masterButtons(paused: boolean, active: boolean, autogrindOn: boolean, meta?: MasterToggleMeta): MasterButtonDef[] {
  return pageButtons(meta ? "running" : null, true, paused, active, autogrindOn, meta ?? COLLAPSED_META);
}
/** Page that carries the buttons: the one ending Running (the next page opens with the rule), else the last. */
export function buttonsPage(pages: string[]): number {
  const i = pages.findIndex((p, k) => k > 0 && p.startsWith(`${MASTER_CONT}${RULE}`));
  return i > 0 ? i - 1 : pages.length - 1;
}
/** First page only (tests and callers that need one message). */
export function renderMaster(rows: Row[], now: number, dash: string, limit = 1900, gear = "⚙️", notice = "", top: string[] = [], summary = ""): string {
  return renderMasterPages(rows, now, dash, limit, gear, notice, top, summary).join("\n");
}


export const FLAGS = 4 | 4096;
/**
 * Board rows without the head lines and without " · 6m"-style elapsed times (also the 🚧 line's "oldest waiting 6h 12m"
 * and the pause notices' "(since 5m)" / "(2h left)"), so a minute tick alone does not rewrite the board.
 */
// Card board-minute-repost (2026-11-07): an age may follow an emoji or "on" (" · ⏳ 3m" queued rows, " · ⏱️ 4h 58m"
// 🚧 blocker lines, " · on 3h" bots). Without these the board reposted every minute (3 pages, rate-limited deletes).
export const ageless = (t: string): string =>
  t
    .split("\n")
    .slice(2)
    .filter((l) => !l.includes(`${MASTER_HEAD} · updated <t:`))
    .map((l) =>
      l.startsWith(LAST_ROUTED_PREFIX) || l.startsWith(ROUTED_ROW_PREFIX)
        ? l
        : l
            .replace(/ · (?:on |\p{Extended_Pictographic}\uFE0F? )?\d+[smhd]( \d+[smhd])?\b/gu, " · ~")
            .replace(/oldest waiting \d+[smhd]( \d+[smhd])?\b/g, "oldest waiting ~"),
    )
    .join("\n")
  .replace(/\(since \d+[smhd]\)/g, "(since ~)").replace(/\(\d+[smhd] left\)/g, "(~ left)");
export const AGE_REPOST_MS = 10 * 60_000;
/**
 * Owner 2026-11-04 (no UI thrashing): after new messages in the channel, the board moves to the bottom only once
 * the channel is quiet for MOVE_QUIET_MS, so a burst of messages (a long answer in parts, several replies) causes
 * ONE move at the end. MOVE_MAX_WAIT_MS caps the wait during a long steady stream.
 */
export const MOVE_QUIET_MS = 8_000;
export const MOVE_MAX_WAIT_MS = 45_000;
/** Delay before the board move for a message at `now` in a burst that began at `burstSince`. */
export function moveDelay(burstSince: number, now: number): number {
  return Math.max(0, Math.min(MOVE_QUIET_MS, MOVE_MAX_WAIT_MS - (now - burstSince)));
}

const DISCORD_EPOCH_MS = 1_420_070_400_000;
/** Discord bulk-deletes only messages younger than 14 days; one day of margin. */
export const BULK_MAX_AGE_MS = 13 * 86_400_000;
/**
 * Card master-queue-rate-limit-fix (owner 2026-11-18): removes messages with ONE bulk-delete call (2 or more snowflake
 * ids younger than BULK_MAX_AGE_MS) instead of one rate-limited DELETE each. The rest, and all of them when the bulk
 * call fails (logged) or the channel has no bulkDelete, get their own delete(). Errors of a plain delete are ignored.
 */
export type DropResult = { allDeleted: boolean; deletedIds: Set<string>; remaining: BoardMsg[] };

export async function dropMessagesChecked(ch: BoardChannel, msgs: BoardMsg[], now: number, log?: (s: string) => void): Promise<DropResult> {
  const unique = [...new Map(msgs.map((m) => [m.id, m])).values()];
  const deletedIds = new Set<string>();
  if (!unique.length) return { allDeleted: true, deletedIds, remaining: [] };
  // Snowflake creation time: the id's top bits are ms since the Discord epoch. Non-snowflake (fake) ids count as old.
  const young = unique.filter((m) => /^\d{17,20}$/.test(m.id) && now - (Number(BigInt(m.id) >> 22n) + DISCORD_EPOCH_MS) < BULK_MAX_AGE_MS);
  if (ch.bulkDelete) {
    for (let i = 0; i < young.length; i += 100) {
      const slice = young.slice(i, i + 100);
      if (slice.length < 2) continue;
      const ok = await boardDelete(() => ch.bulkDelete!(slice.map((m) => m.id))).then(() => true, (e) => (log?.(`bulk delete of ${slice.length}: ${(e as Error).message}`), false));
      if (ok) for (const m of slice) deletedIds.add(m.id);
    }
  }
  const remaining: BoardMsg[] = [];
  for (const m of unique) {
    if (deletedIds.has(m.id)) continue;
    const ok = await boardDelete(() => m.delete()).then(() => true, () => false);
    if (ok) deletedIds.add(m.id);
    else remaining.push(m);
  }
  return { allDeleted: remaining.length === 0, deletedIds, remaining };
}

export async function dropMessages(ch: BoardChannel, msgs: BoardMsg[], now: number, log?: (s: string) => void): Promise<void> {
  await dropMessagesChecked(ch, msgs, now, log);
}

/** Max age (ms) of the in-memory board snapshot used for instant Show all / Hide toggles (2x the 60 s poll). */
export const SNAPSHOT_TTL_MS = 120_000;


export function queueBoxAllowed(channelId: string, firstmateChannelId: string | undefined): boolean {
  return !firstmateChannelId || channelId !== firstmateChannelId;
}

/** View written to a Finished row (what main.ts masterJobView returns). */

export function masterFinishHooks(o: {
  view: (id: number, label: string, preview: string | undefined) => FinishedView;
  finished: (id: number, state: FinalJobState, view: FinishedView) => void;
  /** Removes the id from the auto-retry set; true when onDone scheduled an auto-retry for it. */
  takeAutoRetry: (id: number) => boolean;
  isShuttingDown: () => boolean;
}): { settled: (j: { id: number; label: string; preview?: string }) => void; done: (j: { id: number; state: FinalJobState }) => void } {
  const pending = new Map<number, FinishedView>();
  return {
    settled: (j) => {
      if (!o.isShuttingDown()) pending.set(j.id, o.view(j.id, j.label, j.preview));
    },
    done: (j) => {
      const retrying = o.takeAutoRetry(j.id);
      const view = pending.get(j.id);
      pending.delete(j.id);
      if (view && !retrying) o.finished(j.id, j.state, view);
    },
  };
}
