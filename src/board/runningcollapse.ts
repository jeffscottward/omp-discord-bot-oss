/**
 * Card master-queue-collapsible-sections (owner 2026-12-01, msg 1450000001216348160; extends
 * master-queue-show-hide-all): every list section on the Master queue (Queued, Paused, Needs Check, Running,
 * Blocked, Blockers, Needs you) has its own independent Show all / Hide toggle button placed directly underneath
 * that section. Queued, Paused, Needs Check, Running, Blocked, and Blockers fold to ONE summary line by default;
 * Needs you stays open by default so owner actions remain visible, while still offering a Hide button.
 * Pure helpers only; masterqueue.ts, statusreply.ts and main.ts use them.
 */
import { HOST_EMOJI, type JobHost } from "../mirror/hostlabel.ts";
import type { Row } from "./masterqueue-types.ts";

/** customId prefix of Running toggle buttons (Master queue: `mqrun:<show|hide>`; `!status`: `mqrun:status:…`). */
export const MQ_RUN_PREFIX = "mqrun:";

/** customId prefix of Master queue Queued toggle buttons (`mqqueued:<show|hide>`). */
export const MQ_QUEUED_PREFIX = "mqqueued:";

/** customId prefix of Master queue Paused toggle buttons (`mqpaused:<show|hide>`). */
export const MQ_PAUSED_PREFIX = "mqpaused:";

/** customId prefix of Master queue Needs Check toggle buttons (`mqcheck:<show|hide>`). */
export const MQ_CHECK_PREFIX = "mqcheck:";

/** customId prefix of Master queue Blocked toggle buttons (`mqblocked:<show|hide>`). */
export const MQ_BLOCKED_PREFIX = "mqblocked:";

/** customId prefix of Master queue Blockers toggle buttons (`mqblockers:<show|hide>`). */
export const MQ_BLOCKERS_PREFIX = "mqblockers:";

/** customId prefix of Master queue Needs you toggle buttons (`mqneeds:<show|hide>`). */
export const MQ_NEEDS_PREFIX = "mqneeds:";

export const TOGGLE_SECTIONS = ["queued", "paused", "check", "running", "blocked", "blockers", "needs"] as const;
export type ToggleSection = (typeof TOGGLE_SECTIONS)[number];
export type ToggleAction = "show" | "hide";
export type MasterToggle = { section: ToggleSection; action: ToggleAction };

const SECTION_PREFIX: Record<ToggleSection, string> = {
  running: MQ_RUN_PREFIX,
  queued: MQ_QUEUED_PREFIX,
  paused: MQ_PAUSED_PREFIX,
  check: MQ_CHECK_PREFIX,
  blocked: MQ_BLOCKED_PREFIX,
  blockers: MQ_BLOCKERS_PREFIX,
  needs: MQ_NEEDS_PREFIX,
};

const SECTION_LABEL: Record<ToggleSection, string> = {
  running: "running",
  queued: "queued",
  paused: "paused",
  check: "needs check",
  blocked: "blocked",
  blockers: "blockers",
  needs: "needs you",
};

export type MasterToggleMeta = {
  /** Number of running rows in the board input. */
  runningCount: number;
  /** Whether the Running section rendered expanded. */
  runningExpanded: boolean;
  /** Number of queued rows in the board input. */
  queuedCount: number;
  /** Whether the Queued section rendered expanded. */
  queuedExpanded: boolean;
  /** Number of paused rows in the board input. */
  pausedCount: number;
  /** Whether the Paused section rendered expanded. */
  pausedExpanded: boolean;
  /** Number of needs-check rows in the board input. */
  checkCount: number;
  /** Whether the Needs Check section rendered expanded. */
  checkExpanded: boolean;
  /** Number of blocked rows in the board input. */
  blockedCount: number;
  /** Whether the Blocked section rendered expanded. */
  blockedExpanded: boolean;
  /** Number of main-blocker lines in the board input. */
  blockersCount: number;
  /** Whether the Main blockers section rendered expanded. */
  blockersExpanded: boolean;
  /** Number of needs-you rows in the board input. */
  needsCount: number;
  /** Whether the Needs you section rendered expanded. */
  needsExpanded: boolean;
};

export const COLLAPSED_META: MasterToggleMeta = {
  runningCount: 0,
  runningExpanded: false,
  queuedCount: 0,
  queuedExpanded: false,
  pausedCount: 0,
  pausedExpanded: false,
  checkCount: 0,
  checkExpanded: false,
  blockedCount: 0,
  blockedExpanded: false,
  blockersCount: 0,
  blockersExpanded: false,
  needsCount: 0,
  needsExpanded: false,
};

