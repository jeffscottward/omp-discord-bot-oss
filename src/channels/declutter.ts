// Card firstmate-channel-declutter (owner 2026-11-20): keep the FIRSTMATE channel short.
// - Reminders go to ⏰-reminders, rate-limit notices and rate-limited run failures go to 🚦-rate-limits.
// - /usage history and mirrored pane "terminal reply" walls of text are removed.
// - Restart notices, secure-password (secret drop) receipts and account-limit notices stay about 1 day, then go.
// Pure helpers; main.ts (hourly sweep), http.ts (/post), notify-owner.ts and scripts/firstmate-declutter.ts use them.
import { CONFIG, FIRSTMATE_CHANNEL_ID } from "../config.ts";

export type SideChannel = "reminders" | "rateLimits";

/** Where a FIRSTMATE-bound text belongs instead, or null when it stays in FIRSTMATE. */
export function sideChannelFor(text: string): SideChannel | null {
  const t = text.replace(/^[\u2063\u200b\s]+/u, "");
  if (/^⏰ Reminder\b/u.test(t)) return "reminders";
  if (/^(⏳|✅) Discord rate limit\b/u.test(t)) return "rateLimits";
  if (/^❌ \*\*Run failed\.\*\* 🚦/u.test(t)) return "rateLimits";
  return null;
}

export function sideChannelId(kind: SideChannel, cfg: { remindersChannelId?: string; rateLimitsChannelId?: string } = CONFIG): string {
  return (kind === "reminders" ? cfg.remindersChannelId : cfg.rateLimitsChannelId) ?? "";
}

/** The channel a post should go to: a FIRSTMATE post that belongs in a side channel moves there (when configured). */
export function routeFirstmate(channelId: string, text: string, cfg: { remindersChannelId?: string; rateLimitsChannelId?: string } = CONFIG, firstmateId = FIRSTMATE_CHANNEL_ID): string {
  if (!firstmateId || channelId !== firstmateId || /```ask\b/.test(text)) return channelId;
  const kind = sideChannelFor(text);
  return (kind && sideChannelId(kind, cfg)) || channelId;
}

export const TTL_MS = 24 * 3600_000;

export interface SweepMsg {
  id: string;
  authorId: string;
  content: string;
  createdMs: number;
  /** Number of component rows (buttons, menus). */
  components: number;
  /** Slash command name for an interaction reply ("usage"), else null. */
  interaction: string | null;
}

export type SweepKind = "usage" | "terminal-reply" | "reminder" | "rate-limit" | "restart-notice" | "secret-receipt" | "account-limit";

/** Kinds removed at once: they never belong in FIRSTMATE (owner 2026-11-20). */
export const NOW_KINDS: Partial<Record<SweepKind, true>> = { usage: true, "terminal-reply": true, reminder: true, "rate-limit": true };

/** Classify one bot message; null = keep. Messages with buttons are kept unless they are a known no-question kind. */
export function sweepKind(m: SweepMsg): SweepKind | null {
  const t = m.content.replace(/^[\u2063\u200b\s]+/u, "");
  const first = t.split("\n")[0] ?? "";
  if (m.interaction === "usage" || /^📊 \*\*AI usage\*\*/u.test(t)) return "usage";
  if (/^🖥️ \*\*[^*\n]+\*\* · terminal reply\n/u.test(t)) return "terminal-reply";
  const side = sideChannelFor(t);
  if (side === "reminders") return "reminder";
  if (side === "rateLimits") return "rate-limit";
  // Below: day-old notices. A message with buttons may still wait on the owner (secret drop, Approve): keep it.
  if (m.components > 0) return null;
  if (/^🔐 Received\b/u.test(t)) return "secret-receipt";
  // Exact notice wordings only (review r1): restart-when-idle.sh and the FIRSTMATE restart helpers; never a normal answer.
  if (/^(✅ \*\*Restart done\*\*|✅ Restart done\b|⚠️ \*\*Restart (failed|skipped)|❌ \*\*Restart failed|🕓 \*\*Bot restart|⚠️ (?:FIRSTMATE|Chief) restart did not finish|🔎 (?:FIRSTMATE|Chief) restart verification)/u.test(t)) return "restart-notice";
  if (/^\S{0,3}\s*\**ALL Claude accounts (are )?exhausted/iu.test(t)) return "account-limit";
  return null;
}

/** The bot messages to delete now: always-kinds at once, the rest after the TTL. Never another author's message. */
export function pickDeletions(msgs: SweepMsg[], botId: string, nowMs: number, ttlMs = TTL_MS, cfg: { remindersChannelId?: string; rateLimitsChannelId?: string } = CONFIG): { id: string; kind: SweepKind }[] {
  const out: { id: string; kind: SweepKind }[] = [];
  for (const m of msgs) {
    if (!botId || m.authorId !== botId) continue;
    const kind = sweepKind(m);
    if (!kind) continue;
    // A reminder or rate-limit notice with no side channel configured is the only copy: it gets the TTL instead.
    const homeless = (kind === "reminder" && !cfg.remindersChannelId) || (kind === "rate-limit" && !cfg.rateLimitsChannelId);
    if ((NOW_KINDS[kind] && !homeless) || nowMs - m.createdMs >= ttlMs) out.push({ id: m.id, kind });
  }
  return out;
}
