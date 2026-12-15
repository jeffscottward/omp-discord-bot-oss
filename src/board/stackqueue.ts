import { cleanToolCode, formatCompactToolStatus, shortModel } from "../jobs/heartbeat.ts";
import { HOST_EMOJI, resolveMachine, type JobHost } from "../mirror/hostlabel.ts";
import { jobInspectId } from "../jobs/jobinspect.ts";
import { cardLink, cardStack, cutWords, jobPlace, type FmCard, type Resolvers } from "./masterqueue.ts";
import { channelMention } from "../format/mention.ts";
import { isTradingCard, linkLabel } from "./needsyou.ts";
import { paneStopId } from "../mirror/panestop.ts";
import { safeSubject } from "../router/router.ts";

export const STACK_SUBQUEUE_INSPECT_SELECT_PREFIX = "sqi:";
export const STACK_SUBQUEUE_STOP_SELECT_PREFIX = "sqs:";
/** Row 1 of a stack thread board is always the Check button, leaving at most 4 rows for Sub-Queue controls (Discord max 5). */
export const STACK_SUBQUEUE_MAX_BUTTON_ROWS = 4;
export const STACK_SUBQUEUE_MAX_SELECT_OPTIONS = 25;

export interface StackJobLive {
  host?: JobHost | string | null;
  model?: string | null;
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
  /** Optional live telemetry keyed by card id (from mirror.ts + runfeed.json). */
  live?: Record<string, StackJobLive>;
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

export interface StackButtonRowSpec {
  cardId: string;
  inspectCustomId: string;
  inspectLabel: string;
  stopCustomId?: string;
  stopLabel?: string;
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
  | { mode: "buttons"; rows: StackButtonRowSpec[] }
  | { mode: "select"; rows: StackSelectRowSpec[] };

export interface StackSubQueueRender {
  lines: string[];
  jobs: StackSubQueueJob[];
  controls: StackSubQueueControls;
}

const cleanInline = (s: string, max: number): string => s.replace(/\s+/g, " ").replace(/[`*~|<>@]/g, "").trim().slice(0, max);
const cleanCode = (s: string, max: number): string => s.replace(/\s+/g, " ").replace(/[`<>@]/g, "").trim().slice(0, max);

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
 * Render currently running Herdr/Boat jobs for a single stack into a live Stack Sub-Queue with
 * host/Boat indicator, model, elapsed timestamp, last tool + step count, and interactive Inspect/Stop controls
 * strictly capped within Discord's 5-row component limit (Row 1 = Check button, Rows 2..5 = Sub-Queue controls).
 */
export function renderStackSubQueue(opts: StackRunningOpts): StackSubQueueRender {
  const { stack, cards, res, dash = "", maxItems = 10, live } = opts;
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
    const title = linkLabel(cutWords(rawTitle, 60));
    const place = jobPlace(c.job, res);
    const p = res?.job?.(first);
    const lv = live && Object.hasOwn(live, c.id) ? live[c.id] : undefined;

    const channelId = lv?.channelId ?? p?.channelId ?? undefined;
    const paneId = lv?.paneId ?? (/^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(first) ? first : p?.session) ?? undefined;
    const host = normalizeHost(lv?.host ?? p?.host);
    const model = lv?.model ? cleanCode(shortModel(lv.model), 36) : undefined;
    const startedAt = typeof lv?.startedAt === "number" && lv.startedAt > 0 ? lv.startedAt : undefined;
    const rawLastTool = lv?.lastTool?.trim() || undefined;
    const activeSubagents = lv?.activeSubagents?.length ? lv.activeSubagents : undefined;
    const toolStatus = rawLastTool
      ? formatCompactToolStatus(rawLastTool, Boolean(lv?.lastToolDone), { activeSubagents })
      : "";
    const lastTool = toolStatus ? cleanToolCode(rawLastTool!, 24) || undefined : undefined;
    const steps = typeof lv?.steps === "number" && lv.steps >= 0 ? lv.steps : undefined;

    const hasLiveDetails = Boolean(lv || host || model || startedAt || toolStatus || steps !== undefined);
    const hostPrefix = host ? `${HOST_EMOJI[host]} ` : "";

    let baseLine: string;
    if (channelId) {
      baseLine = p?.channelId ? `⚙️ ${hostPrefix}${title} → ${place}` : `⚙️ ${hostPrefix}${title} → ${channelMention(channelId)}`;
    } else {
      const link = cardLink(c, dash);
      baseLine = link ? `⚙️ ${hostPrefix}[${title}](<${link}>) (${place})` : `⚙️ ${hostPrefix}${title} (${place})`;
    }

    let line = baseLine;
    if (hasLiveDetails) {
      const meta: string[] = [];
      if (model) meta.push(`🤖 \`${model}\``);
      if (startedAt) meta.push(`<t:${Math.floor(startedAt / 1000)}:R>`);
      if (toolStatus) meta.push(`🛠️ ${toolStatus}`);
      if (steps !== undefined) meta.push(`${steps} step${steps === 1 ? "" : "s"}`);
      if (meta.length) line = `${baseLine} · ${meta.join(" · ")}`;
    }

    // Unique per card (Finding #6): prevents Discord HTTP 400 COMPONENT_CUSTOM_ID_DUPLICATED when two cards share a pane.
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

  let controls: StackSubQueueControls;
  if (jobs.length === 0) {
    controls = { mode: "none", rows: [] };
  } else if (jobs.length <= STACK_SUBQUEUE_MAX_BUTTON_ROWS) {
    controls = {
      mode: "buttons",
      rows: jobs.map((j) => {
        const short = cleanInline(cutWords(j.title, 24), 24) || j.cardId.slice(0, 24);
        return {
          cardId: j.cardId,
          inspectCustomId: j.inspectCustomId,
          inspectLabel: `Inspect · ${short}`.slice(0, 80),
          ...(j.stopCustomId ? { stopCustomId: j.stopCustomId, stopLabel: `Stop · ${short}`.slice(0, 80) } : {}),
        };
      }),
    };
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
    const stoppable = capped.filter((j): j is StackSubQueueJob & { stopCustomId: string } => Boolean(j.stopCustomId));
    const selectRows: StackSelectRowSpec[] = [
      {
        kind: "inspect",
        customId: `${STACK_SUBQUEUE_INSPECT_SELECT_PREFIX}${safeStack}`,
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
        customId: `${STACK_SUBQUEUE_STOP_SELECT_PREFIX}${safeStack}`,
        placeholder: `❌ Stop a running job (${stoppable.length} active)…`,
        options: stoppable.map((j) => {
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

  return { lines, jobs, controls };
}

/**
 * Render currently running Herdr/Boat jobs for a single stack so a stack thread's queue board
 * shows active work and clickable links to each job's destination Discord channel.
 */
export function renderStackRunningLines(opts: StackRunningOpts): string[] {
  return renderStackSubQueue(opts).lines;
}
