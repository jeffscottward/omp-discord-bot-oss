/**
 * Reply tail (owner 2026-10-21): the model signature and the dashboard link form ONE bullet list
 * at the end of a reply, always after exactly one blank line:
 *
 *   <content>
 *
 *   - 🧠 <provider/model>
 *   - ⚓ [Open …](<url>)
 */
import { thinkLabel } from "../providers/provider.ts";
import { parseModelSpec } from "../core/model-resolver.ts";
import { parseSessionEntry, readLastSessionThinking } from "../core/session-store.ts";

export const DISCORD_MAX = 2000;

/** The bullet list; "" when there is nothing to show. */
export function buildTail(model?: string, dashLine?: string): string {
  const lines: string[] = [];
  if (model) lines.push(`- 🧠 ${model}`);
  if (dashLine) lines.push(`- ${dashLine}`);
  return lines.join("\n");
}

/**
 * Put the tail under `content` (plus `spacer` after it, the audio-player gap). When the result
 * would exceed the Discord limit, the content stays as it is and the tail is returned as its own
 * follow-up message; the tail is never dropped.
 */
export function attachTail(content: string, tail: string, spacer = "", max = DISCORD_MAX): { content: string; followup?: string } {
  if (!tail) return { content };
  const body = content.replace(/\s+$/, "");
  if (!body) return { content: tail + spacer };
  const joined = `${body}\n\n${tail}${spacer}`;
  if (joined.length <= max) return { content: joined };
  return { content: content + spacer, followup: tail };
}

/** Trading channels get table PNGs only, never a web page (owner 2026-10-21). */
const TRADING_RE = /trading|crown|market|leaps|ibkr/i;
export function isTradingChannel(
  id: string | undefined,
  names: (string | null | undefined)[],
  ids = new Set((process.env.OMP_TRADING_CHANNEL_IDS ?? "").split(/[\s,]+/).filter(Boolean)),
): boolean {
  if (id && ids.has(id)) return true;
  return names.some((n) => !!n && TRADING_RE.test(n));
}

/**
 * Owner 2026-10-31 (card reply-thinking-level): the effective thinking level of a run, shown after the model.
 * OMP writes a thinking_level_change entry at session start and again when the auto classifier picks a
 * different level for a turn, so the LAST entry is the level the final turn used. "auto" marks a router pick.
 */
export function lastThinking(file?: string, readTail?: (f: string) => string): string | undefined {
  if (!file) return undefined;
  if (!readTail) return readLastSessionThinking(file);
  let text = "";
  try {
    text = readTail(file);
  } catch {
    return undefined;
  }
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes("thinking_level_change")) continue;
    const entry = parseSessionEntry(line);
    if (entry?.kind === "thinking_level_change") return entry.formatted;
  }
  return undefined;
}

function stripThinkingSuffix(model: string): string {
  const spaceIdx = model.search(/\s/);
  if (spaceIdx > 0) {
    const head = model.slice(0, spaceIdx);
    const parsed = parseModelSpec(head);
    return parsed ? parsed.model + model.slice(spaceIdx) : model;
  }
  return parseModelSpec(model)?.model ?? model;
}

/** Owner 2026-10-31: the thinking level is its own bullet under the model ("- 🧩 thinking <level>"). */
export function modelWithThinking(model: string | undefined, thinking: string | undefined): string | undefined {
  if (!model) return model;
  if (!thinking) return model;
  const cleanModel = stripThinkingSuffix(model);
  // Owner 2026-11-22 (card provider-logo-emoji): same level marks as the board, e.g. "🔅 low".
  return `${cleanModel}\n- 🧩 thinking ${thinkLabel(thinking)}`;
}
