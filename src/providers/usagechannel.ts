/**
 * Card usage-channel (owner 2026-11-22): a 📊-usage channel next to FIRSTMATE that holds exactly one bot
 * message with the /usage output (same render, `usageReportMessage`), edited in place about once a minute.
 * Silent: no new posts, no pings. An edit is skipped when the content is unchanged. The message is
 * recreated only when it is gone. The channel is created once and its id saved in config.json
 * (`usageChannelId`), so the daily channel purge keeps it (every configured *ChannelId is protected).
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { clipUsageMessage, cutLines, type UsageEmbed, type UsageMessage } from "./usage.ts";

export const USAGE_CHANNEL_NAME = "📊-usage";
export const USAGE_TICK_MS = 60_000;

export interface UsageChannelDeps {
  /** The /usage render (usageReportMessage). */
  render: () => Promise<UsageMessage>;
  /** Saved channel id, or "" when none yet. */
  getChannelId: () => string;
  /** Creates the channel next to FIRSTMATE and returns its id (called at most once per process). */
  createChannel: () => Promise<string>;
  saveChannelId: (id: string) => void;
  /** Bot messages in the channel, newest first; null when the channel is gone. */
  botMessages: (channelId: string) => Promise<{ id: string; content: string; embeds?: UsageEmbed[] }[] | null>;
  send: (channelId: string, msg: UsageMessage) => Promise<string>;
  edit: (channelId: string, messageId: string, msg: UsageMessage) => Promise<void>;
  log: (s: string) => void;
}

/** Discord limit is 2000 chars for plain text; kept exported for compatibility (card usage-markdown-broken). */
export function clip(s: string): string {
  return cutLines(s, 2000, "…");
}

/** Canonical comparison key for change detection across restarts (normalizes optional embed fields). */
export function messageKey(msg: { content: string; embeds?: readonly UsageEmbed[] }): string {
  return JSON.stringify({
    content: msg.content,
    embeds: (msg.embeds ?? []).map((e) => ({
      title: e.title ?? "",
      description: e.description ?? "",
      color: e.color ?? null,
    })),
  });
}

export class UsageChannel {
  private createTried = false;
  private messageId = "";
  private lastKey = "";
  private busy = false;
  constructor(private d: UsageChannelDeps) {}

  /** One pass. Returns what it did (for tests and logs). */
  async tick(): Promise<"posted" | "edited" | "unchanged" | "skipped"> {
    if (this.busy) return "skipped";
    this.busy = true;
    try {
      let id = this.d.getChannelId();
      if (!id) {
        if (this.createTried) return "skipped"; // never a retry loop
        this.createTried = true;
        id = await this.d.createChannel();
        this.d.saveChannelId(id);
        this.d.log(`usage channel: created ${id}`);
      }
      const msg = clipUsageMessage(await this.d.render());
      const key = messageKey(msg);
      if (!this.messageId) {
        const msgs = await this.d.botMessages(id);
        if (msgs === null) return "skipped";
        if (msgs.length) {
          this.messageId = msgs[0]!.id;
          this.lastKey = messageKey(msgs[0]!);
        }
      }
      if (this.messageId && key === this.lastKey) return "unchanged";
      if (this.messageId) {
        try {
          await this.d.edit(id, this.messageId, msg);
          this.lastKey = key;
          return "edited";
        } catch (e) {
          if (!/unknown message/i.test((e as Error).message)) throw e;
          this.messageId = ""; // deleted: recreate below
        }
      }
      this.messageId = await this.d.send(id, msg);
      this.lastKey = key;
      return "posted";
    } catch (e) {
      this.d.log(`usage channel: ${(e as Error).message}`);
      return "skipped";
    } finally {
      this.busy = false;
    }
  }
}

/** Save top-level `usageChannelId` in config.json (backup first, 0600, tmp + rename). */
export function saveUsageChannelId(file: string, id: string): void {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  cfg.usageChannelId = id;
  writeFileSync(`${file}.before-usage-${Date.now()}`, readFileSync(file), { mode: 0o600 });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
