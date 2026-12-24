/**
 * Pure Discord queue-board component builders, board budgeting, live stack telemetry aggregation and reply-target reads.
 *
 * Extracted from `src/main.ts` so every branch is unit-testable in isolation.
 */
import { join } from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  type Message,
  type MessageActionRowComponentBuilder,
} from "discord.js";
import { num, RULE, SUB, type FmCard } from "../board/masterqueue-types.ts";
import { buttonIds, inertButtons } from "../channels/fmsystem.ts";
import type { MirrorEntry } from "../mirror/mirror-types.ts";
import type { MasterButtonDef } from "../board/runningcollapse.ts";
import { loadFeed, type FeedEntry } from "../jobs/runfeed.ts";
import { fitLines } from "../jobs/pending.ts";
import type { StackJobLive, StackSubQueueControls } from "../board/stackqueue.ts";
import { isLightMessageText } from "../router/fastroute.ts";
import type { ReplyTarget } from "../router/reportstack.ts";
import { messageText } from "../security/policy.ts";

export const BOARD_RULE = RULE;
export const BOARD_SUB = SUB;
export const QUEUE_BOARD_HEADER = "⏳ **Queue**";
export const RUNNING_JOBS_BOARD_HEADER = "⚙️ **Running jobs**";

const RUNNING_BOARD_SINGLE_LINE_RE = /^(?:<a?:\w+:\d+>|⚙️?) \*\*Running(?: jobs)?\*\*(?: \(\d+\))?$/;
const RUNNING_JOBS_HEADER_RE = /^(?:━━━━━━━━━━━━━━━━━━━━\n)?(?:<a?:\w+:\d+>|⚙️?) \*\*Running(?: jobs)?\*\*(?: \(\d+\))?(?:\n|$)/;

/** Format the Master Queue-aligned Running section/board header (`<gear> **Running** (N)`). */
export function runningBoardHeader(count?: number, gear = "⚙️"): string {
  const g = gear.trim() || "⚙️";
  return `${g} **Running**${count !== undefined ? ` (${count})` : ""}`;
}

/** True when a single-line board header is a Running jobs/section header (static or animated gear). */
export function isRunningBoardHeader(header: string): boolean {
  return RUNNING_BOARD_SINGLE_LINE_RE.test(header.trim());
}

/** Choose the top board header: show `<gear> **Running** (N)` when a stack thread has only active stack jobs and no queued/running chat messages. */
export function selectQueueBoardHeader(opts: {
  runningCount: number;
  waitingCount: number;
  stackRouterCount?: number;
  stackRunningCount: number;
  gear?: string;
}): string {
  if (opts.runningCount === 0 && opts.waitingCount === 0 && (opts.stackRouterCount ?? 0) === 0 && opts.stackRunningCount > 0) {
    return runningBoardHeader(opts.stackRunningCount, opts.gear);
  }
  return QUEUE_BOARD_HEADER;
}

/** True for a channel queue board (either "⏳ **Queue**" or a stack thread's static/animated Running board). */
export function isQueueBoardText(t: string): boolean {
  return (
    t.startsWith("⏳ **Queue") ||
    t.startsWith(`${BOARD_RULE}\n⏳ **Queue`) ||
    RUNNING_JOBS_HEADER_RE.test(t)
  );
}

/**
 * Strip short elapsed ages (` · 6m`, `(since 5m)`, `(2h left)`) from rendered board text so
 * minute ticks alone do not trigger unnecessary edits or delete+repost churn against Channel Guide.
 */
export function stripBoardAges(text: string): string {
  return text
    .replace(/ · (?:on |\p{Extended_Pictographic}\uFE0F? )?\d+[smhd]( \d+[smhd])?\b/gu, " · ~")
    .replace(/\(since \d+[smhd]\)/g, "(since ~)")
    .replace(/\(\d+[smhd] left\)/g, "(~ left)");
}

export interface BoardSectionBudgetInput {
  head: string[];
  chatLines?: string[];
  stackHeader?: string[];
  stackRunning?: string[];
  stackTotalJobs?: number;
  emptyNotice?: string[];
  scopedStats?: string[];
  scopedNeedsYou?: string[];
  notices?: string[];
  recent?: string[];
  footer?: string[];
}

/**
 * Assemble a single Discord board message (<= `max` chars) while reserving space for fixed chrome
 * (opening header, notices, scoped Stats / Needs you, and closing Dashboard/rule bookend) before
 * filling `stackRunning` rows with an explicit `… N more` overflow marker.
 */
