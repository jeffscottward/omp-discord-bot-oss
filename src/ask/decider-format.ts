/**
 * Formatting helpers for auto-decided lines, daily digests, and backlog burndown summaries.
 *
 * Extracted from `src/decider.ts`. All public symbols remain re-exported from `src/decider.ts`.
 */
import { isCardGateQuestion } from "./card-gate.ts";
import type { DecisionEntry } from "./decisionlog.ts";
import { gateText } from "./reask.ts";

export function proseTail(text: string): string {
  const t = text
    .replace(/```[\s\S]*?(?:```|$)/g, " ")
    .split("\n")
    .filter((l) => !/^\s*>/.test(l))
    .join("\n");
  return t.slice(-600);
}

/**
 * Key of a decided question for the 24 h repeat guard. An owner-gate menu keeps its whole text (card
 * gate-menu-shortened-note-same-text): its version is at the end, and a repeat gets the approval of the first one.
 */
export function questionKey(question: string): string {
  if (isCardGateQuestion(question)) return gateText(question);
  return question.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().slice(0, 300);
}

/** Local calendar day "YYYY-MM-DD". */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export const DIGEST_HOUR = 9;

/** True when the daily digest is due: at or after DIGEST_HOUR local time and not posted yet today. */
export function digestDue(now: number, lastAt: number | undefined): boolean {
  return new Date(now).getHours() >= DIGEST_HOUR && (lastAt === undefined || localDay(lastAt) !== localDay(now));
}

const short = (s: string, n: number) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The 🤖 line for decided questions (one entry per question, Discord markdown). Callers redact the result. */
export function decidedLine(items: { question: string; choice: string; why: string; sources?: string[] }[], rule = "Owner rule 2026-11-19: agents decide non-gate questions."): string {
  const rows = items.map((it) => {
    const src = it.sources?.length ? `; sources: ${it.sources.map((s) => short(s, 120)).join(", ")}` : "";
    return `🤖 decided: **${short(it.choice, 200)}**, because ${short(it.why, 300)}${src}\n   ↳ *${short(it.question.replace(/[*_`]/g, ""), 220)}*`;
  });
  return `${rows.join("\n")}\n-# ${rule} Tap ↩️ Reverse to answer it yourself.`.slice(0, 1990);
}

/** The daily digest text for Chief (decisions since `since`), or null when there were none. Callers redact it. */
export function digestText(entries: DecisionEntry[], since: number, guildId: string): string | null {
  const recent = entries.filter((e) => e.at > since).sort((a, b) => a.at - b.at);
  if (!recent.length) return null;
  const n = (k: DecisionEntry["kind"]) => recent.filter((e) => e.kind === k).length;
  const decided = recent.filter((e) => e.kind !== "owner");
  const rev = decided.filter((e) => e.reversedAt).length;
  const lines = decided.slice(-15).map((e) => {
    const link = e.messageId ? ` [open](<https://discord.com/channels/${guildId}/${e.channelId}/${e.messageId}>)` : "";
    return `• ${e.reversedAt ? "↩️ " : ""}${e.card ? `\`${e.card}\` ` : ""}${short(e.choice, 80)}: ${short(e.question, 90)}${link}`;
  });
  const more = decided.length > 15 ? `\n…and ${decided.length - 15} earlier` : "";
  const repeatWarnLine = n("repeat-warn") > 0 ? `- 🔁 repeat warnings: ${n("repeat-warn")}\n` : "";
  return (
    `🤖 **Auto-decider since the last digest:** ${decided.length} decision${decided.length === 1 ? "" : "s"}\n` +
    `- ✅ picked: ${n("pick")}\n- 🧭 sent back to the job to decide: ${n("delegate")}\n- 📚 decided by a job: ${n("agent")}\n` +
    repeatWarnLine +
    `- ✍️ kept for you (hard gate): ${n("owner")}\n- ↩️ reversed by you: ${rev}\n` +
    lines.join("\n") +
    more
  ).slice(0, 1990);
}

/** Risk values that name one of the six owner gates (owner 2026-11-19); engine-deploy is a hard limit. */
export const OWNER_GATE_RISKS = ["orders", "arming", "risk-settings", "money", "secrets", "destructive", "paid-cost"];

/** The card fields the burn-down line reads (items.json). */
export interface BurndownCard {
  id?: string;
  s?: string;
  n?: string;
  risk?: string;
  created?: number;
  doneAt?: number | string;
  foundBy?: string;
}

/** Creation time: the `created` field (mc add since 2026-11-20); 0 when unknown. `hist` is no creation record: mc add
 * writes no hist row, so its first row is the first later edit (review r1). */
export function createdMs(c: BurndownCard): number {
  return typeof c.created === "number" && c.created > 0 ? c.created : 0;
}

/**
 * Daily burn-down line for Chief (card backlog-burndown-autodecide, owner 2026-11-20): cards created and done in
 * (since, now], the backlog + planned size and its change since the last line, and how many of them a six-gate risk
 * holds. Pure; `prevSize` undefined = first line.
 */
export function burndownLine(items: BurndownCard[], prevSize: number | undefined, since: number, now: number): { text: string; size: number } {
  const inWin = (t: number) => t > since && t <= now;
  const created = items.filter((c) => inWin(createdMs(c)));
  const byJobs = created.filter((c) => c.foundBy).length;
  const done = items.filter((c) => c.s === "done" && inWin(Number(c.doneAt) || 0));
  const bot = done.filter((c) => /^🤖 (?:closed|merged into)/u.test(String(c.n ?? ""))).length;
  const open = items.filter((c) => c.s === "backlog" || c.s === "planned");
  const gated = open.filter((c) => c.risk && OWNER_GATE_RISKS.includes(c.risk)).length;
  const delta = prevSize === undefined ? "first line" : `${open.length - prevSize >= 0 ? "+" : ""}${open.length - prevSize} since the last line`;
  const day = localDay(now).slice(5);
  const text =
    `📉 Burn-down ${day}: +${created.length} created${byJobs ? ` (${byJobs} by jobs)` : ""}, ` +
    `-${done.length} done${bot ? ` (${bot} closed or merged by 🤖)` : ""}; ` +
    `backlog + planned ${open.length} (${delta}); ${gated} held by an owner gate.`;
  return { text, size: open.length };
}
