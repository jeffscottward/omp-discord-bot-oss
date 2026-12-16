/**
 * Card fm-no-deletes-all (owner 2026-11-22,
 * https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001015021568): "No more deleting at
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

export class FirstmateDeleteBlocked extends Error {
  constructor(route: string) {
    super(`fm-guard: FIRSTMATE delete blocked (${route})`);
  }
}

/** True when a request with this method and route would delete a FIRSTMATE message outside a board scope. */
export function fmDeleteBlocked(method: string, route: string, fmId: string): boolean {
  if (!fmId || boardScope.getStore()) return false;
  const allowed = ownerScope.getStore();
  const path = route.replace(/^https?:\/\/[^/]+(\/api\/v\d+)?/, "").split("?")[0] ?? "";
  const m = String(method).toUpperCase();
  const del = m === "DELETE" && path.match(new RegExp(`^/channels/${fmId}/messages/(\\d+)/?$`));
  if (del) return !allowed?.has(del[1] ?? "");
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
export function assertNotFirstmateDelete(method: string, url: string, fmId = process.env.FIRSTMATE_CHANNEL_ID || "1450000000025165824"): void {
  if (fmDeleteBlocked(method, url, fmId)) throw new FirstmateDeleteBlocked(url);
}
