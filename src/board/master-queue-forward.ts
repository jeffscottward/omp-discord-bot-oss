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
  masterQueueChannelId: string;
  firstmateChannelId: string;
  ownerId: string;
}

export interface MasterQueueForwardDeps {
  getFirstmateChannel: () => Promise<ForwardTargetChannel | null>;
  isVoice: (a: ForwardAttachment) => boolean;
  transcribe: (url: string) => Promise<string>;
  isIbkrInstruction?: (text: string) => boolean;
  onIbkrYield?: (text: string) => Promise<unknown> | void;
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
 * Pure guard: returns true ONLY for genuine owner messages in the dedicated
 * Master Queue channel when it is distinct from FIRSTMATE.
 */
export function shouldForwardMasterQueueMessage(
  msg: Pick<ForwardSourceMessage, "channelId" | "author" | "webhookId">,
  cfg: MasterQueueForwardConfig,
): boolean {
  if (!cfg.masterQueueChannelId || !cfg.firstmateChannelId) return false;
  if (cfg.masterQueueChannelId === cfg.firstmateChannelId) return false;
  if (msg.channelId !== cfg.masterQueueChannelId) return false;
  if (msg.author.bot || Boolean(msg.webhookId)) return false;
  if (msg.author.id !== cfg.ownerId) return false;
  return true;
}

/**
 * Formats the reposted message content for FIRSTMATE, preserving the owner's
 * exact text and splitting cleanly if it exceeds Discord's character limit.
 */
export function formatMovedMessageParts(
  masterQueueChannelId: string,
  text: string,
  hasAttachments: boolean,
): string[] {
  const prefix = `↪️ Moved from ${channelMention(masterQueueChannelId)}:`;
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
  const parts = formatMovedMessageParts(cfg.masterQueueChannelId, displayBody, files.length > 0);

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
    `master-queue-forward: moved ${msg.id} (${msg.attachments.length} attachment(s), voice ${voiceAttachments.length}) → FIRSTMATE ${movedMsg.id}`,
  );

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

  const repostedNonVoice = movedMsg.attachments
    .filter((a) => !deps.isVoice(a))
    .map((a) => ({ name: a.name, url: a.url }));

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
