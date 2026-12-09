/**
 * fm-autogrind (owner 2026-11-07, card fm-autogrind): the fm-tick step that starts the next planned, then backlog,
 * card when a stack has a free job slot (scripts/fm-autogrind). This module reads its status file for the 📋 Master
 * queue line ("🤖 auto-started N") and owns its kill switch (~/.local/state/fm-spawn/autogrind.off): the board's
 * 🤖 toggle button writes or removes the flag, the same file `fm-autogrind --off/--on` uses.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const HOME = process.env.HOME ?? "";
const STATE = process.env.FM_SPAWN_STATE ?? join(HOME, ".local/state/fm-spawn");
export const AUTOGRIND_STATUS = join(STATE, "autogrind.json");
export const AUTOGRIND_OFF = process.env.FM_AUTOGRIND_OFF ?? join(STATE, "autogrind.off");
export const AUTOGRIND_PREFIX = "autogrind:";

export type AutogrindState = { on: boolean; started: number; cards: string[]; staleAsked: number };

/** Map of card id -> autogrind skip reason from autogrind.json (empty map when missing/unreadable). */
export function readAutogrindSkipped(status = AUTOGRIND_STATUS): Map<string, string> {
  const out = new Map<string, string>();
  try {
    const d = JSON.parse(readFileSync(status, "utf8")) as { skipped?: { card?: string; reason?: string }[] };
    for (const s of d.skipped ?? []) {
      const id = String(s.card ?? "").trim();
      const reason = String(s.reason ?? "").trim();
      if (id && reason) out.set(id, reason);
    }
  } catch {}
  return out;
}

/** Today's starts (local date) from the status file; the kill switch flag decides on/off. Missing file = 0 starts. */
export function readAutogrind(now = Date.now(), status = AUTOGRIND_STATUS, off = AUTOGRIND_OFF): AutogrindState {
  const on = !existsSync(off);
  try {
    const d = JSON.parse(readFileSync(status, "utf8")) as { today?: { date?: string; cards?: { card?: string; result?: string }[] }; skipped?: { reason?: string }[] };
    const t = new Date(now);
    const day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
    const cards = d.today?.date === day ? (d.today.cards ?? []).filter((c) => c.result === "launched" || c.result === "started").map((c) => String(c.card ?? "")) : [];
    const staleAsked = (d.skipped ?? []).filter((s) => String(s.reason ?? "").startsWith("stale setup")).length;
    return { on, started: cards.length, cards, staleAsked };
  } catch {
    return { on, started: 0, cards: [], staleAsked: 0 };
  }
}

/** The daily summary on the Master queue: one line, no card list (owner 2026-11-14: the A-Z list was not useful). */
export function autogrindLine(s: AutogrindState, dash: string): string {
  return `🤖 **Autogrind:** ${s.started} today${s.on ? "" : " · ⏸️ off"}${dash ? ` → [list](<${dash}?tab=all&by=autogrind>)` : ""}`;
}

/** The board's toggle: ⏸️ Autogrind off while on, ▶️ Autogrind on while off. */
export function autogrindButton(on: boolean): { customId: string; label: string; emoji: string } {
  // Owner 2026-11-08: the button names the ACTION (like ⏸️ Pause all); the board line shows the current state.
  return on ? { customId: `${AUTOGRIND_PREFIX}off`, label: "Pause autogrind", emoji: "⏸️" } : { customId: `${AUTOGRIND_PREFIX}on`, label: "Start autogrind", emoji: "▶️" };
}

/** Write (off) or remove (on) the kill-switch flag. Returns the new state. */
export function setAutogrind(on: boolean, who: string, off = AUTOGRIND_OFF, now = new Date()): boolean {
  if (on) rmSync(off, { force: true });
  else {
    mkdirSync(dirname(off), { recursive: true });
    writeFileSync(off, `${now.toISOString()} off by ${who} (Master queue button)\n`);
  }
  return !existsSync(off);
}
