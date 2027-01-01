/**
 * Discord category overflow selection, server channel sweep, config persistence, and rate-limit guards.
 *
 * Extracted from `src/mirror.ts`. All public symbols remain re-exported from `src/mirror.ts`.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Guild } from "discord.js";
import { CONFIG, CONFIG_FILE, MC_DIR } from "../config.ts";
import { routerConfig, type StackDef } from "../router/router.ts";
import { catalogMtime, loadCatalog } from "../router/stackcatalog.ts";
import { parseStackCategories, type StackCard } from "../router/stackcats.ts";
import type { Machine, ServerSweepResult } from "./mirror-types.ts";

const PEER = CONFIG.mirror.peers[0];
export const DEFAULT_BOAT_PS_CMD = "out=$(ps -eo args) || exit 1; printf '%s\n' \"$out\" | grep -E '[fm][mc]-(boat|mac)-worker' || true";

export const HOSTS: { machine: Machine; ssh: string | null; herdr: string; psCmd?: string }[] = [
  { machine: "rig", ssh: null, herdr: "herdr" },
  ...(PEER ? [{ machine: "mac" as const, ssh: PEER.ssh, herdr: PEER.herdr }] : []),
];
/** Discord category ids (this machine's panes, the peer's panes, 📦 Archive) from config.mirror.categories. */
export const CATEGORY_IDS = { rig: CONFIG.mirror.categories.local, mac: CONFIG.mirror.categories.peer, archive: CONFIG.mirror.categories.archive } as const;
/** Archive categories in order (📦 Archive, 📦 Archive 2, …): config.mirror.categories.archive + config.mirror.archives. */
export const ARCHIVE_IDS: string[] = [CONFIG.mirror.categories.archive, ...CONFIG.mirror.archives].filter(Boolean);
/** Discord allows at most 50 channels in one category. */
export { CATEGORY_LIMIT } from "../channels/archivelimit.ts";
import { CATEGORY_LIMIT } from "../channels/archivelimit.ts";
/** First archive category with room (fewer than 50 channels); undefined when all are full. */
export function pickArchive(ids: string[], count: (id: string) => number): string | undefined {
  return ids.find((id) => count(id) < CATEGORY_LIMIT);
}
/** Overflow categories for this machine's live pane channels (config.mirror.overflow), used in order. */
export const OVERFLOW_IDS: string[] = CONFIG.mirror.overflow.filter(Boolean);
/** Overflow categories for the Mac's live pane channels (config.mirror.overflowMac). */
export const OVERFLOW_IDS_MAC: string[] = (CONFIG.mirror.overflowMac ?? []).filter(Boolean);
export const overflowList = (m: string): string[] => (m === "rig" ? OVERFLOW_IDS : OVERFLOW_IDS_MAC);
export const overflowKey = (m: string): "overflow" | "overflowMac" => (m === "rig" ? "overflow" : "overflowMac");
/** First pane category with room: the machine's own category, then its overflow categories. */
export function pickPaneCategory(ids: string[], count: (id: string) => number): string | undefined {
  return ids.find((id) => count(id) < CATEGORY_LIMIT);
}
/** Discord allows at most 500 channels (categories included) in one server; keep a margin. */
export const GUILD_CHANNEL_LIMIT = 500;
/** After a failed overflow-category create, wait this long before the next try (no create storm). */
export const OVERFLOW_RETRY_MS = 60 * 60_000;
/** Name of the next overflow category: "🖥️ Rig" + 3 categories so far -> "🖥️ Rig 4". */
export function overflowName(baseName: string, existing: number): string {
  return `${baseName.replace(/\s+\d+$/, "")} ${existing + 1}`;
}
/** Owner 2026-10-30 (card bot-upgrades-1030): at least this long between two category creates (one at a time). */
export const STACK_CATEGORY_GAP_MS = 60_000;
/** Channel moves into stack categories per sync pass (no PATCH burst). */
export const MOVES_PER_PASS = 5;
/**
 * Owner 2026-11-07 (card server-full-auto-drop): "Always use a Discord channel. ALWAYS. If at capacity, make a new
 * category; if the server is full, run a sweep and drop the 10 oldest channels." A create at or above
 * SERVER_SWEEP_AT server channels (or one Discord refuses with SERVER_FULL_RE) first runs the sweep, then creates at once.
 */
