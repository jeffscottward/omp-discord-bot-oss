/**
 * Owner 2026-11-04 (card fm-asks-in-job-channels,
 * https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000406847488):
 * "Any questions have to be pushed over to those channels directly; FIRSTMATE gets a notification with a link,
 * very terse. Never print the whole question and its context in FIRSTMATE."
 *
 * - A job's /post with an ask block aimed at FIRSTMATE goes to the job's own channel (its pane's mirrored channel,
 *   the card's job channel, else the card's stack thread). FIRSTMATE's own asks (no pane/card) stay in FIRSTMATE.
 * - Every menu posted in a job channel or stack thread sends ONE silent line to FIRSTMATE with the menu link.
 */
import { channelMention } from "../format/mention.ts";
import type { StackCard } from "../router/stackcats.ts";

/**
 * Where a job's ask block goes instead of FIRSTMATE, or null (keep the caller's target). Pure.
 * `byJob` is the mirror's rig-only job lookup (mirror.byJob): Herdr pane ids repeat per machine, so a Mac caller's
 * pane is never looked up (its menu would land in a rig job's channel and the answer would reach the wrong job).
 */
export function jobAskChannel(
  who: { pane?: string; card?: string; machine?: "rig" | "mac" },
  d: { byJob: (token: string) => string | undefined; cards: StackCard[]; threads: Record<string, string>; firstmateId: string },
): string | null {
  const hit = (token: string) => {
    const id = d.byJob(token);
    return id && id !== d.firstmateId ? id : null;
  };
  if (who.pane) {
    // A named pane that is a Mac pane or has no channel yet stays in FIRSTMATE (FIRSTMATE relays as before): the card
    // fallbacks below would put the menu in another session (a rig job or the stack's own session), and the answer
    // would not reach the job that asked.
    return who.machine === "mac" ? null : hit(who.pane);
  }
  if (!who.card) return null;
  const card = d.cards.find((c) => c.id === who.card);
  if (!card) return null;
  // Card jobs are rig panes (fm-spawn). fm stores `job` as one token, a comma list or an array: the first token that
  // resolves wins.
  const tokens = (Array.isArray(card.job) ? card.job : typeof card.job === "string" ? card.job.split(",") : [])
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
  for (const t of tokens) {
    const job = hit(t);
    if (job) return job;
  }
  const t = typeof card.stack === "string" ? d.threads[card.stack] : undefined;
  return t && t !== d.firstmateId ? t : null;
}

/**
 * True when a menu in this channel needs the one-line FIRSTMATE link: a stack thread, a mirrored job channel (or a
 * thread in one), or the FIRSTMATE questions channel (card fm-asks-never-in-firstmate). Never FIRSTMATE or its other
 * threads, DMs, configured channels, or detached coordinator channels (local-omp, Venice, uncensored, unrestricted). Pure.
 */
export function needsAskLink(o: { channelId: string; firstmateId: string; dm: boolean; detached: boolean; stackThread: boolean; mirrorChannelId: string | undefined; questionsId?: string }): boolean {
  if (!o.firstmateId || o.channelId === o.firstmateId || o.dm || o.detached) return false;
  return o.stackThread || (!!o.questionsId && o.channelId === o.questionsId) || (!!o.mirrorChannelId && o.mirrorChannelId !== o.firstmateId);
}

/**
 * Owner 2026-11-15 (card fm-asks-never-in-firstmate,
 * https://discord.com/channels/1450000000008388608/1450000000801112064/1450000000809500672): "I don't think that
 * there's any situation where like I say something and [FIRSTMATE] and then like a question pops up in there. It
 * should be routed." A menu aimed at the FIRSTMATE channel itself (not its threads) goes to the questions channel.
 * Pure.
 */
export function movesToQuestions(targetId: string, firstmateId: string): boolean {
  return !!firstmateId && targetId === firstmateId;
}

/**
 * Card fm-asks-never-in-firstmate: where the answer turn of a set runs. "relay": the FIRSTMATE message the menu
 * belongs to (it still exists); "note": post one line in the relay channel and run there (the message is gone or
 * there was none); "menu": no relay, the turn runs in the menu's channel as before. Pure.
 */
export function answerAnchorPlan(relay: { channelId: string; messageId?: string } | undefined, relayMessageFound: boolean): "relay" | "note" | "menu" {
  if (!relay?.channelId) return "menu";
  return relay.messageId && relayMessageFound ? "relay" : "note";
}

/**
 * Card fm-asks-never-in-firstmate: resolve the message an answer turn runs on. `fetchMessage` returns null when the
 * message (or its channel) is gone; `sendNote` posts the "📨 Answer from" line in the relay channel and returns null
 * when it cannot (channel gone or not sendable). Every failure falls back to the menu (the old behaviour).
 */
