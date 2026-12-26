/**
 * What an owner turn refers to: the replied-to message as quote input, and the open-item hold on idle-archive menus
 * (owner 2026-12-26, card idle-ask-skip-open-items). Extracted from `src/main.ts` (P0-2).
 */
import type { Client, Message } from "discord.js";
import type { AskQuestion, AskStore } from "../ask/ask.ts";
import { idleHold, isIdleArchiveText, withoutHeldOptions, type OpenItemDeps } from "../channels/openitem.ts";
import { isLightMessageText } from "../router/fastroute.ts";
import { messageText } from "../security/policy.ts";

const QUIET = { flags: 4 | 4096, allowedMentions: { parse: [] } } as const; // SuppressEmbeds | SuppressNotifications

export interface TurnContextDeps {
  client: Client;
  ownerId: string;
  guildId: string;
  trackerFile: string;
  token: () => string;
  isLight: (messageId: string) => boolean;
  asks: Pick<AskStore, "openSets" | "closedSets">;
  entries: () => OpenItemDeps["entries"];
  log: (msg: string) => void;
  /** Test seam for the Discord reads of the hold. */
  check?: Parameters<typeof idleHold>[2];
}

export function createTurnContext(d: TurnContextDeps) {
  const noticed = new Set<string>();
  // Threads are no known channels: linkedThreads() must look up the channel of a thread that a card links.
  const holdDeps = (): OpenItemDeps => ({
    token: d.token(),
    trackerFile: d.trackerFile,
    channels: [...(d.client.guilds.cache.get(d.guildId)?.channels.cache.values() ?? [])].filter((c) => !c.isThread()).map((c) => ({ id: c.id, name: c.name })),
    entries: d.entries(),
  });

  /** Card discord-quote-reply-context: the replied-to message as quote input, fetched by id (works after a voice swap). */
  async function fetchQuoted(channelId: string, messageId: string): Promise<{ content: string; author: string; self: boolean; url: string } | null> {
    const ch = await d.client.channels.fetch(channelId).catch(() => null);
    const ref = ch?.isTextBased() ? await ch.messages.fetch(messageId).catch(() => null) : null;
    if (!ref) return null;
    const byBot = ref.author.id === d.client.user?.id;
    const self = byBot || ref.author.id === d.ownerId;
    const isLight = byBot && (d.isLight(ref.id) || isLightMessageText(ref.content));
    const author = self
      ? (ref.author.id === d.ownerId ? "the owner" : isLight ? "the quick-chat responder (no tools, separate from main session)" : "the bot")
      : `${ref.webhookId ? "webhook" : ref.author.bot ? "bot" : "user"} ${ref.author.username}`;
    let content = messageText({ content: ref.content, embeds: ref.embeds, attachmentNames: [...ref.attachments.values()].map((x) => x.name) });
    // A typed reply to a closed idle-archive menu reaches the session only as a quote. The note goes first: quotes are cut.
    if (byBot && ref.content.includes("❓") && isIdleArchiveText(content)) {
      const r = await idleHold(content, holdDeps(), d.check);
      content = `${r.note}\n${content}`;
      // One turn can read its quote twice (routing and run): the owner gets the line once per menu.
      if (r.notice && !noticed.has(ref.id)) {
        noticed.add(ref.id);
        await tell(ref, r.notice);
      }
    }
    return { content, author, self, url: ref.url };
  }

  async function tell(msg: Message, notice: string): Promise<void> {
    d.log(`idle-archive answer: ${notice}`);
    if (msg.channel.isSendable()) await msg.channel.send({ content: notice, ...QUIET }).catch((e: Error) => d.log(`idle-archive notice: ${e.message}`));
  }

  /**
   * Questions the bot may post: idle-archive menus lose the channels with an open item. A question with no channel left
   * is dropped, and one line in `ch` says so. Null when no question is left.
   */
  async function offerableIdle(questions: AskQuestion[], ch: { send(o: { content: string }): Promise<unknown> }): Promise<AskQuestion[] | null> {
    if (!questions.some((q) => isIdleArchiveText(q.question))) return questions;
    const r = await withoutHeldOptions(questions, holdDeps(), d.check);
    if (!r.held.length) return questions;
    d.log(`idle-archive menu: not offered, open item: ${r.held.join(", ")}`);
    if (r.questions.length < questions.length) {
      const content = "📌 Idle-channel menu not posted: every channel in it has an open item or could not be checked. They stay.";
      await ch.send({ content, ...QUIET }).catch((e: Error) => d.log(`idle-archive notice: ${e.message}`));
    }
    return r.questions.length ? r.questions : null;
  }

  /**
   * An answer to an idle-archive menu gets a note with the menu's channels that must stay, and the owner gets one line
   * that names them. Every answer path (tap, late tap, reply, voice, restored turn) ends in handle(); the note marks a
   * turn as checked, so a forwarded or restored copy is not checked twice.
   */
  async function holdIdleAnswer<T extends { text: string; menuIds?: string[] }>(msg: Message, turn: T | undefined): Promise<T | undefined> {
    if (!turn || !/ (?:→|->) /.test(turn.text) || !isIdleArchiveText(turn.text)) return turn;
    // The options come from the ask store; a menu the store lost is read from its message.
    let menu = [...d.asks.openSets(), ...d.asks.closedSets()]
      .flatMap((s) => s.questions)
      .filter((q) => turn.text.includes(q.question.slice(0, 300)))
      .flatMap((q) => q.options)
      .join("\n");
    if (!menu)
      for (const id of turn.menuIds ?? [])
        menu += `\n${("messages" in msg.channel ? await msg.channel.messages.fetch(id).catch(() => null) : null)?.content ?? ""}`;
    const r = await idleHold(`${turn.text}\n${menu}`, holdDeps(), d.check);
    if (r.notice) await tell(msg, r.notice);
    return { ...turn, text: `${turn.text}\n${r.note}` };
  }

  return { fetchQuoted, offerableIdle, holdIdleAnswer };
}
