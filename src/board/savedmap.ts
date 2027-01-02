/**
 * Card bot-tap-no-response-0101: what a button needs must outlive a bot restart. A button stays in Discord for days, but
 * its data was in a Map of the process, so after each restart the tap could only say "expired" and the owner's message
 * was lost. SavedMap is a Map whose entries are also in a JSON file (mode 0600): { "<key>": { "at": <ms>, "value": {…} } }.
 *
 * A Discord message in an entry is saved as { "$message": [channel id, message id] }. After a restart the entry is not in
 * the Map yet. Button handlers use `take()` or `recall()`, which fetch the messages again.
 */
import { Cause, Effect, Exit } from "effect";
import type { Message } from "discord.js";
import { atomicWriteJsonEffect, readJsonSafeEffect } from "../core/effect-runtime.ts";
import { isRecord } from "../jobs/ompsession.ts";

interface SavedEntry {
  at: number;
  value: Record<string, unknown>;
}

export interface SavedMapDeps {
  file: string;
  log: (line: string) => void;
  /** The message from Discord (not from the cache: its file links may be old), or null when it or its channel is gone. Any other failure throws, so the entry stays. */
  fetchMessage: (channelId: string, messageId: string) => Promise<Message | null>;
  keepMs?: number;
  max?: number;
  now?: () => number;
}

const isMessage = (x: unknown): x is { id: string; channelId: string } =>
  isRecord(x) && typeof x.id === "string" && typeof x.channelId === "string" && typeof x.reply === "function";
function parseEntries(raw: unknown): [string, SavedEntry][] {
  if (!isRecord(raw)) throw new Error("the saved taps are not an object");
  return Object.entries(raw).flatMap(([key, e]): [string, SavedEntry][] => (isRecord(e) && typeof e.at === "number" && isRecord(e.value) ? [[key, { at: e.at, value: e.value }]] : []));
}
const messageRef = (x: unknown): [string, string] | null =>
  isRecord(x) && Array.isArray(x.$message) && x.$message.length === 2 ? [String(x.$message[0]), String(x.$message[1])] : null;

/** Discord's file links end after a day: an older entry gets its messages, and so its links, again. */
const FILE_LINKS_MS = 20 * 3600_000;

export class SavedMap<V extends { msg: Message }> extends Map<string, V> {
  private readonly disk = new Map<string, SavedEntry>();
  private readonly taken = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly d: SavedMapDeps) {
    super();
    this.now = d.now ?? Date.now;
    const read = Effect.runSyncExit(readJsonSafeEffect(d.file, parseEntries, { label: "saved-taps" })); // a broken file is logged and kept as a copy
    if (Exit.isSuccess(read)) for (const [key, e] of read.value) this.disk.set(key, e);
    this.prune();
  }

  override set(key: string, value: V): this {
    super.set(key, value);
    const saved: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) saved[k] = isMessage(v) ? { $message: [v.channelId, v.id] } : v;
    this.disk.delete(key); // the newest entry is the last one
    this.disk.set(key, { at: this.now(), value: saved });
    this.prune();
    this.write();
    return this;
  }

  /** Add plain fields (no Discord messages) to an entry that is still there. Its save time stays. */
  patch(key: string, fields: Partial<V>): void {
    const saved = this.disk.get(key);
    if (!saved) return;
    Object.assign(saved.value, fields);
    const live = this.get(key);
    if (live) Object.assign(live, fields);
    this.write();
  }

  override delete(key: string): boolean {
    const known = super.delete(key);
    const saved = this.disk.delete(key);
    if (saved) this.write();
    return known || saved;
  }

  /** The entry, also one from before a restart. Undefined: never there, deleted, too old, or its message is gone. */
  async recall(key: string): Promise<V | undefined> {
    const live = this.get(key);
    const saved = this.disk.get(key);
    if (!saved || (live && this.now() - saved.at < FILE_LINKS_MS)) return live;
    const messages: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(saved.value)) {
      const ref = messageRef(v);
      if (ref) messages[k] = (await this.d.fetchMessage(...ref)) ?? undefined;
    }
    const value: Record<string, unknown> = { ...saved.value, ...messages }; // after the fetch: patch() can run during it
    const msg = value.msg as Message | undefined;
    if (!msg) {
      super.delete(key); // the file keeps its text for peek()
      return undefined;
    }
    if (this.disk.get(key) !== saved) return this.get(key); // deleted or replaced during the fetch
    // The same file has the same address with a new signature after the "?"; pasted images all have the same name.
    const address = (url: string) => url.split("?")[0];
    if (Array.isArray(value.attachments)) value.attachments = value.attachments.map((a: { name: string; url: string }) => ({ ...a, url: msg.attachments.find((x) => address(x.url) === address(a.url))?.url ?? a.url }));
    super.set(key, value as V); // the shape that set() wrote
    return value as V;
  }

  /**
   * Run `work` with the entry, one time. The entry leaves after `work` succeeded: when it throws or the bot stops, the
   * next tap finds the entry again. "busy": another tap has it now.
   */
  async take(key: string, work: (value: V) => Promise<void>): Promise<"done" | "busy" | "gone"> {
    if (this.taken.has(key)) return "busy";
    this.taken.add(key);
    try {
      const value = await this.recall(key);
      if (!value) return "gone";
      await work(value);
      this.delete(key);
      return "done";
    } finally {
      this.taken.delete(key);
    }
  }

  /** Recall the entries of one channel, for code that looks through the whole Map. An entry without its message goes. */
  async recallChannel(channelId: string): Promise<void> {
    for (const [key, e] of [...this.disk]) {
      if (this.has(key) || messageRef(e.value.msg)?.[0] !== channelId) continue;
      if (!(await this.recall(key))) this.delete(key);
    }
  }

  /** Key and save time of each entry that is at least `ms` old, also from before a restart; the oldest is first. */
  olderThan(ms: number): [key: string, at: number][] {
    const last = this.now() - ms;
    return [...this.disk].flatMap(([key, e]): [string, number][] => (e.at <= last ? [[key, e.at]] : []));
  }

  /** True also for an entry from before a restart that nobody recalled yet. */
  knows(key: string): boolean {
    return this.disk.has(key);
  }

  /** The saved fields without their messages, for an entry whose message is gone. */
  peek(key: string): Record<string, unknown> | undefined {
    return this.disk.get(key)?.value;
  }

  private prune(): void {
    const oldest = this.now() - (this.d.keepMs ?? 7 * 24 * 3600_000);
    for (const [key, e] of this.disk) {
      if (e.at >= oldest && this.disk.size <= (this.d.max ?? 200)) continue;
      this.disk.delete(key);
      super.delete(key);
    }
  }

  private write(): void {
    const saved = Effect.runSyncExit(atomicWriteJsonEffect(this.d.file, Object.fromEntries(this.disk), { mode: 0o600, pretty: false }));
    if (Exit.isFailure(saved)) this.d.log(`saved taps: not written, a restart loses the newest buttons: ${Cause.pretty(saved.cause).split("\n")[0]}`);
  }
}