export function fitBoardSections(input: BoardSectionBudgetInput, max = 1900): string {
  const head = input.head ?? [];
  const chatLines = input.chatLines ?? [];
  const stackHeader = input.stackHeader ?? [];
  const stackRunning = input.stackRunning ?? [];
  const totalJobs = Math.max(input.stackTotalJobs ?? stackRunning.length, stackRunning.length);
  const emptyNotice = input.emptyNotice ?? [];
  const scopedStats = input.scopedStats ?? [];
  const scopedNeedsYou = input.scopedNeedsYou ?? [];
  const notices = input.notices ?? [];
  const recent = input.recent ?? [];
  const footer = input.footer ?? [];

  const joinLen = (arr: readonly string[]): number => (arr.length ? arr.join("\n").length : 0);
  const blockCost = (arr: readonly string[], hasBefore: boolean): number =>
    arr.length ? (hasBefore ? 1 : 0) + joinLen(arr) : 0;

  // Reserve opening head + emptyNotice, then high-priority tail blocks (footer -> notices -> scopedNeedsYou -> scopedStats -> recent)
  // BEFORE budgeting variable-length chatLines and stackRunning so Restart pending and closing bookends are never evicted.
  const baseHeadLen = joinLen(head) + blockCost(emptyNotice, head.length > 0);
  const keptTail: string[][] = [];
  let tailLen = 0;
  const tryReserve = (block: string[]): boolean => {
    if (!block.length) return true;
    const cost = blockCost(block, baseHeadLen > 0 || tailLen > 0);
    if (baseHeadLen + tailLen + cost <= max) {
      tailLen += cost;
      return true;
    }
    return false;
  };

  const keepFooter = tryReserve(footer);
  const keepNotices = tryReserve(notices);
  const keepNeeds = tryReserve(scopedNeedsYou);
  const keepStats = tryReserve(scopedStats);
  const keepRecent = tryReserve(recent);

  let remaining = Math.max(0, max - baseHeadLen - tailLen);
  let hasPrior = head.length > 0;

  // Budget chatLines within remaining space so long chat queues cannot drop Restart pending or closing bookends.
  const chatFitted: string[] = [];
  if (chatLines.length > 0) {
    for (let i = 0; i < chatLines.length; i++) {
      const row = chatLines[i]!;
      const leftAfter = chatLines.length - (i + 1);
      const overflowReserve = leftAfter > 0 ? 1 + `… ${leftAfter} more`.length : 0;
      const rowCost = (hasPrior || chatFitted.length > 0 ? 1 : 0) + row.length;
      if (rowCost + overflowReserve <= remaining) {
        chatFitted.push(row);
        remaining -= rowCost;
      } else {
        const marker = `… ${chatLines.length - chatFitted.length} more`;
        const markerCost = (hasPrior || chatFitted.length > 0 ? 1 : 0) + marker.length;
        if (markerCost <= remaining) {
          chatFitted.push(marker);
          remaining -= markerCost;
        }
        break;
      }
    }
    if (chatFitted.length > 0) hasPrior = true;
  }

  // Budget stackRunning rows within remaining space; never emit an orphan stackHeader or exceed `max`.
  const stackFitted: string[] = [];
  if (stackRunning.length > 0) {
    const headerCost = blockCost(stackHeader, hasPrior);
    const minOverflow = `… ${totalJobs} more`;
    const minOverflowCost = (hasPrior || stackHeader.length > 0 ? 1 : 0) + minOverflow.length;
    if (headerCost <= remaining) {
      let stackRem = remaining - headerCost;
      const chosen: string[] = [];
      for (let i = 0; i < stackRunning.length; i++) {
        const row = stackRunning[i]!;
        const leftAfter = totalJobs - (i + 1);
        const overflowReserve = leftAfter > 0 ? 1 + `… ${leftAfter} more`.length : 0;
        const rowCost = (chosen.length > 0 || stackHeader.length > 0 || hasPrior ? 1 : 0) + row.length;
        if (rowCost + overflowReserve <= stackRem) {
          chosen.push(row);
          stackRem -= rowCost;
        } else {
          break;
        }
      }
      const hidden = totalJobs - chosen.length;
      if (chosen.length > 0) {
        stackFitted.push(...stackHeader, ...chosen);
        if (hidden > 0) {
          const marker = `… ${hidden} more`;
          if (1 + marker.length <= stackRem) stackFitted.push(marker);
        }
      } else if (headerCost + minOverflowCost <= remaining) {
        stackFitted.push(...stackHeader, minOverflow);
      }
    }
  }

  if (keepStats && scopedStats.length) keptTail.push(scopedStats);
  if (keepNeeds && scopedNeedsYou.length) keptTail.push(scopedNeedsYou);
  if (keepNotices && notices.length) keptTail.push(notices);
  if (keepRecent && recent.length) keptTail.push(recent);
  if (keepFooter && footer.length) keptTail.push(footer);

  const all = [...head, ...chatFitted, ...stackFitted, ...emptyNotice, ...keptTail.flat()];
  const joined = all.join("\n");
  if (joined.length <= max) return joined;
  // Final hard clamp strictly <= max (accounting for fitLines' 2-char "\n…" suffix).
  if (keepFooter && footer.length) {
    const fText = footer.join("\n");
    const bodyLimit = max - fText.length - 3;
    if (bodyLimit > 0) {
      const body = all.slice(0, all.length - footer.length);
      const out = `${fitLines(body, bodyLimit)}\n${fText}`;
      if (out.length <= max) return out;
    }
  }
  const fitted = fitLines(all, Math.max(0, max - 2));
  return fitted.length <= max ? fitted : fitted.slice(0, max);
}

