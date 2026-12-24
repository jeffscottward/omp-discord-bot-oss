/**
 * Card needsyou-catch-all-questions (owner 2026-12-23): menus the bot posts itself for an owner step that has none, so
 * every Needs-you row opens buttons. The row never depends on the post (src/board/needsyou.ts openCardStep).
 */
import { createHash } from "node:crypto";
import { actionSteps, isTradingCard, stepId, type FmItem } from "../board/needsyou.ts";
import type { AskQuestion } from "./ask.ts";
import { fallbackOptions, NOT_NOW_OPTION, OTHER_OPTION } from "./askgate.ts";

export const STEP_DONE = "✅ Done";
export const STEP_DROP = "❌ Not needed";
export const ASK_AGAIN = "🔁 Ask again";

const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 10);

/** The menu for a card's owner step. No "Not now": an unanswered menu simply stays on Needs you. */
export function stepQuestion(it: FmItem): AskQuestion {
  const action = (it.action ?? "").trim();
  const trading = isTradingCard(it);
  // Trading cards: no title or steps in Discord (they can carry positions or account data).
  const text = trading ? `Card ${it.id}: open the card on the dashboard and do the step it names.`
    : `${it.t ?? it.id}\n${actionSteps(action).map((x) => `👉 ${x}`).join("\n")}`;
  const choices = it.s === "open" && !trading ? fallbackOptions(action).filter((o) => o !== NOT_NOW_OPTION && o !== OTHER_OPTION) : [STEP_DONE];
  return { id: stepId(it), question: text, options: [...choices, STEP_DROP, OTHER_OPTION], multi: false };
}

/** A secret form that expired before the owner used it. */
export function expiredQuestion(name: string): AskQuestion {
  return { id: `expired-${short(name)}`, question: `The secret form "${name}" expired before you used it. Do you still want to give this secret?`, options: [ASK_AGAIN, STEP_DROP, OTHER_OPTION], multi: false };
}

const WINDOW_MS = 10 * 60_000;
const PER_WINDOW = 3;
const RETRY_MS = [60_000, 10 * 60_000, 60 * 60_000];

/** Rate limit for the bot's own posts: a grace after first sight, 3 posts per 10 min, retries after 1, 10, then 60 min. */
export class PostLimiter {
  private keys = new Map<string, { seen: number; tries: number; next: number }>();
  private recent: number[] = [];
  constructor(private graceMs: number) {}
  /** True when `key` may be posted now; counts as a try. */
  take(key: string, now: number): boolean {
    const k = this.keys.get(key) ?? { seen: now, tries: 0, next: now + this.graceMs };
    this.keys.set(key, k);
    this.recent = this.recent.filter((t) => now - t < WINDOW_MS);
    if (now < k.next || this.recent.length >= PER_WINDOW) return false;
    k.next = now + RETRY_MS[Math.min(k.tries, RETRY_MS.length - 1)]!;
    k.tries++;
    this.recent.push(now);
    return true;
  }
  /** Forget keys that are no longer open, so the same step written later starts fresh. */
  keep(keys: Iterable<string>): void {
    const live = new Set(keys);
    for (const k of this.keys.keys()) if (!live.has(k)) this.keys.delete(k);
  }
}