export const SERVER_SWEEP_AT = GUILD_CHANNEL_LIMIT - 5;
/** Never more than this many channels per sweep (owner rule). */
export const SERVER_SWEEP_MAX = 10;
/** At most one sweep per this window: a sweep that freed nothing (or a full server again) waits for the next one. */
export const SERVER_SWEEP_GAP_MS = 10 * 60_000;
/** Discord 30013: "Maximum number of server channels reached (500)" (older wording: "guild channels"). */
export const SERVER_FULL_RE = /maximum number of (server|guild) channels/i;
/** Server channels that count toward the 500 limit (threads do not; the cache also holds active threads). */
export function serverChannelCount(guild: Guild): number {
  return [...guild.channels.cache.values()].filter((c) => !c.isThread?.()).length;
}
/** Parse `purge-archive.py --json` stdout (lines such as "skip ...: already gone" may come before the JSON). */
export function parseSweepOutput(out: string): ServerSweepResult {
  const at = out.startsWith("{") ? 0 : out.indexOf("\n{");
  if (at < 0) throw new Error("no JSON in the purge-archive output");
  const j = JSON.parse(out.slice(at)) as { dryRun?: boolean; deletedIds?: unknown; deletedNames?: unknown };
  if (j.dryRun) return { ids: [], names: [] };
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { ids: strs(j.deletedIds), names: strs(j.deletedNames) };
}
/**
 * The ids/names a sweep run deleted: its JSON (stdout) plus the "dropped <id> <name>" stderr lines, which name
 * what went even when the run died before its JSON (timeout, crash). `parsed`: the JSON was readable.
 */
export function parseSweepRun(out: string, err: string): { r: ServerSweepResult; parsed: boolean } {
  let r: ServerSweepResult = { ids: [], names: [] };
  let parsed = true;
  try {
    r = parseSweepOutput(out);
  } catch {
    parsed = false;
  }
  for (const m of err.matchAll(/^dropped (\d+) (.*)$/gm)) {
    if (r.ids.includes(m[1]!)) continue;
    r.ids.push(m[1]!);
    r.names.push(m[2]!);
  }
  return { r, parsed };
}
/**
 * Run scripts/purge-archive.py --drop-oldest N --json (protected channels are never picked; JSON + HTML copy first).
 * `hold`: channel ids the bot uses right now (live panes, panes matched again in this pass): always kept, even
 * before agents.json on disk says so (review 2026-11-07).
 */
