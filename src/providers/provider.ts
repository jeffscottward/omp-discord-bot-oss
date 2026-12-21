/**
 * Card provider-logo-emoji (owner 2026-11-22, msg 1450000001010827264): a running job shows the logo of its model's
 * maker next to the spinning gear, on the Master queue board and in the job channel name.
 * The mark follows the MODEL's maker, not the transport: antigravity-cli/claude-* is Anthropic, openrouter/openai/* is
 * OpenAI. Board rows use the custom app emojis made by scripts/make-provider-emojis.ts (ids in provider-emojis.json);
 * channel names cannot hold custom emojis, so they use a plain Unicode stand-in.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { canonicalMakerOf, type CanonicalMaker } from "../core/model-resolver.ts";
import { parseSessionEntry, readLastSessionModel, readLastSessionThinking, readSessionFastTier } from "../core/session-store.ts";

export type Maker = CanonicalMaker;
export const MAKERS: Maker[] = ["anthropic", "google", "openai", "nous", "venice", "openrouter", "local"];
/** Unknown provider -> a neutral robot (owner task step 2). */
export const UNKNOWN_MARK = "🤖";
/** Unicode stand-ins for channel names (Discord channel names cannot show custom emojis). */
export const CHANNEL_MARK: Record<Maker, string> = { anthropic: "✳️", google: "♊", openai: "🌀", nous: "🧬", venice: "🎭", openrouter: "🔀", local: "🏠" };

/** "provider/model" (or a bare model id) -> the maker of the model, or undefined when it is unknown. */
export function makerOf(model: string | undefined): Maker | undefined {
  return canonicalMakerOf(model);
}

/** App emoji markup per maker (`<:prov_anthropic:123>`); a missing entry falls back to the channel stand-in. */
export type EmojiMap = Partial<Record<Maker, string>>;

/** Board mark for a model: the maker's app emoji, else its Unicode stand-in, else 🤖. */
export function boardMark(model: string | undefined, emojis: EmojiMap): string {
  const m = makerOf(model);
  return m ? (emojis[m] ?? CHANNEL_MARK[m]) : UNKNOWN_MARK;
}

let cache: { at: number; map: EmojiMap } = { at: 0, map: {} };
/** Reads provider-emojis.json (written by scripts/make-provider-emojis.ts) at most once per minute. */
export function loadProviderEmojis(stateDir: string): EmojiMap {
  if (Date.now() - cache.at < 60_000) return cache.map;
  let map: EmojiMap = {};
  try {
    const raw = JSON.parse(readFileSync(join(stateDir, "provider-emojis.json"), "utf8")) as Record<string, unknown>;
    for (const k of MAKERS) if (typeof raw[k] === "string" && /^<a?:\w+:\d+>$/.test(raw[k] as string)) map[k] = raw[k] as string;
  } catch {
    map = {};
  }
  cache = { at: Date.now(), map };
  return map;
}

const modelCache = new Map<string, { size: number; mtimeMs: number; model: string | undefined }>();
/** Last model in a session file read from its tail: the newest assistant message's provider/model (the model that
 *  really answered, failover included), else the newest model_change entry. Cached by file size and mtime. */
export function sessionModel(file: string | undefined): string | undefined {
  if (!file) return undefined;
  let size = 0;
  let mtimeMs = 0;
  try {
    const st = statSync(file);
    size = st.size;
    mtimeMs = st.mtimeMs;
  } catch {
    return undefined;
  }
  const hit = modelCache.get(file);
  if (hit && hit.size === size && hit.mtimeMs === mtimeMs) return hit.model;
  const model = readLastSessionModel(file) ?? hit?.model;
  modelCache.set(file, { size, mtimeMs, model });
  return model;
}

/** Pure: the newest model named in JSONL session text (exported for tests). */
export function lastModel(text: string): string | undefined {
  const lines = text.split("\n");
  let errorFallback: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (!l.includes('"model"')) continue;
    const entry = parseSessionEntry(l);
    if (!entry) continue;
    if (entry.kind === "model_change") return entry.model;
    if (entry.kind === "assistant" && entry.model) {
      if (!entry.isError) return entry.model;
      errorFallback ??= entry.model;
    }
  }
  return errorFallback;
}

