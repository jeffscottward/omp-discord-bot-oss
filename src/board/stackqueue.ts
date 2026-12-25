import { cleanToolCode, formatCompactToolStatus, shortModel } from "../jobs/heartbeat.ts";
import { HOST_EMOJI, resolveMachine, type JobHost } from "../mirror/hostlabel.ts";
import { jobInspectId } from "../jobs/jobinspect.ts";
import {
  age,
  asItems,
  cardItemUrl,
  cardStack,
  DISCORD_MSG,
  jobPlace,
  num,
  SUB,
  type FmCard,
  type Resolvers,
} from "./masterqueue-types.ts";
import { itemRow } from "./mqrow.ts";
import { channelMention, safeTitle } from "../format/mention.ts";
import { actionSteps, isTradingCard, itemLink, linkLabel, needsYouEntries } from "./needsyou.ts";
import { isArmingCard } from "./queuestatus.ts";
import { UNKNOWN_MARK } from "../providers/provider.ts";
import { paneStopId } from "../mirror/panestop.ts";
import { safeSubject } from "../router/router.ts";

export const STACK_SUBQUEUE_INSPECT_SELECT_PREFIX = "sqi:";
export const STACK_SUBQUEUE_STOP_SELECT_PREFIX = "sqs:";
export const STACK_SUBQUEUE_MAX_SELECT_OPTIONS = 25;
export const STACK_SCOPED_MAX_NEEDS = 3;

/**
 * Suffix for the Inspect/Stop menu ids of one board. A Discord client can keep the picked option and send nothing when it
 * is picked again; a menu id it has never seen makes it draw the menu empty. The suffix only increases, also after a bot
 * restart (it starts at the clock), so a board render never brings back an id that was already picked.
 */
export class MenuGeneration {
  private readonly gens = new Map<string, number>();
  private readonly start: number;
  constructor(private readonly now: () => number = Date.now) {
    this.start = now();
  }
  get(board: string): string {
    return (this.gens.get(board) ?? this.start).toString(36);
  }
  bump(board: string): void {
    this.gens.set(board, Math.max(this.now(), (this.gens.get(board) ?? this.start) + 1));
  }
}

export interface StackJobLive {
  host?: JobHost | string | null;
  model?: string | null;
  mark?: string | null;
  think?: string | null;
  fast?: boolean;
  startedAt?: number | null;
  lastTool?: string | null;
  lastToolDone?: boolean;
  activeSubagents?: string[];
  steps?: number;
  paneId?: string | null;
  channelId?: string | null;
  sandboxId?: string | null;
}

export interface StackRunningOpts {
  stack: string;
  cards: FmCard[];
  res?: Resolvers;
  dash?: string;
  maxItems?: number;
  /** Animated spinning gear emoji (defaults to `"⚙️"` for pure/deterministic rendering; pass `WORKING_EMOJI` at runtime). */
  gear?: string;
  /** Reference timestamp in ms for Master Queue short-age formatting (defaults to `Date.now()`). */
  now?: number;
  /** Optional Discord guild ID (falls back to `res?.guild`) for compact `[Chat]` links matching Master Queue. */
  guild?: string;
  /** Max scoped `✍️ Needs you` rows rendered on the stack board (defaults to 3). */
  maxNeeds?: number;
  /** Optional live telemetry keyed by card id (from mirror.ts + runfeed.json). */
  live?: Record<string, StackJobLive>;
  /** Optional `MenuGeneration.get()` value, added to the menu ids as `~<gen>` (handlers match the ids by prefix). */
  menuGen?: string;
}

export interface StackSubQueueJob {
  cardId: string;
  title: string;
  channelId?: string;
  paneId?: string;
  host?: JobHost;
  model?: string;
  startedAt?: number;
  lastTool?: string;
  lastToolDone?: boolean;
  activeSubagents?: string[];
  steps?: number;
  sandboxId?: string;
  inspectCustomId: string;
  stopCustomId?: string;
  line: string;
}

export interface StackSelectOptionSpec {
  label: string;
  value: string;
  description?: string;
}

export interface StackSelectRowSpec {
  kind: "inspect" | "stop";
  customId: string;
  placeholder: string;
  options: StackSelectOptionSpec[];
}

export type StackSubQueueControls =
  | { mode: "none"; rows: [] }
  | { mode: "select"; rows: StackSelectRowSpec[] };

export interface StackSubQueueRender {
  lines: string[];
  /** Scoped `📊 Stats` lines for this stack (empty when all non-running counts are zero). */
  statsLines: string[];
  /** Scoped `✍️ Needs you` lines for this stack (empty when none exist). */
  needsYouLines: string[];
  /** Combined scoped non-running sections (`statsLines` + `needsYouLines`). */
  scopedSections: string[];
  jobs: StackSubQueueJob[];
  controls: StackSubQueueControls;
}