export type MasterButtonDef = { customId: string; label: string; emoji: string; disabled?: boolean };

const HOSTS: [JobHost, string][] = (["rig", "boat", "mac", "vps"] as const).map((h) => [h, HOST_EMOJI[h]]);

/** Count tokens "name n" (emoji first when known), most first, then by name. Empty names count as `other`. */
export function countTokens(names: string[], emoji?: (name: string) => string | undefined): string[] {
  const counts = new Map<string, number>();
  for (const raw of names) {
    const k = raw.trim() || "other";
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, n]) => {
      const em = emoji?.(name);
      return em ? `${em} ${name} ${n}` : `${name} ${n}`;
    });
}

/**
 * Join `head` tokens (dropped from the end with "…" when too long), then `keep` tokens and `suffix`, within maxLen.
 * The keep tokens (host counts) and the suffix (dashboard link) always stay.
 */
export function fitTokens(head: string[], keep: string[], suffix: string, maxLen: number): string {
  const cap = Math.max(2, Math.floor(maxLen));
  const fit = (parts: string[]) => `${parts.join(" · ")}${suffix}`;
  const full = fit([...head, ...keep]);
  if (full.length <= cap) return full;
  const kept: string[] = [];
  for (const tok of head) {
    if (fit([...kept, tok, "…", ...keep]).length > cap) break;
    kept.push(tok);
  }
  const trimmed = fit([...kept, "…", ...keep]);
  if (trimmed.length <= cap) return trimmed;
  // Tight budget fallback: drop keep tokens before truncating suffix, so result stays <= maxLen.
  const minWithSuffix = `…${suffix}`;
  if (minWithSuffix.length <= cap) return minWithSuffix;
  return `${trimmed.slice(0, cap - 1)}…`;
}

/** Shared collapsed summary line: counts per stack, optional host counts (fixed order), then `→ [list](<dash>?tab=<tab>)`. */
function sectionSummaryLine(
  rows: (Pick<Row, "stack"> & { host?: JobHost })[],
  dash: string,
  includeHosts: boolean,
  stackEmoji?: (stack: string) => string | undefined,
  maxLen = 1700,
  tab = "running",
): string {
  if (!rows.length) return "";
  const stacks = countTokens(rows.map((r) => r.stack ?? ""), stackEmoji);
  const hosts = includeHosts
    ? HOSTS.flatMap(([h, em]) => {
        const n = rows.filter((r) => r.host === h).length;
        return n ? [`${em} ${n} ${h}`] : [];
      })
    : [];
  return fitTokens(stacks, hosts, dash ? ` → [list](<${dash}?tab=${tab}>)` : "", maxLen);
}

