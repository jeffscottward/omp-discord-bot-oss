/**
 * Sticky "Channel Guide" footer block for core FIRSTMATE channels and all active stack threads/channels:
 *   Core navigation links inside the block:
 *     1. 📋-master-queue
 *     2. 👷-firstmate
 *     3. ✅-finished-jobs
 *     4. 📊-usage
 *     5. 🔐-auth-drops
 *   Attached permanently at the bottom of the 5 core channels plus every active stack thread
 *   and configured stack channel (`getTargetChannelIds`).
 * Uses the same heavy/light bookend separators as the Master Queue (`RULE` / `SUB`).
 * Repositions to the bottom of each target channel whenever new messages arrive,
 * replacing only the bot's own previous Channel Guide message inside `boardDelete()`
 * so the `fm-no-deletes-all` guard in 👷-firstmate is respected and non-guide
 * messages are never deleted.
 */
import { channelMention } from "../format/mention.ts";
import { boardDelete } from "../channels/fmguard.ts";
import { RULE, SUB } from "./masterqueue-types.ts";

export const CHANNEL_GUIDE_HEAD = "🧭 **Channel Guide**";

export const DEFAULT_DEBOUNCE_MS = 1200;
export const DEFAULT_MAX_WAIT_MS = 3000;

export interface ChannelGuideMessage {
  id: string;
  content: string;
  author: { id: string };
  delete: () => Promise<unknown>;
}

export interface ChannelGuideTarget {
  id: string;
  send: (payload: { content: string; flags?: number; allowedMentions?: { parse: [] } }) => Promise<ChannelGuideMessage>;
  messages: {
    fetch: (opts: { limit: number }) => Promise<Iterable<ChannelGuideMessage> | Map<string, ChannelGuideMessage>>;
  };
}

export interface ChannelGuideDeps {
  /** Ordered list of core channel IDs rendered as clickable links inside the Channel Guide block. */
  getChannelIds: () => string[];
  /**
   * Optional list of channels/threads where the sticky Channel Guide footer is permanently attached
   * (e.g. core channels + all stack threads + configured stack channels). Defaults to `getChannelIds()`.
   */
  getTargetChannelIds?: () => string[];
  getChannel: (channelId: string) => Promise<ChannelGuideTarget | null>;
  botId: () => string | undefined;
  /** Optional flags (e.g. MessageFlags.SuppressNotifications) for silent posts. */
  quietFlags?: number;
  debounceMs?: number;
  maxWaitMs?: number;
  /** Optional inter-channel pacing delay (ms) during `syncAll()` to avoid Discord REST bursts (default 0). */
  syncDelayMs?: number;
  log?: (msg: string) => void;
}

export type ChannelGuideSyncResult = "posted" | "unchanged" | "cleaned" | "skipped";

/** True when a message is a bot-posted Channel Guide footer block. */
export function isChannelGuide(content: string): boolean {
  return content.startsWith(`${RULE}\n${CHANNEL_GUIDE_HEAD}\n${SUB}\n`);
}

/**
 * Render the compact Channel Guide block with Master Queue bookend separators
 * and clickable `<#CHANNEL_ID>` links in order.
 */
export function renderChannelGuide(channelIds: readonly string[]): string {
  const ids = channelIds.map((id) => id.trim()).filter(Boolean);
  if (!ids.length) return "";
  const links = ids.map((id) => channelMention(id));
  return [RULE, CHANNEL_GUIDE_HEAD, SUB, links.join("\n\n"), RULE].join("\n");
}

function toMessageList(fetched: Iterable<ChannelGuideMessage> | Map<string, ChannelGuideMessage>): ChannelGuideMessage[] {
  if (fetched instanceof Map) return [...fetched.values()];
  return [...fetched];
}

export class ChannelGuideBoard {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly pendingSince = new Map<string, number>();
  private readonly chains = new Map<string, Promise<ChannelGuideSyncResult>>();
  private syncAllInFlight: Promise<Record<string, ChannelGuideSyncResult>> | null = null;
  private syncAllDirty = false;
  private stopped = false;

  constructor(private readonly deps: ChannelGuideDeps) {}

  private targetIds(): string[] {
    const raw = this.deps.getTargetChannelIds ? this.deps.getTargetChannelIds() : this.deps.getChannelIds();
    return [...new Set(raw.map((id) => id.trim()).filter(Boolean))];
  }

  /** True when `channelId` is one of the configured core guide channels. */
  isCoreChannel(channelId: string): boolean {
    if (!channelId) return false;
    return this.deps.getChannelIds().map((id) => id.trim()).includes(channelId);
  }

  /** True when `channelId` is any channel/thread that carries the sticky Channel Guide footer. */
  isTargetChannel(channelId: string): boolean {
    if (!channelId) return false;
    return this.targetIds().includes(channelId);
  }

  /** React to any message posted in a target channel/thread; ignores our own Channel Guide posts. */
  onMessage(msg: { channelId: string; author: { id: string }; content: string }): void {
    if (this.stopped) return;
    if (!this.isTargetChannel(msg.channelId)) return;
    const me = this.deps.botId();
    if (me && msg.author.id === me && isChannelGuide(msg.content)) return;
    this.schedule(msg.channelId);
  }