/**
 * Build the deduplicated list of Channel Guide targets: core channels first,
 * followed by all active/known stack threads and configured stack catalog channel IDs.
 */
export function collectChannelGuideTargets(
  coreIds: readonly string[],
  stackThreads: Readonly<Record<string, string | undefined>>,
  stackCatalog: readonly { channelIds?: readonly string[] }[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string | undefined): void => {
    const id = raw?.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };
  for (const id of coreIds) add(id);
  for (const id of Object.values(stackThreads)) add(id);
  for (const s of stackCatalog) {
    for (const id of s.channelIds ?? []) add(id);
  }
  return out;
}

/**
 * Find the newest message in a newest-first sequence that is NOT the bot's own sticky Channel Guide.
 * Used by stack boards and queue boards so updating a board above the Channel Guide edits in place
 * instead of reposting below the guide and causing thrashing.
 */
export function findNewestNonGuide<T extends { author: { id: string }; content: string }>(
  messages: Iterable<T>,
  botId: string | undefined,
  isGuide: (content: string) => boolean,
): T | undefined {
  for (const m of messages) {
    if (botId && m.author.id === botId && isGuide(m.content)) continue;
    return m;
  }
  return undefined;
}

export interface HerdrSnapshotLike {
  boat: ReadonlySet<string>;
  boatModels: ReadonlyMap<string, string>;
}

export interface StackLiveMapDeps {
  fmDir: string;
  entries: readonly MirrorEntry[];
  herdrSnapshot: () => HerdrSnapshotLike | null | undefined;
  loadFeedFn?: (path: string) => { cards: Record<string, FeedEntry> };
}

/** Discord button rows (≤ 5 per row) from plain button definitions. */
export function toActionRows(defs: MasterButtonDef[]): ActionRowBuilder<ButtonBuilder>[] {
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let n = 0; n < defs.length; n += 5) {
    rows.push(
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        defs.slice(n, n + 5).map((b) =>
          new ButtonBuilder()
            .setCustomId(b.customId)
            .setLabel(b.label)
            .setEmoji(b.emoji)
            .setStyle(ButtonStyle.Secondary)
            .setDisabled(Boolean(b.disabled)),
        ),
      ),
    );
  }
  return rows;
}

