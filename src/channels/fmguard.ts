/**
 * Card fm-no-deletes-all (owner 2026-11-22,
 * https://discord.com/channels/1450000000012582912/1450000000029360128/1450000001006632960): "No more deleting at
 * FIRSTMATE. Keep all of them." One guard for every bot path: the REST layer refuses each message DELETE and
 * bulk-delete in the FIRSTMATE channel. Only the bot's own board pages (master queue, Needs you, queue board) may
 * still replace themselves; that code runs inside boardDelete(). Other channels are unchanged.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const boardScope = new AsyncLocalStorage<true>();

/** Run `fn` with permission to delete the bot's own board messages in FIRSTMATE. */
export function boardDelete<T>(fn: () => T): T {
  return boardScope.run(true, fn);
}

const ownerScope = new AsyncLocalStorage<ReadonlySet<string>>();

/** Run `fn` with permission to delete exactly these FIRSTMATE message ids. Only for an owner-verified button press
 * (card fm-remove-button-guard, owner 2026-11-26): the owner's own 🗑️ Remove. Automatic paths never use this. */
export function ownerDelete<T>(messageIds: Iterable<string>, fn: () => T): T {
  return ownerScope.run(new Set(messageIds), fn);
}

const appGuardScope = new AsyncLocalStorage<ReadonlySet<string>>();

/** Run `fn` with permission to delete exactly these message ids in FIRSTMATE, ONLY for messages verified to be
 *  authored by a configured auto-delete app (owner 2026-12-22, card wordle-auto-delete-guard). Bulk-delete stays blocked. */
export function appGuardDelete<T>(messageIds: Iterable<string>, fn: () => T): T {
  return appGuardScope.run(new Set(messageIds), fn);
}

export class FirstmateDeleteBlocked extends Error {
  constructor(route: string) {
    super(`fm-guard: FIRSTMATE delete blocked (${route})`);
  }
}

/** True when a request with this method and route would delete a FIRSTMATE message outside an allowed scope. */
export function fmDeleteBlocked(method: string, route: string, fmId: string): boolean {
  if (!fmId || boardScope.getStore()) return false;
  const path = route.replace(/^https?:\/\/[^/]+(\/api\/v\d+)?/, "").split("?")[0] ?? "";
  const m = String(method).toUpperCase();
  const del = m === "DELETE" && path.match(new RegExp(`^/channels/${fmId}/messages/(\\d+)/?$`));
  if (del) {
    const id = del[1] ?? "";
    return !(ownerScope.getStore()?.has(id) || appGuardScope.getStore()?.has(id));
  }
  if (m === "POST" && new RegExp(`^/channels/${fmId}/messages/bulk-delete/?$`).test(path)) return true;
  return false;
}

/** Wrap a @discordjs/rest REST instance so every FIRSTMATE message delete rejects (callers' .catch handles it). */
export function guardRest(rest: { request: (o: { method: string; fullRoute: string }) => Promise<unknown> }, fmId: string, log: (s: string) => void = () => {}): void {
  const orig = rest.request.bind(rest);
  rest.request = (o) => {
    if (fmDeleteBlocked(o.method, o.fullRoute, fmId)) {
      log(`fm-guard: kept FIRSTMATE message (${o.method} ${o.fullRoute})`);
      return Promise.reject(new FirstmateDeleteBlocked(o.fullRoute));
    }
    return orig(o);
  };
}

/** For scripts using raw fetch: throw before a FIRSTMATE message delete. */
export function assertNotFirstmateDelete(method: string, url: string, fmId = process.env.FIRSTMATE_CHANNEL_ID || "1450000000029360128"): void {
  if (fmDeleteBlocked(method, url, fmId)) throw new FirstmateDeleteBlocked(url);
}

const SNOWFLAKE_RE = /^\d{17,20}$/;

export interface AutoDeleteMessageLike {
  id: string;
  channelId: string;
  guildId?: string | null;
  author?: { id?: string | null } | null;
  channel?: { isDMBased?: () => boolean } | null;
  delete: () => Promise<unknown>;
}