  /** Debounced reposition for one channel, bounded by `maxWaitMs` during message bursts. */
  schedule(channelId: string): void {
    if (this.stopped) return;
    const debounceMs = this.deps.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    const maxWaitMs = this.deps.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    const now = Date.now();
    const since = this.pendingSince.get(channelId) ?? now;
    this.pendingSince.set(channelId, since);
    const wait = Math.max(0, Math.min(debounceMs, since + maxWaitMs - now));
    clearTimeout(this.timers.get(channelId));
    const timer = setTimeout(() => {
      this.timers.delete(channelId);
      this.pendingSince.delete(channelId);
      void this.enqueueSync(channelId);
    }, wait);
    if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") timer.unref();
    this.timers.set(channelId, timer);
  }

  /** Serialize syncs per channel so concurrent triggers never double-post. */
  enqueueSync(channelId: string): Promise<ChannelGuideSyncResult> {
    const prev = this.chains.get(channelId) ?? Promise.resolve("skipped" as ChannelGuideSyncResult);
    const next = prev
      .catch(() => "skipped" as ChannelGuideSyncResult)
      .then(() => this.syncChannel(channelId));
    this.chains.set(channelId, next);
    return next;
  }

  /** Ensure the Channel Guide is the very last message in `channelId`. */
  async syncChannel(channelId: string): Promise<ChannelGuideSyncResult> {
    if (this.stopped) return "skipped";
    const targets = this.targetIds();
    if (!targets.includes(channelId)) return "skipped";
    const linkIds = this.deps.getChannelIds().map((id) => id.trim()).filter(Boolean);
    const text = renderChannelGuide(linkIds);
    if (!text) return "skipped";
    const me = this.deps.botId();
    if (!me) return "skipped";

    const ch = await this.deps.getChannel(channelId).catch((e) => {
      this.deps.log?.(`channel-guide fetch channel ${channelId}: ${(e as Error).message}`);
      return null;
    });
    if (!ch) return "skipped";

    const fetched = await ch.messages.fetch({ limit: 30 }).catch((e) => {
      this.deps.log?.(`channel-guide fetch messages ${channelId}: ${(e as Error).message}`);
      return null;
    });
    if (!fetched) return "skipped";

    const recent = toMessageList(fetched);
    const guides = recent.filter((m) => m.author.id === me && isChannelGuide(m.content));
    const newest = recent[0];

    if (newest && newest.author.id === me && isChannelGuide(newest.content) && newest.content === text) {
      const stale = guides.filter((m) => m.id !== newest.id);
      if (!stale.length) return "unchanged";
      for (const old of stale) {
        await boardDelete(() => old.delete()).catch((e) => {
          this.deps.log?.(`channel-guide delete stale ${channelId}/${old.id}: ${(e as Error).message}`);
        });
      }
      return "cleaned";
    }

    const payload: { content: string; flags?: number; allowedMentions: { parse: [] } } = {
      content: text,
      allowedMentions: { parse: [] },
      ...(this.deps.quietFlags !== undefined ? { flags: this.deps.quietFlags } : {}),
    };
    const fresh = await ch.send(payload).catch((e) => {
      this.deps.log?.(`channel-guide send ${channelId}: ${(e as Error).message}`);
      return null;
    });
    if (!fresh) return "skipped";

    for (const old of guides) {
      if (old.id === fresh.id) continue;
      await boardDelete(() => old.delete()).catch((e) => {
        this.deps.log?.(`channel-guide delete old ${channelId}/${old.id}: ${(e as Error).message}`);
      });
    }
    return "posted";
  }

  /** Sync all configured target channels (single-flight coalesced, paced by `syncDelayMs`). */
  syncAll(): Promise<Record<string, ChannelGuideSyncResult>> {
    if (this.syncAllInFlight) {
      this.syncAllDirty = true;
      return this.syncAllInFlight;
    }
    const run = (async (): Promise<Record<string, ChannelGuideSyncResult>> => {
      const out: Record<string, ChannelGuideSyncResult> = {};
      const delayMs = Math.max(0, this.deps.syncDelayMs ?? 0);
      do {
        this.syncAllDirty = false;
        const ids = this.targetIds();
        for (let i = 0; i < ids.length; i++) {
          if (this.stopped) break;
          const id = ids[i]!;
          out[id] = await this.enqueueSync(id);
          if (delayMs > 0 && i + 1 < ids.length && !this.stopped) {
            const { promise, resolve } = Promise.withResolvers<void>();
            const timer = setTimeout(resolve, delayMs);
            if (typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") timer.unref();
            await promise;
          }
        }
      } while (this.syncAllDirty && !this.stopped);
      return out;
    })().finally(() => {
      this.syncAllInFlight = null;
    });
    this.syncAllInFlight = run;
    return run;
  }

  /** Stop all pending timers. */
  stop(): void {
    this.stopped = true;
    this.syncAllDirty = false;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.pendingSince.clear();
  }
}