export async function resolveAnswerAnchor<M>(
  relay: { channelId: string; messageId?: string } | undefined,
  menu: M,
  d: { fetchMessage: (channelId: string, messageId: string) => Promise<M | null>; sendNote: (channelId: string) => Promise<M | null> },
): Promise<{ anchor: M; via: "relay" | "note" | "menu" }> {
  if (answerAnchorPlan(relay, false) === "menu" || !relay) return { anchor: menu, via: "menu" };
  const found = relay.messageId ? await d.fetchMessage(relay.channelId, relay.messageId).catch(() => null) : null;
  if (answerAnchorPlan(relay, found !== null) === "relay" && found !== null) return { anchor: found, via: "relay" };
  const note = await d.sendNote(relay.channelId).catch(() => null);
  return note !== null ? { anchor: note, via: "note" } : { anchor: menu, via: "menu" };
}

/**
 * Card fm-asks-never-in-firstmate (review F10): where a menu goes when its channel refused the first message: the
 * channel that asked (relay), once (`stay` marks the retry), and only before any part was sent. Null: rethrow. Pure.
 */
export function menuFallback(o: { stay: boolean; sentAny: boolean; relay: { channelId: string } | undefined; targetId: string }): string | null {
  if (o.stay || o.sentAny || !o.relay?.channelId || o.relay.channelId === o.targetId) return null;
  return o.relay.channelId;
}

/** "📨 Answer from <#channel>: <title ≤ 60 chars> → <link>": the FIRSTMATE line an answer turn runs on. Pure. */
export function answerNoteLine(channelId: string, question: string, url: string): string {
  const flat = question.replace(/[*_`~|>]/g, "").replace(/\s+/g, " ").trim();
  const title = flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat;
  return `📨 Answer from ${channelMention(channelId)}: ${title || "question"} → ${url}`;
}

/** "❓ Open question in <#channel>: <title ≤ 60 chars> → <link>". No options, no context. Pure. */
export function askLinkLine(channelId: string, question: string, url: string): string {
  const flat = question.replace(/[*_`~|>]/g, "").replace(/\s+/g, " ").trim();
  const title = flat.length > 60 ? `${flat.slice(0, 59).trimEnd()}…` : flat;
  return `❓ Open question in ${channelMention(channelId)}: ${title || "question"} → ${url}`;
}

/** Card ux-live-proof-reply: "🔁 Notice in <#channel>:" / first line ≤ 60 chars / "→ <link>" (one per line) for a /post toJob notice. Pure. */
export function jobNoticeLine(channelId: string, text: string, url: string): string {
  const first = text.split("\n").map((l) => l.replace(/^>+\s?/, "").replace(/[*_`~━—]/g, "").replace(/\s+/g, " ").trim()).find((l) => l && !/^🤖 ?Bot restart$/.test(l)) ?? "";
  const title = first.length > 60 ? `${first.slice(0, 59).trimEnd()}…` : first;
  return `🔁 Notice in ${channelMention(channelId)}:\n${title || "notice"}\n→ ${url}`; // one item per line (owner 2026-11-15)
}

/**
 * Card delete-answered-pointers (owner 2026-11-05,
 * https://discord.com/channels/1450000000008388608/1450000000025165824/1450000000440401920): "Whenever we answer a
 * question, we should delete the open question message that points to it."
 * The menu message ids a bot pointer message links to, or null when `content` is not a pointer. Pure.
 */
export function pointerTargets(content: string): string[] | null {
  const t = content.trimStart();
  if (!t.startsWith("❓ Open question in") && !t.startsWith("⏳ Still waiting:")) return null;
  const ids = [...t.matchAll(/discord\.com\/channels\/\d+\/\d+\/(\d+)/g)].map((m) => m[1]!);
  return ids.length ? [...new Set(ids)] : null;
}

/** True when every menu the pointer links to is stale (answered, closed, or no longer known). Pure. */
export function pointerIsStale(targets: string[], staleFor: (menuMessageId: string) => boolean): boolean {
  return targets.length > 0 && targets.every(staleFor);
}
export type PointerResolution = "answered" | "closed";

/**
 * Card fm-mark-answered-pointers (owner 2026-12-03): FIRSTMATE messages are never deleted (`fm-no-deletes-all`), so
 * answered/closed pointer lines are edited in place to show they are done. Idempotent. Pure.
 */
export function formatResolvedPointer(content: string, resolution: PointerResolution = "answered"): string | null {
  const t = content.trimStart();
  if (t.startsWith("✅ Answered") || t.startsWith("✅ Closed")) return t;
  const label = resolution === "answered" ? "✅ Answered" : "✅ Closed";
  if (t.startsWith("❓ Open question in ")) {
    return `${label} in ${t.slice("❓ Open question in ".length)}`;
  }
  if (t.startsWith("⏳ Still waiting:")) {
    return `${label}:${t.slice("⏳ Still waiting:".length)}`;
  }
  return null;
}