/** The collapsed Running line: counts per stack, then per host (fixed order), then ` → [list](<dash>?tab=running)`. */
export function runningSummaryLine(running: Pick<Row, "stack" | "host">[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  return sectionSummaryLine(running, dash, true, stackEmoji, maxLen, "running");
}

/** The collapsed Queued line: counts per stack, then ` → [list](<dash>?tab=running)` (combined Jobs tab). */
export function queuedSummaryLine(queued: Pick<Row, "stack">[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  return sectionSummaryLine(queued, dash, false, stackEmoji, maxLen, "running");
}

/** The collapsed Paused line: counts per stack, then ` → [list](<dash>?tab=running)`. */
export function pausedSummaryLine(paused: Pick<Row, "stack">[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  return sectionSummaryLine(paused, dash, false, stackEmoji, maxLen, "running");
}

/** The collapsed Needs Check line: counts per stack, then ` → [list](<dash>?tab=running)`. */
export function checkSummaryLine(check: Pick<Row, "stack">[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  return sectionSummaryLine(check, dash, false, stackEmoji, maxLen, "running");
}

/** The collapsed Blocked line: counts per stack, then ` → [list](<dash>?tab=blocked)`. */
export function blockedSummaryLine(blocked: Pick<Row, "stack">[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  return sectionSummaryLine(blocked, dash, false, stackEmoji, maxLen, "blocked");
}

/** The collapsed Main blockers line: active count + dashboard link. */
export function blockersSummaryLine(count: number, dash: string, maxLen = 1700): string {
  if (count <= 0) return "";
  const label = `${count} active ${count === 1 ? "blocker" : "blockers"}`;
  return fitTokens([label], [], dash ? ` → [list](<${dash}?tab=blocked>)` : "", maxLen);
}

/** The collapsed Needs you line: counts per stack, then ` → [list](<dash>?tab=needs)`. */
export function needsSummaryLine(needs: Pick<Row, "stack">[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  return sectionSummaryLine(needs, dash, false, stackEmoji, maxLen, "needs");
}

/**
 * Split rendered rows into pages whose joined text (`\n`) is at most `budget` chars. A single line longer than the
 * budget is cut with "…" so every page makes progress. [] for no rows. Kept for single-message `!status` replies.
 */
export function paginateRunningRows(rowLines: string[], budget: number): string[][] {
  const max = Math.max(2, Math.floor(budget));
  const pages: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const raw of rowLines) {
    const l = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
    const add = cur.length ? l.length + 1 : l.length;
    if (cur.length && len + add > max) {
      pages.push(cur);
      cur = [];
      len = 0;
    }
    len += cur.length ? l.length + 1 : l.length;
    cur.push(l);
  }
  if (cur.length) pages.push(cur);
  return pages;
}

function sectionToggleButtons(prefix: string, label: string, count: number, expanded: boolean): MasterButtonDef[] {
  if (count <= 0) return [];
  if (!expanded) return [{ customId: `${prefix}show`, label: `Show all ${label} (${count})`, emoji: "▶️" }];
  return [{ customId: `${prefix}hide`, label: `Hide ${label}`, emoji: "◀️" }];
}

/** Show all / Hide toggle button for a single Master queue section. */
export function sectionButtons(section: ToggleSection, meta: MasterToggleMeta): MasterButtonDef[] {
  switch (section) {
    case "running":
      return sectionToggleButtons(MQ_RUN_PREFIX, SECTION_LABEL.running, meta.runningCount, meta.runningExpanded);
    case "queued":
      return sectionToggleButtons(MQ_QUEUED_PREFIX, SECTION_LABEL.queued, meta.queuedCount, meta.queuedExpanded);
    case "paused":
      return sectionToggleButtons(MQ_PAUSED_PREFIX, SECTION_LABEL.paused, meta.pausedCount, meta.pausedExpanded);
    case "check":
      return sectionToggleButtons(MQ_CHECK_PREFIX, SECTION_LABEL.check, meta.checkCount, meta.checkExpanded);
    case "blocked":
      return sectionToggleButtons(MQ_BLOCKED_PREFIX, SECTION_LABEL.blocked, meta.blockedCount, meta.blockedExpanded);
    case "blockers":
      return sectionToggleButtons(MQ_BLOCKERS_PREFIX, SECTION_LABEL.blockers, meta.blockersCount, meta.blockersExpanded);
    case "needs":
      return sectionToggleButtons(MQ_NEEDS_PREFIX, SECTION_LABEL.needs, meta.needsCount, meta.needsExpanded);
  }
}

/** Running Show all / Hide toggle button for the Master queue button row. */
export function runningButtons(meta: Pick<MasterToggleMeta, "runningCount" | "runningExpanded">, prefix = MQ_RUN_PREFIX): MasterButtonDef[] {
  return sectionToggleButtons(prefix, SECTION_LABEL.running, meta.runningCount, meta.runningExpanded);
}

/** Queued Show all / Hide toggle button for the Master queue button row. */
export function queuedButtons(meta: Pick<MasterToggleMeta, "queuedCount" | "queuedExpanded">, prefix = MQ_QUEUED_PREFIX): MasterButtonDef[] {
  return sectionToggleButtons(prefix, SECTION_LABEL.queued, meta.queuedCount, meta.queuedExpanded);
}

/** True when `customId` belongs to any Master queue section toggle (or `!status` running toggle). */
export function isMasterToggleId(customId: string): boolean {
  return TOGGLE_SECTIONS.some((s) => customId.startsWith(SECTION_PREFIX[s]));
}

/** Parse a Master queue section toggle button id (`mq<section>:show|hide`); undefined for others. */
export function parseMasterToggle(customId: string): MasterToggle | undefined {
  for (const section of TOGGLE_SECTIONS) {
    const prefix = SECTION_PREFIX[section];
    if (customId.startsWith(prefix)) {
      const a = customId.slice(prefix.length);
      return a === "show" || a === "hide" ? { section, action: a } : undefined;
    }
  }
  return undefined;
}