export function runServerSweep(hold: string[] = [], n = SERVER_SWEEP_MAX, timeoutMs = 5 * 60_000): Promise<ServerSweepResult> {
  const script = join(import.meta.dir, "..", "..", "scripts", "purge-archive.py");
  const { promise, resolve, reject } = Promise.withResolvers<ServerSweepResult>();
  const args = ["-B", script, "--drop-oldest", String(Math.min(n, SERVER_SWEEP_MAX)), "--json", ...(hold.length ? ["--hold", hold.join(",")] : [])];
  const child = spawn("python3", args, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  child.on("error", (e) => {
    clearTimeout(timer);
    reject(e);
  });
  child.on("close", (code) => {
    clearTimeout(timer);
    const { r, parsed } = parseSweepRun(out, err);
    if ((code === 0 && parsed) || r.ids.length) resolve(r);
    else reject(new Error(`purge-archive exited ${code}${parsed ? "" : " without JSON"}: ${err.trim().slice(-200)}`));
  });
  return promise;
}
/** Every pane category in config.json: both machines' categories, their overflow and the stack categories. */
export function paneCategoryIds(): Set<string> {
  const stackIds = Object.values(parseStackCategories(CONFIG.mirror.stackCategories)).flat();
  return new Set([CATEGORY_IDS.rig, CATEGORY_IDS.mac, ...OVERFLOW_IDS, ...OVERFLOW_IDS_MAC, ...stackIds].filter(Boolean));
}

let stackCache: { at: number; stacks: StackDef[] } | null = null;
/** Stacks for the split: code defaults + legacy config router.stacks + the catalog; re-read when the catalog changes. */
export function defaultStacks(): StackDef[] {
  const at = catalogMtime();
  if (!stackCache || stackCache.at !== at) stackCache = { at, stacks: routerConfig(CONFIG.router, loadCatalog().stacks).stacks };
  return stackCache.stacks;
}
let cardCache: { file: string; at: number; cards: StackCard[] } | null = null;
/** Chief cards (items.json, read-only); re-read when the file changes. Unreadable: no cards. */
export function defaultCards(): StackCard[] {
  const file = process.env.OMP_MC_ITEMS ?? join(MC_DIR, "items.json");
  try {
    const at = statSync(file).mtimeMs;
    if (cardCache?.file === file && cardCache.at === at) return cardCache.cards;
    const d: unknown = JSON.parse(readFileSync(file, "utf8"));
    const items = d && typeof d === "object" && "items" in d && Array.isArray(d.items) ? (d.items as StackCard[]) : [];
    cardCache = { file, at, cards: items.filter((x) => x && typeof x === "object") };
    return cardCache.cards;
  } catch {
    return [];
  }
}
/**
 * Owner 2026-10-28: save the overflow category list in config.json `mirror.overflow` (backup first, 0600,
 * tmp + rename), so a category the mirror created stays in use after a restart.
 */
export function saveOverflowIds(ids: string[], file = CONFIG_FILE, key: "overflow" | "overflowMac" = "overflow"): void {
  saveMirrorValue(key, [...ids], file);
}
/** Save one `mirror.<key>` value in config.json (backup first, 0600, tmp + rename). */
export function saveMirrorValue(key: string, value: unknown, file = CONFIG_FILE): void {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object") throw new Error("config.json is not an object");
  const cfg = raw as Record<string, unknown>; // parsed config object; only `mirror` is read and replaced
  const mirror = cfg.mirror && typeof cfg.mirror === "object" ? (cfg.mirror as Record<string, unknown>) : {};
  cfg.mirror = { ...mirror, [key]: value };
  writeFileSync(`${file}.before-overflow-${Date.now()}`, readFileSync(file), { mode: 0o600 });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
/**
 * Owner 2026-10-24: a channel create that Discord rate-limits for longer than this fails at once (discord.js
 * `rejectOnRateLimit`, set in main.ts). Before, the sync awaited an 11-17 h wait and stopped mirroring.
 */
export const CREATE_WAIT_MAX_MS = 60_000;
/** Card mirror-topic-edit-stall: a 429 for only one kind of edit has its wait in retryAfter; timeToReset is then about 1 s. */
type RateLimitTimes = { timeToReset: number; retryAfter?: number };
const waitMs = (d: RateLimitTimes) => Math.max(d.timeToReset, d.retryAfter ?? 0);
export function rejectLongChannelCreate(d: RateLimitTimes & { method: string; route: string }): boolean {
  // Owner 2026-10-30: thread creates (🧵 jobs fallback) also fail at once instead of waiting hours inside sync.
  return d.method.toUpperCase() === "POST" && (d.route === "/guilds/:id/channels" || d.route === "/channels/:id/threads") && waitMs(d) > CREATE_WAIT_MAX_MS;
}
/** A discord.js RateLimitError (thrown because of rejectOnRateLimit): its wait in ms, else null. */
export function rateLimitWait(err: unknown): number | null {
  const e = err as Partial<RateLimitTimes> & { name?: unknown };
  return typeof e?.timeToReset === "number" && String(e.name ?? "").startsWith("RateLimitError") ? waitMs({ timeToReset: e.timeToReset, retryAfter: e.retryAfter }) : null;
}
/** Channels the mirror leaves alone (owner 2026-10-19: channels switched to the local model). */
export const DETACHED_CHANNEL_IDS = new Set<string>([...CONFIG.localOmpChannelIds, ...CONFIG.veniceChannelIds, ...CONFIG.uncensoredChannelIds, ...CONFIG.unrestrictedChannelIds]);
