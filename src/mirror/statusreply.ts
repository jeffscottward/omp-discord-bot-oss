/**
 * Card discord-queue-collapse (owner 2026-11-22): `!status` folds its running-jobs list to one summary line with a
 * ▶️ Show running (N) button that edits the same message in place (paged with ⬅️ Prev / Next ➡️ when the rows do not
 * fit in one Discord message) and ◀️ Hide to fold back. Buttons carry the target view and page in their customId
 * and re-read the live queue, so they keep working after a bot restart.
 */
import { MQ_RUN_PREFIX, countTokens, fitTokens, paginateRunningRows, type MasterButtonDef } from "../board/runningcollapse.ts";

export const STATUS_RUN_PREFIX = `${MQ_RUN_PREFIX}status:`;

export type StatusJobView = {
  id: number;
  label: string;
  since: number;
  /** Channel mention or "DM". */
  place: string;
  /** Stack name when routed/known, else `place`. */
  group: string;
};

export type StatusReplyOpts = {
  running: StatusJobView[];
  queued: { id: number; label: string; since: number }[];
  max: number;
  draining: boolean;
  dash: string;
  expanded?: boolean;
  page?: number;
  formatAge: (since: number) => string;
  stackEmoji?: (stack: string) => string | undefined;
  limit?: number;
};

/** One line: running jobs counted per stack (else channel), with the dashboard link. */
export function statusRunningSummary(running: StatusJobView[], dash: string, stackEmoji?: (stack: string) => string | undefined, maxLen = 1700): string {
  if (!running.length) return "";
  return fitTokens(countTokens(running.map((j) => j.group), stackEmoji), [], dash ? ` → [list](<${dash}?tab=running>)` : "", maxLen);
}

/** Queued lines, bounded so a long backlog never takes the room the running rows need. */
export function formatQueued(queued: { id: number; label: string; since: number }[], formatAge: (since: number) => string, budget = 800): string[] {
  const out: string[] = [];
  let used = 0;
  for (const [i, j] of queued.entries()) {
    const line = `⏸️ #${j.id} ${j.label} — waiting ${formatAge(j.since)}`;
    const more = `… ${queued.length - i} more queued`;
    const reserve = i + 1 < queued.length ? more.length + 1 : 0;
    if (used + line.length + 1 + reserve > budget) {
      if (budget >= more.length) out.push(more);
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

/** The `!status` view a button asks for: `show` / `hide` / `prev:<page>` / `next:<page>`; undefined for other ids. */
export function parseStatusAction(customId: string): { expanded: boolean; page: number } | undefined {
  if (!customId.startsWith(STATUS_RUN_PREFIX)) return undefined;
  const [verb, n] = customId.slice(STATUS_RUN_PREFIX.length).split(":");
  if (verb === "show") return { expanded: true, page: 0 };
  if (verb === "hide") return { expanded: false, page: 0 };
  if (verb === "prev" || verb === "next") return { expanded: true, page: Math.max(0, Number.parseInt(n ?? "", 10) || 0) };
  return undefined;
}

/** The `!status` reply, collapsed (default) or expanded and paged, with stateless button definitions. */
export function renderStatusReply(o: StatusReplyOpts): { content: string; buttons: MasterButtonDef[] } {
  const limit = o.limit ?? 1900;
  const drain = o.draining ? " (restart pending: new jobs wait)" : "";
  const baseHead = `**omp bridge** — running ${o.running.length}/${o.max}, queued ${o.queued.length}${drain}`;
  const queuedBudget = Math.min(800, Math.max(0, limit - baseHead.length - 120));
  const queuedLines = formatQueued(o.queued, o.formatAge, queuedBudget);
  const queuedLen = queuedLines.reduce((s, l) => s + l.length + 1, 0);
  if (!o.running.length) return { content: [baseHead, ...queuedLines].join("\n"), buttons: [] };
  if (!o.expanded) {
    const sum = statusRunningSummary(o.running, o.dash, o.stackEmoji, Math.max(20, limit - baseHead.length - queuedLen - 2));
    return {
      content: [baseHead, sum, ...queuedLines].join("\n"),
      buttons: [{ customId: `${STATUS_RUN_PREFIX}show`, label: `Show running (${o.running.length})`, emoji: "▶️" }],
    };
  }
  const rows = o.running.map((j) => `▶️ #${j.id} ${j.label} — ${o.formatAge(j.since)} (${j.place})`);
  const foot = o.dash ? `🗂️ [Dashboard](<${o.dash}?tab=running>)` : "";
  const pageTag = ` (page ${o.running.length}/${o.running.length})`.length;
  const budget = Math.max(20, limit - baseHead.length - pageTag - queuedLen - (foot ? foot.length + 1 : 0) - 2);
  const pages = paginateRunningRows(rows, budget);
  const total = Math.max(1, pages.length);
  const p = Math.max(0, Math.min(o.page ?? 0, total - 1));
  const head = total > 1 ? `${baseHead} (page ${p + 1}/${total})` : baseHead;
  const content = [head, ...(pages[p] ?? []), ...queuedLines, ...(foot ? [foot] : [])].join("\n");
  const buttons: MasterButtonDef[] = [{ customId: `${STATUS_RUN_PREFIX}hide`, label: "Hide", emoji: "◀️" }];
  if (total > 1) {
    buttons.push(
      { customId: `${STATUS_RUN_PREFIX}prev:${Math.max(0, p - 1)}`, label: "Prev", emoji: "⬅️", disabled: p <= 0 },
      { customId: `${STATUS_RUN_PREFIX}next:${Math.min(total - 1, p + 1)}`, label: "Next", emoji: "➡️", disabled: p >= total - 1 },
    );
  }
  return { content, buttons };
}