/** Build live per-card telemetry map (mirror + runfeed + Herdr snapshot) for a stack's Stack Sub-Queue. */
export function buildStackLiveMap(
  cards: FmCard[] | null,
  deps: StackLiveMapDeps,
): Record<string, StackJobLive> {
  const out: Record<string, StackJobLive> = {};
  if (!cards?.length) return out;
  const loadFeedImpl = deps.loadFeedFn ?? loadFeed;
  const feed = loadFeedImpl(join(deps.fmDir, "runfeed.json")).cards;
  const snap = deps.herdrSnapshot();
  for (const c of cards) {
    if (!c.id || c.s !== "running" || !c.job) continue;
    const first = String(Array.isArray(c.job) ? (c.job[0] ?? "") : c.job).trim();
    if (!first) continue;
    const m = deps.entries.find(
      (x) => !x.archived && x.machine === "rig" && (x.paneId === first || x.tabId === first || x.tab === first),
    );
    const fe =
      (Object.hasOwn(feed, c.id) ? feed[c.id] : undefined) ??
      (m ? Object.values(feed).find((f) => f.pane === m.paneId) : undefined);
    const p = m?.progress;
    const host =
      m?.boat || fe?.host === "boat" || (snap?.boat.has(first) ?? false)
        ? "boat"
        : (fe?.host ?? m?.machine ?? "rig");
    const model =
      p?.model ??
      m?.boatModel ??
      fe?.model ??
      (host === "boat" ? snap?.boatModels.get(first) : undefined) ??
      null;
    const startedAt = p?.startTs ?? fe?.started ?? (num(c.cts) || null);
    const lastTool = p?.lastTool?.tool ?? fe?.lastTool ?? fe?.tool ?? null;
    const lastToolDone = p?.lastTool ? p.lastTool.done : (fe?.lastToolDone ?? !fe?.tool);
    const feSubs = fe?.event !== "Stop" ? fe?.subagents : undefined;
    const rawSubs = p?.state === "working" ? (p.subagents?.length ? p.subagents : feSubs) : !p ? feSubs : undefined;
    const activeSubagents = rawSubs?.filter((s) => !s.done).map((s) => s.name) ?? [];
    const steps = p?.count ?? fe?.tools;
    out[c.id] = {
      host,
      model,
      startedAt,
      lastTool,
      lastToolDone,
      ...(activeSubagents.length ? { activeSubagents } : {}),
      steps,
      paneId: m?.paneId ?? fe?.pane ?? (/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(first) ? first : null),
      channelId: m?.channelId ?? null,
      sandboxId: m?.sandboxId ?? fe?.sandbox ?? null,
    };
  }
  return out;
}

/** Build Discord ActionRows for Stack Sub-Queue inspect/stop controls (buttons or select menus). */
export function buildSubQueueRows(
  controls: StackSubQueueControls,
): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  if (controls.mode === "none") return [];
  if (controls.mode === "buttons") {
    return controls.rows.slice(0, 4).map((r) => {
      const btns: ButtonBuilder[] = [
        new ButtonBuilder()
          .setCustomId(r.inspectCustomId)
          .setLabel(r.inspectLabel)
          .setEmoji("🔍")
          .setStyle(ButtonStyle.Secondary),
      ];
      if (r.stopCustomId && r.stopLabel) {
        btns.push(
          new ButtonBuilder()
            .setCustomId(r.stopCustomId)
            .setLabel(r.stopLabel)
            .setEmoji("❌")
            .setStyle(ButtonStyle.Danger),
        );
      }
      return new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(...btns);
    });
  }
  return controls.rows.slice(0, 2).map((r) =>
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new StringSelectMenuBuilder()
        .setCustomId(r.customId)
        .setPlaceholder(r.placeholder)
        .addOptions(
          r.options.map((o) => ({
            label: o.label,
            value: o.value,
            ...(o.description ? { description: o.description } : {}),
          })),
        ),
    ),
  );
}

/** Card fm-reply-to-report-stack-route: the replied-to message for src/router/reportstack.ts. `answer`: the bot knows it as an answer (light reply, tracked quick answer). `menu`: part of an ask menu. */
export function replyTargetOf(ref: Message, known: { botId: string | undefined; answer: boolean; menu: boolean }): ReplyTarget {
  return {
    id: ref.id,
    content: messageText({ content: ref.content, embeds: ref.embeds, attachmentNames: [] }),
    fromBot: ref.author.id === known.botId,
    answer: known.answer || Boolean(ref.reference?.messageId) || isLightMessageText(ref.content),
    menu: known.menu,
    liveButtons: ref.components.length > 0 && !inertButtons(buttonIds(ref.components.map((r) => r.toJSON()))),
  };
}

/** The card whose job is this Herdr pane or tab. */
export function cardForMirroredPane(cards: FmCard[] | null, paneId?: string, tab?: string): FmCard | undefined {
  return cards?.find((c) => {
    const jobs = Array.isArray(c.job) ? c.job : typeof c.job === "string" ? c.job.split(",") : [];
    return jobs.some((j) => {
      const t = j.trim();
      return (paneId && t === paneId) || (tab && t === tab);
    });
  });
}
