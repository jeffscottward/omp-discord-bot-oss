/**
 * Maintenance pause (owner 2026-10-30, card omp-pause-button). `omp-maintenance pause` writes
 * ~/.local/state/omp-maintenance/paused.json; while it exists background and saved jobs stay queued (owner messages
 * still run, see bypassesPause; ⏸️ Pause all also sends Esc to running jobs),
 * the 📋 Master queue shows a ⏸️ line, and fm-spawn / firstmate-sweep start nothing. `omp-maintenance resume`
 * removes the flag and continues the saved sessions.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shortAge } from "../providers/shortage.ts";

export type MaintPause = { since: string; reason: string };

const HOME = process.env.HOME ?? "";
export const MAINT_FILE = process.env.OMP_MAINT_PAUSED ?? join(process.env.XDG_STATE_HOME ?? join(HOME, ".local/state"), "omp-maintenance", "paused.json");
export const MAINT_BIN = process.env.OMP_MAINT_BIN ?? join(HOME, ".local/share/harness-tick/current/harness/bin/omp-maintenance");
export const MAINT_PREFIX = "maint:";

/**
 * Card pause-resume-emergency (owner 2026-11-07): may this job start while the maintenance pause is on?
 * Yes for a live owner message, a router copy of one (`live`), and a pane-queue message the owner sent for a job
 * that ended (`live`). No for restored jobs (restart restore, auto-continue, retries) and automatic turns (`auto`).
 */
export function bypassesPause(o: { restored?: boolean; live?: boolean; auto?: boolean } | undefined): boolean {
  if (o?.auto) return false;
  return !o?.restored || Boolean(o.live);
}

/** The pause flag, or null when work is not paused. An unreadable flag still counts as paused (fail safe). */
export function readMaintPause(file = MAINT_FILE): MaintPause | null {
  if (!existsSync(file)) return null;
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as Partial<MaintPause>;
    return { since: typeof d.since === "string" ? d.since : "", reason: typeof d.reason === "string" && d.reason.trim() ? d.reason.trim() : "maintenance" };
  } catch {
    return { since: "", reason: "maintenance" };
  }
}

/**
 * One board line: "⏸️ Paused: <reason> (since 5m) …" or "" when not paused. Owner 2026-11-14 (short ages): with `now`
 * (the 📋 Master queue, re-rendered every minute) the age is bot-computed; without it (the ⏳ Queue box, which is not
 * re-rendered on a timer) Discord's live <t:…:R> stamp stays, since a static age would go stale.
 */
export function maintLine(p: MaintPause | null, now?: number): string {
  if (!p) return "";
  const t = Date.parse(p.since);
  const since = !Number.isFinite(t) ? "" : now === undefined ? ` (since <t:${Math.floor(t / 1000)}:R>)` : ` (since ${shortAge(now - t)})`;
  return `⏸️ **Paused**: ${p.reason.replace(/[\r\n]+/g, " ").slice(0, 200)}${since}. Running jobs were interrupted; background and saved jobs wait; your messages still run. Tap ▶️ Resume or use /resume-work.`;
}

/** The single button below the master board: ⏸️ Pause when running, ▶️ Resume when paused. */
export function maintButton(paused: boolean): { customId: string; label: string; emoji: string } {
  return paused ? { customId: `${MAINT_PREFIX}resume`, label: "Resume all", emoji: "▶️" } : { customId: `${MAINT_PREFIX}pause`, label: "Pause all", emoji: "⏸️" };
}

/** Owner 2026-11-01: show the master-queue button only while paused (▶️ Resume all) or while work runs (⏸️ Pause all). */
export function showMaintButton(paused: boolean, botJobs: number, tracker: unknown): boolean {
  if (paused || botJobs > 0) return true;
  const items = Array.isArray(tracker) ? tracker : ((tracker as { items?: unknown[] } | null)?.items ?? []);
  return items.some((c) => (c as { s?: string } | null)?.s === "running");
}
