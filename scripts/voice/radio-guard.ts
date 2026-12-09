// Crash guards for the Lofi Radio (card radio-voice-crashes, 2026-11-08).
// The radio exited 17 times from 2026-10-19 to 2026-11-07, for two reasons:
// 1. @discordjs/voice VoiceConnection re-emits network errors ("WebSocket connection to
//    wss://c-ewr*.discord.media failed") as an `error` event. With no listener, EventEmitter throws and the
//    process exits. After the error the connection goes back to Signalling and asks to rejoin (Disconnected
//    only on close code 4014 or when the gateway is down), so a log line is enough here. stuckWatch handles
//    a connection that stays not Ready.
// 2. client.login() rejected with "getaddrinfo ETIMEOUT discord.com" (DNS blip right after a start); the
//    top-level await killed the process. Login now retries with backoff.
import type { EventEmitter } from "node:events";
import { VoiceConnectionStatus, type VoiceConnection } from "@discordjs/voice";

type Log = (m: string) => void;

/**
 * Log voice connection errors instead of crashing, and call `onGone` once the connection is destroyed
 * (also when it is destroyed without a Disconnected step), so the 60 s sync can join again.
 */
export function guardVoice(c: EventEmitter, log: Log, onGone: () => void): void {
  c.on("error", (e: unknown) => log(`voice error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300)));
  c.on(VoiceConnectionStatus.Destroyed, () => onGone());
}

/**
 * Watchdog for sync(): a connection seen not Ready at two sync() calls at least `limitMs` apart, with no Ready
 * in between, is destroyed, so guardVoice's onGone clears it and the same sync joins again. With the 60 s sync
 * that is 60-120 s after it got stuck. Without it, a rejoin that Discord never answers leaves the connection in
 * Signalling for good and the radio silent (before the guard, the crash and restart fixed this).
 * Time based, not a count of calls: sync() also runs on every voice state update, including our own rejoin.
 */
export function stuckWatch(log: Log, limitMs = 55_000, now: () => number = Date.now): (c: VoiceConnection | null) => void {
  let last: VoiceConnection | null = null;
  let since: number | null = null; // when `last` was first seen not Ready; null = Ready or not seen yet
  return (c) => {
    if (c !== last) {
      last = c;
      since = null;
      // A short drop that recovered between two samples must not count as stuck.
      c?.on(VoiceConnectionStatus.Ready, () => {
        if (last === c) since = null;
      });
    }
    if (!c || c.state.status === VoiceConnectionStatus.Ready) {
      since = null;
      return;
    }
    if (since === null) {
      since = now();
      return;
    }
    if (now() - since < limitMs) return;
    log(`voice stuck in ${c.state.status} for ${Math.round((now() - since) / 1000)} s; rejoining`);
    since = null;
    try { c.destroy(); } catch {}
  };
}

/** Backoff for login retries: 5 s, 10 s, 20 s, ... capped at 5 min. */
export function loginDelay(attempt: number): number {
  return Math.min(5_000 * 2 ** attempt, 300_000);
}

/**
 * Call `login` until it resolves. Every failure is logged and retried after `loginDelay(attempt)`.
 * A bad token is not a network blip: TokenInvalid and 401 errors are thrown at once (no endless loop).
 * After a failed login, client.isReady() stays false (discord.js 14 does not reset ws.destroyed); the
 * radio does not use it.
 */
export async function loginWithRetry<T>(
  login: () => Promise<T>,
  log: Log,
  sleep: (ms: number) => Promise<unknown> = (ms) => Bun.sleep(ms),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await login();
    } catch (e) {
      const err = e as { code?: unknown; status?: unknown; message?: unknown };
      if (err?.code === "TokenInvalid" || err?.status === 401) throw e;
      const ms = loginDelay(attempt);
      log(`login failed (${String(err?.message ?? e).slice(0, 200)}); retry in ${ms / 1000} s`);
      await sleep(ms);
    }
  }
}
