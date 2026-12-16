import { channelMention } from "../format/mention.ts";
export interface ForwardAttachment {
  name: string;
  url: string;
  contentType?: string | null;
}

export interface ForwardSourceMessage {
  id: string;
  channelId: string;
  content: string;
  author: { id: string; bot?: boolean };
  webhookId?: string | null;
  attachments: ForwardAttachment[];
  delete: () => Promise<unknown>;
  reply: (payload: { content: string; allowedMentions?: { parse: never[] } }) => Promise<unknown>;
}

export interface ForwardTargetMessage {
  id: string;
  channelId: string;
  url: string;
  attachments: ForwardAttachment[];
  reply: (payload: { content: string; allowedMentions?: { parse: never[] } }) => Promise<unknown>;
  raw?: unknown;
}

export interface ForwardTargetChannel {
  send: (payload: {
    content: string;
    files?: { attachment: string; name: string }[];
    allowedMentions?: { parse: never[] };
  }) => Promise<ForwardTargetMessage>;
}

export interface MasterQueueForwardConfig {
  masterQueueChannelId?: string;
  sourceChannelIds?: readonly string[];
  firstmateChannelId: string;
  ownerId: string;
}

export interface ForwardedPromptEvent {
  sourceMessageId: string;
  sourceChannelId: string;
  authorId: string;
  movedMsg: ForwardTargetMessage;
  text: string;
  attachments: { name: string; url: string }[];
  voice: boolean;
  deletedOriginal: boolean;
}

export interface MasterQueueForwardDeps {
  getFirstmateChannel: () => Promise<ForwardTargetChannel | null>;
  isVoice: (a: ForwardAttachment) => boolean;
  transcribe: (url: string) => Promise<string>;
  isIbkrInstruction?: (text: string) => boolean;
  onIbkrYield?: (text: string) => Promise<unknown> | void;
  onForwarded?: (ev: ForwardedPromptEvent) => Promise<unknown> | void;
  resolveTagReply?: (text: string) => string | undefined;
  routeToFirstmate: (
    movedMsg: ForwardTargetMessage,
    input: {
      authorId: string;
      text: string;
      attachments: { name: string; url: string }[];
      fromMasterQueue: true;
      live: true;
    },
  ) => Promise<void>;
  log: (msg: string) => void;
}

export interface MasterQueueForwardResult {
  handled: boolean;
  movedMessageId?: string;
  deletedOriginal?: boolean;
  routed?: "tag" | "firstmate" | "none";
  error?: string;
}

const DISCORD_MAX_LEN = 1990;

/**
 * Resolves all valid, non-empty source channel IDs distinct from FIRSTMATE.
 */
