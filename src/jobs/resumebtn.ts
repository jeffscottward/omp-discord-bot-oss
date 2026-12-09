/**
 * ▶️ Resume buttons (owner 2026-10-30, card discord-resume-buttons).
 * 1. The "🛑 Stopped." reply gets ▶️ Resume: it continues the SAME session with RESUME_TEXT (the original prompt is not resent).
 * 2. The ⏸️ pause notice gets ▶️ Resume: it calls maintAction(i, "resume", …) through the existing maint:resume button id.
 */
import { maintButton } from "../ops/maintpause.ts";

export const RESUME_PREFIX = "resume:";
export const RESUME_TEXT = "Continue where you stopped.";

export type ResumeDecision<J> = { kind: "denied" } | { kind: "gone" } | { kind: "run"; job: J; text: string };

/** Decide what a ▶️ Resume tap on a Stopped reply does. Only the owner, only on the bot's own message. */
export function resumeDecision<J>(jobs: Map<string, J>, customId: string, userId: string, ownerId: string, onBotMessage: boolean): ResumeDecision<J> {
  if (userId !== ownerId || !onBotMessage) return { kind: "denied" };
  const job = jobs.get(customId.slice(RESUME_PREFIX.length));
  if (!job) return { kind: "gone" };
  return { kind: "run", job, text: RESUME_TEXT };
}

/** The pause notice text plus its ▶️ Resume button (same id as the master-board button, so the same maintAction path runs). */
export function pauseNotice(why: string): { content: string; button: { customId: string; label: string; emoji: string } } {
  return { content: `⏸️ Paused: ${why}. Running jobs get Esc and their cards are set paused; background and saved jobs wait; your messages still run. A count follows in FIRSTMATE. Tap ▶️ Resume or use /resume-work.`, button: maintButton(true) };
}

export const STOPPED_BUTTON_PREFIXES = [RESUME_PREFIX, "undo:", "dump:", "dumpok:", "dumpno:"] as const;

export type EditableStoppedMessage = {
  id: string;
  channelId?: string;
  components?: readonly unknown[];
  edit: (opts: { components: [] }) => Promise<unknown>;
};

export function isStoppedActionCustomId(customId: string | null | undefined): boolean {
  if (!customId) return false;
  return STOPPED_BUTTON_PREFIXES.some((prefix) => customId.startsWith(prefix));
}

export function hasStoppedActionButtons(msg: { components?: readonly unknown[] } | null | undefined): boolean {
  if (!msg?.components?.length) return false;
  const visit = (node: unknown): boolean => {
    if (!node || typeof node !== "object") return false;
    const rec = node as { customId?: unknown; components?: unknown };
    if (typeof rec.customId === "string" && isStoppedActionCustomId(rec.customId)) return true;
    if (Array.isArray(rec.components)) return rec.components.some(visit);
    return false;
  };
  return msg.components.some(visit);
}

export async function clearStoppedButtonsOnQuoteSteer<
  J extends { msg: { channelId: string }; stopMsg?: EditableStoppedMessage },
>(opts: {
  msg: { author: { id: string; bot?: boolean }; channelId: string; reference?: { messageId?: string | null } | null };
  ownerId: string;
  stoppedJobs: Map<string, J>;
  fetchMessage?: (messageId: string) => Promise<EditableStoppedMessage | null>;
  log?: (line: string) => void;
}): Promise<number> {
  const { msg, ownerId, stoppedJobs, fetchMessage, log } = opts;
  if (msg.author.id !== ownerId || msg.author.bot) return 0;
  const refId = msg.reference?.messageId;
  if (!refId) return 0;

  const targets = new Map<string, EditableStoppedMessage>();
  for (const [jobId, entry] of stoppedJobs) {
    if (entry.msg.channelId === msg.channelId || entry.stopMsg?.channelId === msg.channelId) {
      stoppedJobs.delete(jobId);
      if (entry.stopMsg) targets.set(entry.stopMsg.id, entry.stopMsg);
    }
  }

  if (fetchMessage && !targets.has(refId)) {
    const fetched = await fetchMessage(refId).catch(() => null);
    if (fetched && hasStoppedActionButtons(fetched)) {
      targets.set(fetched.id, fetched);
    }
  }

  let cleared = 0;
  for (const target of targets.values()) {
    if (target.components && target.components.length > 0 && !hasStoppedActionButtons(target)) continue;
    try {
      await target.edit({ components: [] });
      cleared++;
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e);
      log?.(`clearStoppedButtonsOnQuoteSteer: edit ${target.id} failed: ${errMsg}`);
    }
  }
  return cleared;
}
