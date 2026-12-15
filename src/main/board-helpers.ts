/**
 * Pure Discord queue-board component builders and live stack telemetry aggregation.
 *
 * Extracted from `src/main.ts` so every branch is unit-testable in isolation.
 */
import { join } from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  type MessageActionRowComponentBuilder,
} from "discord.js";
import type { FmCard } from "../board/masterqueue-types.ts";
import type { MirrorEntry } from "../mirror/mirror-types.ts";
import type { MasterButtonDef } from "../board/runningcollapse.ts";
import { loadFeed, type FeedEntry } from "../jobs/runfeed.ts";
import type { StackJobLive, StackSubQueueControls } from "../board/stackqueue.ts";

export const BOARD_RULE = "━━━━━━━━━━━━━━━━━━━━";
export const QUEUE_BOARD_HEADER = "⏳ **Queue**";
export const RUNNING_JOBS_BOARD_HEADER = "⚙️ **Running jobs**";
const RUNNING_JOBS_HEADER_RE = /^(?:━━━━━━━━━━━━━━━━━━━━\n)?⚙️ \*\*Running jobs\*\*(?:\n|$)/;

/** Choose the top board header: show "⚙️ **Running jobs**" when a stack thread has only active stack jobs and no queued/running chat messages. */
export function selectQueueBoardHeader(opts: {
  runningCount: number;
  waitingCount: number;
  stackRouterCount?: number;
  stackRunningCount: number;
}): string {
  if (opts.runningCount === 0 && opts.waitingCount === 0 && (opts.stackRouterCount ?? 0) === 0 && opts.stackRunningCount > 0) {
    return RUNNING_JOBS_BOARD_HEADER;
  }
  return QUEUE_BOARD_HEADER;
}

/** True for a channel queue board (either "⏳ **Queue**" or a stack thread's "⚙️ **Running jobs**" board). */
export function isQueueBoardText(t: string): boolean {
  return (
    t.startsWith("⏳ **Queue") ||
    t.startsWith(`${BOARD_RULE}\n⏳ **Queue`) ||
    RUNNING_JOBS_HEADER_RE.test(t)
  );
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
    const startedAt = p?.startTs ?? fe?.started ?? (typeof c.cts === "number" ? c.cts : null);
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