/** Owner 2026-11-22 (msg 1450000001019215872): one mark per thinking level; "off" has no mark (owner final pick 2026-11-22). */
export const THINK_MARK: Record<string, string> = { max: "🔥", xhigh: "🛰️", high: "🚀", medium: "🔆", low: "🔅", minimal: "▫️" };
/** Owner 2026-11-22 (card board-row-emoji-polish): no mark for an unknown thinking level, and no auto-router mark. */
export const THINK_UNKNOWN = "";
/** "high", "high (auto)" or "auto" -> its mark (no auto mark); off, auto alone or no data -> "". */
export function thinkMark(level: string | undefined): string {
  if (level === undefined || !level.trim()) return THINK_UNKNOWN;
  const m = /^\s*([a-z]+)\s*(\(auto\))?\s*$/i.exec(level);
  if (!m) return THINK_UNKNOWN;
  return THINK_MARK[m[1]!.toLowerCase()] ?? THINK_UNKNOWN;
}

/** Reply tail text: "low (auto)" -> "🔅 low", "high" -> "🚀 high", "off" -> "off" (no auto-router mark). */
export function thinkLabel(level: string): string {
  const m = /^\s*([a-z]+)\s*(\(auto\))?\s*$/i.exec(level);
  if (!m) return level;
  const lv = m[1]!.toLowerCase();
  const mark = THINK_MARK[lv] ?? "";
  return `${mark ? `${mark} ` : ""}${lv}`;
}

/**
 * Owner 2026-11-22: ⚡ = fast mode (OMP /fast: service tier priority or ultrafast) for the provider the job uses.
 * Pure on JSONL text: the newest service_tier_change entry maps provider -> tier; a tier counts when its key is the
 * transport provider or its prefix (openai -> openai-codex). Exported for tests.
 */
export function fastFromText(text: string, model: string | undefined): boolean | undefined {
  if (!model) return undefined;
  const provider = model.toLowerCase().split("/")[0] ?? "";
  let last: Record<string, unknown> | undefined;
  for (const l of text.split("\n")) {
    if (!l.includes('"service_tier_change"')) continue;
    try {
      const e = JSON.parse(l) as { type?: string; serviceTier?: unknown };
      if (e.type === "service_tier_change") last = e.serviceTier && typeof e.serviceTier === "object" ? (e.serviceTier as Record<string, unknown>) : {};
    } catch {
      /* skip a cut line */
    }
  }
  if (!last) return undefined;
  return Object.entries(last).some(([k, v]) => provider.startsWith(k.toLowerCase()) && typeof v === "string" && /^(priority|ultrafast|fast)$/i.test(v));
}

const fastCache = new Map<string, { size: number; mtimeMs: number; model: string; fast: boolean }>();
/** fastFromText over the first and last 256 KB of a session file (the tier entry sits at session start). */
export function sessionFast(file: string | undefined, model: string | undefined): boolean {
  if (!file || !model) return false;
  try {
    const st = statSync(file);
    const hit = fastCache.get(file);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.model === model) return hit.fast;
    const fast = readSessionFastTier(file, model);
    fastCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, model, fast });
    return fast;
  } catch {
    return false;
  }
}

const thinkCache = new Map<string, { size: number; mtimeMs: number; level: string | undefined }>();
/** Newest thinking level in a session file ("high", "low (auto)"), from its head and tail; cached by file size and mtime. The mirror
 *  entry often has no thinking field, so the board reads the session itself (else every row lacked a thinking mark). */
export function sessionThinking(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    const st = statSync(file);
    const hit = thinkCache.get(file);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.level;
    const level = readLastSessionThinking(file) ?? hit?.level;
    thinkCache.set(file, { size: st.size, mtimeMs: st.mtimeMs, level });
    return level;
  } catch {
    return undefined;
  }
}
