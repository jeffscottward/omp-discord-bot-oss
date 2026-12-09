/**
 * Card restart-flow-queue-line (owner 2026-11-14): while a bot restart is pending, the 📋 Master queue shows ONE line
 * that says it still waits, why, and what happens next. scripts/restart-when-idle.sh writes the state file at each
 * step and removes it when it exits; after a skip it keeps phase "fix" with the fix card until that card is done.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type RestartState = {
  at: string;
  phase: "gate" | "ci" | "wait" | "restarting" | "fix";
  why: string;
  sha?: string;
  round?: number;
  pid?: number;
  next?: number; // epoch seconds
  nextKind?: "giveup" | "check"; // what happens at `next` (default giveup)
  fix?: string; // fix card id
  card?: string; // card of the job that queued the restart
};

export const restartStateFile = (): string =>
  process.env.OMP_RESTART_STATE ?? join(process.env.XDG_STATE_HOME ?? join(process.env.HOME ?? "", ".local/state"), "omp-discord/restart-pending.json");

const MAX_ROUNDS = 5;
const FIX_STALE_MS = 24 * 3600_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readRestartState(file = restartStateFile()): RestartState | null {
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as RestartState;
    return d && typeof d.phase === "string" && typeof d.why === "string" ? d : null;
  } catch {
    return null;
  }
}

function hhmm(sec: number): string {
  return `<t:${Math.round(sec)}:t>`;
}

/** One line, or "" when no restart is pending (no file, waiter gone, fix card done, or a stale fix entry). */
export function restartLine(
  s: RestartState | null,
  now: number,
  o: { isAlive?: (pid: number) => boolean; cardDone?: (id: string) => boolean; cardUrl?: (id: string) => string | undefined } = {},
): string {
  if (!s) return "";
  const isAlive = o.isAlive ?? alive;
  if (s.phase === "fix") {
    if (!s.fix || o.cardDone?.(s.fix) || !(now - Date.parse(s.at) < FIX_STALE_MS)) return "";
  } else if (!s.pid || !isAlive(s.pid)) return "";
  const parts = ["🔁 **Restart queued**"];
  if (s.sha) parts.push(`\`${s.sha.slice(0, 7)}\``);
  const what: Record<RestartState["phase"], string> = {
    gate: "waiting: restart checks",
    ci: "waiting: CI pending",
    wait: "waiting:",
    restarting: "restarting now",
    fix: "waiting: fix job",
  };
  parts.push(s.phase === "wait" || s.phase === "gate" ? `waiting: ${s.why}` : s.phase === "restarting" ? what.restarting : `${what[s.phase]} (${s.why})`);
  if (s.round) parts.push(`re-check ${s.round}/${MAX_ROUNDS}`);
  if (s.next && s.phase !== "restarting") parts.push(`${s.nextKind === "check" ? "next check" : "gives up"} ${hhmm(s.next)}`);
  if (s.fix) {
    const u = o.cardUrl?.(s.fix);
    parts.push(`fix: ${u ? `[${s.fix}](<${u}>)` : `\`${s.fix}\``}`);
  }
  if (s.card) parts.push(`by \`${s.card}\``);
  return parts.join(" · ");
}