export interface AutoDeleteMatchOptions {
  appIds: Iterable<string>;
  guildId?: string;
}

function toAppIdSet(appIds: Iterable<string>): Set<string> {
  const set = new Set<string>();
  for (const id of appIds) {
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    if (SNOWFLAKE_RE.test(trimmed)) set.add(trimmed);
  }
  return set;
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * True when a message is a guild message authored by one of the configured auto-delete app ids.
 * Never matches DMs, messages from other guilds (when `guildId` is set), or other authors/apps.
 */
export function isAutoDeleteAppMessage(
  msg: Omit<AutoDeleteMessageLike, "delete">,
  opts: AutoDeleteMatchOptions,
): boolean {
  if (!msg.guildId) return false;
  if (msg.channel?.isDMBased?.()) return false;
  if (opts.guildId && msg.guildId !== opts.guildId) return false;
  const authorId = msg.author?.id;
  if (typeof authorId !== "string" || !authorId) return false;
  const ids = toAppIdSet(opts.appIds);
  return ids.size > 0 && ids.has(authorId);
}

/**
 * Delete one verified guild message authored by a configured auto-delete app (including inside FIRSTMATE via
 * `appGuardDelete`). Logs one line per delete or failure; never throws.
 */
export async function deleteAutoDeleteAppMessage(
  msg: AutoDeleteMessageLike,
  opts: AutoDeleteMatchOptions & { log?: (line: string) => void; source?: string },
): Promise<boolean> {
  if (!isAutoDeleteAppMessage(msg, opts)) return false;
  const source = opts.source ?? "live";
  const authorId = msg.author?.id ?? "unknown";
  try {
    await appGuardDelete([msg.id], () => msg.delete());
    opts.log?.(`auto-delete-app: deleted msg ${msg.id} by app ${authorId} in channel ${msg.channelId} (${source})`);
    return true;
  } catch (err) {
    opts.log?.(`auto-delete-app: failed to delete msg ${msg.id} by app ${authorId} in channel ${msg.channelId} (${source}): ${formatError(err)}`);
    return false;
  }
}

/**
 * Synchronous MessageCreate guard: returns true and starts an async non-fatal delete when the message matches a
 * configured auto-delete app in the guild, so the caller can return before any routing or side effects.
 */
export function handleAutoDeleteAppMessage(
  msg: AutoDeleteMessageLike,
  opts: AutoDeleteMatchOptions & { log?: (line: string) => void; onDone?: (deleted: boolean) => void },
): boolean {
  if (!isAutoDeleteAppMessage(msg, opts)) return false;
  void deleteAutoDeleteAppMessage(msg, { ...opts, source: "live" }).then((ok) => opts.onDone?.(ok));
  return true;
}

export interface AutoDeleteSweepRest {
  get: (route: string, options?: { query?: URLSearchParams }) => Promise<unknown>;
  delete: (route: string) => Promise<unknown>;
}

export interface AutoDeleteSweepOptions {
  rest: AutoDeleteSweepRest;
  guildId: string;
  appIds: Iterable<string>;
  log?: (line: string) => void;
  maxPages?: number;
  maxIndexRetries?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface AutoDeleteSweepResult {
  scannedApps: number;
  matched: number;
  deleted: number;
  failed: number;
  truncated: boolean;
}

type SearchMessageRow = {
  id?: unknown;
  channel_id?: unknown;
  author?: { id?: unknown } | null;
};

type GuildSearchResponse = {
  messages?: unknown;
  total_results?: unknown;
  retry_after?: unknown;
};

/**
 * Startup sweep: query the guild's message search endpoint once per configured auto-delete app id and delete
 * any surviving messages posted while the bot was down (including in FIRSTMATE, via `appGuardDelete`).
 * Strictly verifies `author.id === appId` on every hit so surrounding context messages are never touched.
 * Never touches DMs; logs one line per delete or failure; non-fatal on errors.
 */
export async function sweepGuildAutoDeleteAppMessages(opts: AutoDeleteSweepOptions): Promise<AutoDeleteSweepResult> {
  const ids = [...toAppIdSet(opts.appIds)];
  if (!SNOWFLAKE_RE.test(opts.guildId) || ids.length === 0) {
    return { scannedApps: 0, matched: 0, deleted: 0, failed: 0, truncated: false };
  }
  const maxPages = Math.max(1, Math.floor(opts.maxPages ?? 20));
  const maxIndexRetries = Math.max(0, Math.floor(opts.maxIndexRetries ?? 3));
  const sleep =
    opts.sleep ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, ms);
      return promise;
    });
  const hits = new Map<string, { id: string; channelId: string; authorId: string }>();
  let truncated = false;

  for (const appId of ids) {
    let offset = 0;
    let pages = 0;
    while (pages < maxPages) {
      const query = new URLSearchParams({ author_id: appId, include_nsfw: "true" });
      if (offset > 0) query.set("offset", String(offset));

      let res: GuildSearchResponse | undefined;
      let indexRetries = 0;
      let searchFailed = false;
      while (true) {
        try {
          res = (await opts.rest.get(`/guilds/${opts.guildId}/messages/search`, { query })) as GuildSearchResponse;
        } catch (err) {
          opts.log?.(`auto-delete-app: startup sweep search failed for app ${appId} (offset=${offset}): ${formatError(err)}`);
          searchFailed = true;
          break;
        }
        if (res && !Array.isArray(res.messages) && typeof res.retry_after === "number") {
          if (indexRetries >= maxIndexRetries) {
            opts.log?.(`auto-delete-app: startup sweep index not ready for app ${appId} after ${maxIndexRetries} retries`);
            searchFailed = true;
            break;
          }
          indexRetries++;
          const waitMs = Math.min(Math.max(Math.ceil(res.retry_after * 1000), 1000), 10_000);
          await sleep(waitMs);
          continue;
        }
        break;
      }
      if (searchFailed || !res || !Array.isArray(res.messages)) break;

      const groups = res.messages as unknown[];
      for (const group of groups) {
        const rows = Array.isArray(group) ? group : [group];
        for (const raw of rows) {
          if (!raw || typeof raw !== "object") continue;
          const m = raw as SearchMessageRow;
          const id = typeof m.id === "string" ? m.id : "";
          const channelId = typeof m.channel_id === "string" ? m.channel_id : "";
          const authorId = typeof m.author?.id === "string" ? m.author.id : "";
          if (SNOWFLAKE_RE.test(id) && SNOWFLAKE_RE.test(channelId) && authorId === appId) {
            hits.set(id, { id, channelId, authorId });
          }
        }
      }

      pages++;
      if (groups.length === 0) break;
      const total = typeof res.total_results === "number" && Number.isFinite(res.total_results) ? res.total_results : 0;
      offset += 25;
      if (offset >= total) break;
      if (pages >= maxPages && offset < total) {
        truncated = true;
        opts.log?.(`auto-delete-app: startup sweep hit page cap (${maxPages}) for app ${appId} (total_results=${total})`);
      }
    }
  }

  let deleted = 0;
  let failed = 0;
  for (const hit of hits.values()) {
    try {
      await appGuardDelete([hit.id], () => opts.rest.delete(`/channels/${hit.channelId}/messages/${hit.id}`));
      deleted++;
      opts.log?.(`auto-delete-app: deleted msg ${hit.id} by app ${hit.authorId} in channel ${hit.channelId} (startup-sweep)`);
    } catch (err) {
      failed++;
      opts.log?.(`auto-delete-app: failed to delete msg ${hit.id} by app ${hit.authorId} in channel ${hit.channelId} (startup-sweep): ${formatError(err)}`);
    }
  }

  opts.log?.(`auto-delete-app: startup sweep done (apps=${ids.length}, matched=${hits.size}, deleted=${deleted}, failed=${failed})`);
  return { scannedApps: ids.length, matched: hits.size, deleted, failed, truncated };
}