const cleanInline = (s: string, max: number): string => s.replace(/\s+/g, " ").replace(/[`*~|<>@]/g, "").trim().slice(0, max);
const cleanCode = (s: string, max: number): string => s.replace(/\s+/g, " ").replace(/[`<>@]/g, "").trim().slice(0, max);
const lead = (s: string, emoji: string): string => (!s || /^\p{Extended_Pictographic}/u.test(s) ? s : `${emoji} ${s}`);

function normalizeHost(raw?: string | null): JobHost | undefined {
  if (!raw) return undefined;
  const k = resolveMachine(raw).kind;
  return k === "rig" || k === "boat" || k === "mac" || k === "vps" ? k : undefined;
}

function buildStopCustomId(cardId: string, paneId: string | undefined, host: JobHost | undefined): string | undefined {
  if (paneId && /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(paneId)) {
    return paneStopId({ machine: host === "mac" ? "mac" : "rig", paneId, cardId });
  }
  // Only Boat jobs can be stopped safely by card ID without a resolved Herdr pane ID;
  // non-Boat cards without a pane ID must not fall back to ps:boat:<cardId> and falsely unlink a running pane.
  if (host === "boat") return paneStopId({ machine: "boat", paneId: cardId });
  return undefined;
}

/**
 * Render currently running Herdr/Boat jobs and scoped Master Queue sections for a single stack.
 * Matches Master Queue visual conventions (animated spinning gear, icon cluster, `itemRow` iPhone layout,
 * short age, `SUB` separators, scoped `📊 Stats` and `✍️ Needs you`), while keeping interactive
 * Inspect/Stop controls to two dropdown rows for any number of jobs (Row 1 = Check button, Row 2 = Inspect, Row 3 = Stop).
 */
