/**
 * NYSE calendar (card flow-unblock-engine, owner 2026-11-26): the TypeScript reader of config/nyse-calendar.json, the
 * one runtime table that scripts/fm_gates.py reads too (close_min, market_hours, service_start_ok, window_open). A day
 * outside the table, or an unreadable table, counts as a trading day with a 16:00 close (the rule before the table), so a
 * missing year can only hold a card longer. Times are America/New_York.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Market hours start 1 h before the 09:30 open (owner 2026-11-16). */
export const PREOPEN_MIN = 8 * 60 + 30;
export const CLOSE_MIN = 16 * 60;
export const EARLY_CLOSE_MIN = 13 * 60;

type Table = { holidays: Set<string>; early: Set<string>; years: number[] };
export const CALENDAR_FILE = process.env.FM_NYSE_CALENDAR || join(import.meta.dir, "..", "..", "config", "nyse-calendar.json");

/** The table; empty sets when it cannot be read. */
export function readCalendar(file = CALENDAR_FILE): Table {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { holidays: Record<string, unknown>; earlyCloses: Record<string, unknown> };
    // Same rule as fm_gates.calendar(): one bad entry drops the whole table (fail closed, both readers agree).
    const ok = (v: unknown) => Array.isArray(v) && v.every((d) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)));
    if (!Object.values(raw.holidays).every(ok) || !Object.values(raw.earlyCloses).every(ok)) throw new Error("bad NYSE table");
    return { holidays: new Set(Object.values(raw.holidays).flat() as string[]), early: new Set(Object.values(raw.earlyCloses).flat() as string[]), years: Object.keys(raw.holidays).map(Number) };
  } catch {
    return { holidays: new Set(), early: new Set(), years: [] };
  }
}
const TABLE = readCalendar();

const ET = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false });
/** Wall-clock ET date ("YYYY-MM-DD"), weekday (0 = Monday, as Python's date.weekday()) and minute of an epoch time. */
export function etClock(ms: number): { date: string; weekday: number; min: number } {
  const p: Record<string, string> = {};
  for (const x of ET.formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday ?? ""), min: (Number(p.hour) % 24) * 60 + Number(p.minute) };
}

/** fm_gates.close_min: the close of that ET day in minutes (13:00 on early-close days), null when closed all day. */
export function closeMin(date: string, weekday: number, t: Table = TABLE): number | null {
  if (weekday >= 5 || t.holidays.has(date)) return null;
  return t.early.has(date) ? EARLY_CLOSE_MIN : CLOSE_MIN;
}

/** fm_gates.market_hours: 08:30 to the close ET on an NYSE trading day (the owner's "market hours", 2026-11-16). */
export function marketHours(ms: number, t: Table = TABLE): boolean {
  const c = etClock(ms);
  const close = closeMin(c.date, c.weekday, t);
  return close !== null && c.min >= PREOPEN_MIN && c.min < close;
}

/** fm_gates.service_start_ok: closed-market day, after the close, or 00:00-04:00 when the day before had a session. */
export function serviceStartOk(ms: number, t: Table = TABLE): boolean {
  const c = etClock(ms);
  const close = closeMin(c.date, c.weekday, t);
  if (close === null || c.min >= close) return true;
  if (c.min >= 4 * 60) return false;
  const prev = new Date(Date.parse(`${c.date}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  return closeMin(prev, (c.weekday + 6) % 7, t) !== null;
}

/** fm_gates.window_open: unknown names are never open (fail closed). */
export function windowOpen(name: string, ms: number, t: Table = TABLE): boolean {
  if (name === "remote-vps-deploy") return serviceStartOk(ms, t);
  if (name === "market-closed") return !marketHours(ms, t);
  return false;
}

/** Today's core-session close as "HH:MM" ET (13:00 on early-close days, else 16:00); null on a closed-market day. */
export function closeLabel(ms: number, t: Table = TABLE): string | null {
  const c = etClock(ms);
  const close = closeMin(c.date, c.weekday, t);
  return close === null ? null : `${String(Math.floor(close / 60)).padStart(2, "0")}:${String(close % 60).padStart(2, "0")}`;
}