export function resolveForwardSourceChannelIds(cfg: MasterQueueForwardConfig): string[] {
  if (!cfg.firstmateChannelId) return [];
  const raw = [
    ...(cfg.masterQueueChannelId ? [cfg.masterQueueChannelId] : []),
    ...(cfg.sourceChannelIds ?? []),
  ];
  const out: string[] = [];
  for (const id of raw) {
    if (!id || id === cfg.firstmateChannelId) continue;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Pure guard: returns true ONLY for genuine owner messages in one of the
 * configured forward source channels (e.g. 📋-master-queue, ✅-finished-jobs,
 * 📊-usage) when distinct from FIRSTMATE.
 */
export function shouldForwardMasterQueueMessage(
  msg: Pick<ForwardSourceMessage, "channelId" | "author" | "webhookId">,
  cfg: MasterQueueForwardConfig,
): boolean {
  if (!cfg.firstmateChannelId || !msg.channelId) return false;
  if (msg.channelId === cfg.firstmateChannelId) return false;
  if (!resolveForwardSourceChannelIds(cfg).includes(msg.channelId)) return false;
  if (msg.author.bot || Boolean(msg.webhookId)) return false;
  if (msg.author.id !== cfg.ownerId) return false;
  return true;
}

/**
 * Formats the reposted message content for FIRSTMATE, preserving the owner's
 * exact text and splitting cleanly if it exceeds Discord's character limit.
 */
export function formatMovedMessageParts(
  sourceChannelId: string,
  text: string,
  hasAttachments: boolean,
): string[] {
  const prefix = `↪️ Moved from ${channelMention(sourceChannelId)}:`;
  const trimmed = text.trim();
  if (!trimmed) {
    return [hasAttachments ? `${prefix} (attachment)` : prefix];
  }
  const full = `${prefix}\n${trimmed}`;
  if (full.length <= DISCORD_MAX_LEN) return [full];
  const parts: string[] = [];
  const firstBudget = DISCORD_MAX_LEN - prefix.length - 1;
  parts.push(`${prefix}\n${trimmed.slice(0, firstBudget)}`);
  let rest = trimmed.slice(firstBudget);
  while (rest.length > 0) {
    parts.push(rest.slice(0, DISCORD_MAX_LEN));
    rest = rest.slice(DISCORD_MAX_LEN);
  }
  return parts;
}

/**
 * Moves an accidental owner message from the dedicated Master Queue channel
 * into FIRSTMATE, deletes the original ONLY after repost succeeds, and feeds
 * the moved message into the normal FIRSTMATE handling/routing pipeline.
 */
export async function forwardMasterQueueMessage(
  msg: ForwardSourceMessage,
  cfg: MasterQueueForwardConfig,
  deps: MasterQueueForwardDeps,
): Promise<MasterQueueForwardResult> {
  if (!shouldForwardMasterQueueMessage(msg, cfg)) {
    return { handled: false };
  }

  const voiceAttachments = msg.attachments.filter((a) => deps.isVoice(a));
  const rawText = msg.content.trim();
  let spoken = "";
  let voiceFailed = false;

  for (const v of voiceAttachments) {
    try {
      const t = (await deps.transcribe(v.url)).trim();
      if (t) spoken = spoken ? `${spoken}\n${t}` : t;
    } catch (e) {
      voiceFailed = true;
      deps.log(`master-queue-forward: voice ${msg.id}: ${(e as Error).message}`);
    }
  }

  const combinedText = rawText && spoken ? `${rawText}\n${spoken}` : rawText || spoken;
  const displayBody =
    rawText && spoken
      ? `${rawText}\n🎙️ ${spoken}`
      : rawText || (spoken ? `🎙️ ${spoken}` : "");

  const fm = await deps.getFirstmateChannel().catch((e: Error) => {
    deps.log(`master-queue-forward: fetch FIRSTMATE failed: ${e.message}`);
    return null;
  });
  if (!fm) {
    await msg
      .reply({
        content: "⚠️ Could not move your message to FIRSTMATE (channel unreachable). Your original message was kept here.",
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
    return { handled: true, deletedOriginal: false, routed: "none", error: "firstmate_unreachable" };
  }

  const files = msg.attachments.map((a) => ({ attachment: a.url, name: a.name }));
  const parts = formatMovedMessageParts(msg.channelId, displayBody, files.length > 0);

  let movedMsg: ForwardTargetMessage;
  try {
    movedMsg = await fm.send({
      content: parts[0]!,
      ...(files.length > 0 ? { files } : {}),
      allowedMentions: { parse: [] },
    });
    for (let i = 1; i < parts.length; i++) {
      await fm.send({ content: parts[i]!, allowedMentions: { parse: [] } });
    }
  } catch (e) {
    const errMsg = (e as Error).message;
    deps.log(`master-queue-forward: repost failed for ${msg.id}: ${errMsg}`);
    await msg
      .reply({
        content: `⚠️ Could not move your message to FIRSTMATE (${errMsg.slice(0, 150)}). Your original message was kept here.`,
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
    return { handled: true, deletedOriginal: false, routed: "none", error: errMsg };
  }

  let deletedOriginal = false;
  try {
    await msg.delete();
    deletedOriginal = true;
  } catch (e) {
    deps.log(`master-queue-forward: delete original ${msg.id} failed: ${(e as Error).message}`);
  }

  deps.log(
    `master-queue-forward: moved ${msg.id} from ${msg.channelId} (${msg.attachments.length} attachment(s), voice ${voiceAttachments.length}) → FIRSTMATE ${movedMsg.id}`,
  );

  const repostedNonVoice = movedMsg.attachments
    .filter((a) => !deps.isVoice(a))
    .map((a) => ({ name: a.name, url: a.url }));

  if (deps.onForwarded && (combinedText || repostedNonVoice.length > 0 || voiceAttachments.length > 0)) {
    try {
      await deps.onForwarded({
        sourceMessageId: msg.id,
        sourceChannelId: msg.channelId,
        authorId: msg.author.id,
        movedMsg,
        text: combinedText,
        attachments: repostedNonVoice,
        voice: voiceAttachments.length > 0,
        deletedOriginal,
      });
    } catch (e) {
      deps.log(`master-queue-forward: onForwarded ${msg.id}: ${(e as Error).message}`);
    }
  }

  if (combinedText && deps.isIbkrInstruction?.(combinedText)) {
    void Promise.resolve(deps.onIbkrYield?.(combinedText)).catch((e: Error) =>
      deps.log(`master-queue-forward: ibkrYield: ${e.message}`),
    );
  }

  const tagReply = combinedText ? deps.resolveTagReply?.(combinedText) : undefined;
  if (tagReply) {
    await movedMsg
      .reply({ content: tagReply.slice(0, DISCORD_MAX_LEN), allowedMentions: { parse: [] } })
      .catch((e: Error) => deps.log(`master-queue-forward: tag reply: ${e.message}`));
    return { handled: true, movedMessageId: movedMsg.id, deletedOriginal, routed: "tag" };
  }

  if (!combinedText && repostedNonVoice.length === 0) {
    if (voiceAttachments.length > 0) {
      await movedMsg
        .reply({
          content: voiceFailed
            ? "⚠️ I couldn't transcribe that voice message. Please type it instead."
            : "🎙️ I could not hear speech in that voice message. Please type it.",
          allowedMentions: { parse: [] },
        })
        .catch(() => undefined);
    }
    return { handled: true, movedMessageId: movedMsg.id, deletedOriginal, routed: "none" };
  }

  try {
    await deps.routeToFirstmate(movedMsg, {
      authorId: msg.author.id,
      text: combinedText,
      attachments: repostedNonVoice,
      fromMasterQueue: true,
      live: true,
    });
  } catch (e) {
    const errMsg = (e as Error).message;
    deps.log(`master-queue-forward: route failed for ${movedMsg.id}: ${errMsg}`);
    await movedMsg
      .reply({
        content: `⚠️ I moved this message to FIRSTMATE, but hit an error handling it: ${errMsg.slice(0, 300)}. Please send it again.`,
        allowedMentions: { parse: [] },
      })
      .catch(() => undefined);
    return { handled: true, movedMessageId: movedMsg.id, deletedOriginal, routed: "none", error: errMsg };
  }

  return { handled: true, movedMessageId: movedMsg.id, deletedOriginal, routed: "firstmate" };
}