export function renderStackSubQueue(opts: StackRunningOpts): StackSubQueueRender {
  const {
    stack,
    cards,
    res,
    dash = "",
    maxItems = 10,
    live,
    maxNeeds = STACK_SCOPED_MAX_NEEDS,
  } = opts;
  const gearEmoji = opts.gear?.trim() || "⚙️";
  const now = opts.now ?? Date.now();
  const guildId = opts.guild?.trim() || res?.guild?.trim() || undefined;
  const jobs: StackSubQueueJob[] = [];

  for (const c of cards) {
    if (!c.id || c.s !== "running" || !c.job) continue;
    const first = String(Array.isArray(c.job) ? (c.job[0] ?? "") : c.job).trim();
    if (!first) continue;
    // Skip background services/timers: they are not Herdr/Boat job sessions.
    if (/\.(service|timer)$/.test(first) || first.startsWith("remotevps:")) continue;
    if (cardStack(c, res) !== stack) continue;

    const trading = isTradingCard(c);
    const rawTitle = trading ? safeSubject(c.t, c.id) : (c.t ?? c.id);
    const title = linkLabel(safeTitle(rawTitle, c.id, c.id));
    const place = jobPlace(c.job, res);
    const p = res?.job?.(first);
    const lv = live && Object.hasOwn(live, c.id) ? live[c.id] : undefined;

    const channelId = lv?.channelId ?? p?.channelId ?? undefined;
    const paneId = lv?.paneId ?? (/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(first) ? first : p?.session) ?? undefined;
    const host = normalizeHost(lv?.host ?? p?.host);
    const model = lv?.model ? cleanCode(shortModel(lv.model), 36) : undefined;
    const startedAt =
      (typeof lv?.startedAt === "number" && lv.startedAt > 0 ? lv.startedAt : undefined) ??
      (num(c.cts) || undefined);
    const rawLastTool = lv?.lastTool?.trim() || undefined;
    const activeSubagents = lv?.activeSubagents?.length ? lv.activeSubagents : undefined;
    const toolStatus = rawLastTool
      ? formatCompactToolStatus(rawLastTool, Boolean(lv?.lastToolDone), { activeSubagents })
      : "";
    const lastTool = toolStatus ? cleanToolCode(rawLastTool!, 24) || undefined : undefined;
    const steps = typeof lv?.steps === "number" && lv.steps >= 0 ? lv.steps : undefined;

    // Master Queue icon cluster: gear + host + provider mark + thinking + fast + active subagent bees.
    const mark = lv?.mark?.trim() || p?.mark || UNKNOWN_MARK;
    const think = lv?.think ?? p?.think ?? "";
    const fast = lv?.fast ?? p?.fast ?? false;
    const bees = activeSubagents?.length || p?.bees || 0;
    const icon = `${gearEmoji}${host ? HOST_EMOJI[host] : ""}${mark}${think}${fast ? "⚡" : ""}${bees ? `🐝${bees > 1 ? bees : ""}` : ""}`;

    const cardUrl = dash ? cardItemUrl(c.id, dash) : undefined;
    const chatUrl =
      channelId && guildId
        ? `https://discord.com/channels/${guildId}/${channelId}`
        : c.src && DISCORD_MSG.test(c.src)
          ? c.src
          : undefined;
    const when = startedAt ? age(Math.max(0, now - startedAt)) : "";

    let placeBullet = "";
    if (channelId && guildId) {
      // Top line already shows ` · [Chat](<discord url>)`; omit duplicate job-channel URL bullet to save budget.
      placeBullet = "";
    } else if (channelId) {
      const mention = channelMention(channelId, "");
      placeBullet = mention ? `💬 ${mention}` : lead(place, "📝");
    } else {
      placeBullet = lead(place, "📝");
    }

    const telemetryParts: string[] = [];
    if (model) telemetryParts.push(`🤖 \`${model}\``);
    if (toolStatus) telemetryParts.push(`🛠️ ${toolStatus}`);
    if (steps !== undefined) telemetryParts.push(`${steps} step${steps === 1 ? "" : "s"}`);
    const telemetryBullet = telemetryParts.length ? lead(telemetryParts.join(" · "), "📊") : "";

    const line = itemRow({
      icon,
      title,
      ...(chatUrl ? { link: chatUrl } : {}),
      ...(cardUrl ? { cardUrl } : {}),
      when,
      bullets: [placeBullet, telemetryBullet],
    });

    // Unique per card (Finding #6): Discord refuses a menu with duplicate option values, also when two cards share a pane.
    const inspectCustomId = jobInspectId({ kind: "card", id: c.id });
    const stopCustomId = buildStopCustomId(c.id, paneId, host);

    jobs.push({
      cardId: c.id,
      title,
      channelId,
      paneId,
      host,
      model,
      startedAt,
      lastTool,
      lastToolDone: lv?.lastToolDone,
      activeSubagents,
      steps,
      sandboxId: lv?.sandboxId ?? undefined,
      inspectCustomId,
      stopCustomId,
      line,
    });
  }

  const allLines = jobs.map((j) => j.line);
  const lines = allLines.length > maxItems ? [...allLines.slice(0, maxItems), `… ${allLines.length - maxItems} more`] : allLines;

  // Scoped Needs you: evaluate needsYouEntries on the FULL cards array first so cross-stack unblocks counts stay intact.
  const allNeeds = needsYouEntries(asItems(cards), []);
  const needsCardIds = new Set(
    allNeeds
      .filter((e): e is Extract<(typeof allNeeds)[number], { kind: "card" }> => e.kind === "card")
      .map((e) => e.item.id),
  );
  const stackNeeds = allNeeds
    .filter((e): e is Extract<(typeof allNeeds)[number], { kind: "card" }> =>
      e.kind === "card" && cardStack(e.item, res) === stack,
    )
    .sort((a, b) => (num(a.item.cts) || now) - (num(b.item.cts) || now));

  const needsYouLines: string[] = [];
  if (stackNeeds.length > 0 && maxNeeds > 0) {
    const renderedNeeds = stackNeeds.slice(0, maxNeeds).map((e) => {
      const c = e.item;
      const trading = isTradingCard(c);
      const rawTitle = trading ? safeSubject(c.t, c.id) : (c.t ?? c.id);
      const title = linkLabel(safeTitle(rawTitle, c.id, c.id));
      const steps = trading ? ["Open the card and do the step it names."] : actionSteps(c.action ?? "");
      const stepBullet = steps.length ? `👉 ${steps.map((x, i) => `${i + 1}. ${x}`).join(" ")}` : "";
      const unblockBullet = e.unblocks ? `🔓 unblocks ${e.unblocks} card${e.unblocks === 1 ? "" : "s"}` : "";
      const arming = isArmingCard(c);
      const cardUrl = dash ? cardItemUrl(c.id, dash) : undefined;
      const link = itemLink(c, dash) || undefined;
      return itemRow({
        icon: arming ? "✍️🛡️" : "✍️",
        title,
        ...(link ? { link } : {}),
        ...(cardUrl ? { cardUrl } : {}),
        when: age(Math.max(0, now - (num(c.cts) || now))),
        bullets: [stepBullet, unblockBullet],
      });
    });
    needsYouLines.push(
      "\u200b",
      `✍️ **Needs you** (${stackNeeds.length})`,
      SUB,
      ...renderedNeeds,
      ...(stackNeeds.length > maxNeeds ? [`… ${stackNeeds.length - maxNeeds} more`] : []),
    );
  }

  // Scoped Stats: mirrors Master Queue card classification (paused = partial with "⏹️ Paused:", blocked excludes Needs you).
  let planned = 0;
  let blocked = 0;
  let paused = 0;
  let backlog = 0;
  for (const c of cards) {
    if (!c.id || cardStack(c, res) !== stack) continue;
    const isPaused = c.s === "partial" && /^⏹️ Paused:/.test(String(c.n ?? "").trim());
    if (isPaused) {
      paused++;
    } else if (c.s === "blocked" && !needsCardIds.has(c.id)) {
      blocked++;
    } else if (c.s === "planned") {
      planned++;
    } else if (c.s === "backlog") {
      backlog++;
    }
  }
  const statParts: string[] = [];
  if (planned > 0) statParts.push(`📋 **Planned:** ${planned}`);
  if (blocked > 0) statParts.push(`⛔ **Blocked:** ${blocked}`);
  if (paused > 0) statParts.push(`⏸️ **Paused:** ${paused}`);
  if (backlog > 0) statParts.push(`🗃️ **Backlog:** ${backlog}`);
  const statsLines = statParts.length ? ["\u200b", "📊 **Stats**", SUB, statParts.join(" · ")] : [];
  const scopedSections = [...statsLines, ...needsYouLines];

  let controls: StackSubQueueControls;
  if (jobs.length === 0) {
    controls = { mode: "none", rows: [] };
  } else {
    const capped = jobs.slice(0, STACK_SUBQUEUE_MAX_SELECT_OPTIONS);
    const makeDesc = (j: StackSubQueueJob): string => {
      const parts: string[] = [];
      if (j.host) parts.push(j.host);
      if (j.model) parts.push(j.model);
      const toolDesc = j.lastTool
        ? formatCompactToolStatus(j.lastTool, Boolean(j.lastToolDone), {
            activeSubagents: j.activeSubagents,
            plain: true,
          })
        : "";
      if (toolDesc) parts.push(toolDesc);
      if (j.steps !== undefined) parts.push(`${j.steps} steps`);
      return (parts.join(" · ") || j.cardId).slice(0, 100);
    };
    const safeStack = stack.replace(/[^a-zA-Z0-9._-]/g, "").slice(0, 40) || "stack";
    const menuKey = opts.menuGen ? `${safeStack}~${opts.menuGen}` : safeStack;
    // Filter before the option cap, so a stoppable job past the first 25 is still offered.
    const stoppable = jobs.filter((j): j is StackSubQueueJob & { stopCustomId: string } => Boolean(j.stopCustomId));
    const selectRows: StackSelectRowSpec[] = [
      {
        kind: "inspect",
        customId: `${STACK_SUBQUEUE_INSPECT_SELECT_PREFIX}${menuKey}`,
        placeholder: `🔍 Inspect a running job (${jobs.length} active)…`,
        options: capped.map((j) => {
          const titleText = cleanInline(j.title, 80) || j.cardId.slice(0, 80);
          return {
            label: `${j.host ? `${HOST_EMOJI[j.host]} ` : ""}${titleText}`.slice(0, 100),
            value: j.inspectCustomId.slice(0, 100),
            description: makeDesc(j),
          };
        }),
      },
    ];
    if (stoppable.length > 0) {
      selectRows.push({
        kind: "stop",
        customId: `${STACK_SUBQUEUE_STOP_SELECT_PREFIX}${menuKey}`,
        placeholder: `❌ Stop a running job (${stoppable.length} active)…`,
        options: stoppable.slice(0, STACK_SUBQUEUE_MAX_SELECT_OPTIONS).map((j) => {
          const titleText = cleanInline(j.title, 80) || j.cardId.slice(0, 80);
          return {
            label: `${j.host ? `${HOST_EMOJI[j.host]} ` : ""}${titleText}`.slice(0, 100),
            value: j.stopCustomId.slice(0, 100),
            description: makeDesc(j),
          };
        }),
      });
    }
    controls = {
      mode: "select",
      rows: selectRows,
    };
  }

  return { lines, statsLines, needsYouLines, scopedSections, jobs, controls };
}

/**
 * Render currently running Herdr/Boat jobs for a single stack so a stack thread's queue board
 * shows active work and clickable links to each job's destination Discord channel.
 */
export function renderStackRunningLines(opts: StackRunningOpts): string[] {
  return renderStackSubQueue(opts).lines;
}
