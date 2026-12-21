/**
 * Master queue trace links (card flow-unblock-engine; owner 2026-11-26 addendum,
 * https://discord.com/channels/1450000000008388608/1450000000255852544/1450000001111490560): every 🚧 Blockers row,
 * every ⛔ Blocked row and every Running row that other cards wait for ("Blocking") links its full trace page (written by
 * scripts/fm-unblock to firstmate/unblock/<id>.html) with the trace bottom line and the JEV judge verdict as emoji.
 * Source: firstmate/unblock/index.json; older than INDEX_STALE_MS or unreadable = no links (the board stays as before).
 */
import { readFileSync, statSync } from "node:fs";

export const INDEX_STALE_MS = 10 * 60_000;
export type TraceEntry = { url: string; verdict: string; judge?: string | null; blocks?: string[]; waitsFor?: string[]; holds?: number };
/** At most ONE mark, only for unusual states (owner 2026-11-26, https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001115684864):
 * ⚠️ JEV disagrees with the trace, else 🩹 stuck, else ✍️ waits on the owner. Routine states (starts, agent, running,
 * JEV ok/unclear/not judged) show only 🔎. */
function mark(e: TraceEntry): string {
  if (e.judge === "false-positive" || (e.judge === "stuck" && e.verdict !== "stuck")) return "⚠️";
  if (e.verdict === "stuck") return "🩹";
  if (e.verdict === "owner") return "✍️";
  return "";
}

let cache: { file: string; mtime: number; map: Map<string, TraceEntry> } | undefined;

/** Card id -> trace entry; empty when the index is missing, unreadable or older than INDEX_STALE_MS. */
export function readUnblockIndex(file: string, now = Date.now()): Map<string, TraceEntry> {
  try {
    const mtime = statSync(file).mtimeMs;
    if (now - mtime > INDEX_STALE_MS) return new Map();
    if (cache?.file === file && cache.mtime === mtime) return cache.map;
    const raw = JSON.parse(readFileSync(file, "utf8")) as { cards?: Record<string, TraceEntry> };
    const map = new Map(Object.entries(raw.cards ?? {}).filter(([, e]) => typeof e?.url === "string" && /^https?:\/\//.test(e.url)));
    cache = { file, mtime, map };
    return map;
  } catch {
    return new Map();
  }
}

/** `🔎 [trace](<url>)` + at most one mark (see mark()), e.g. "🔎 [trace](<…>) ✍️". The emoji stays outside the
 * link text (owner style rule 2026-11-14, test/masked-link-emoji.test.ts). */
export function traceTag(e: TraceEntry | undefined): string {
  if (!e) return "";
  const m = mark(e);
  return `🔎 [trace](<${e.url}>)${m ? ` ${m}` : ""}`;
}

/** The card id of a dashboard card URL (`…?item=<id>`). */
export function cardIdOf(url?: string): string | undefined {
  const m = url?.match(/[?&]item=([^&#]+)/);
  return m ? decodeURIComponent(m[1]!) : undefined;
}
