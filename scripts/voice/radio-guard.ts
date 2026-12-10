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

/** Parse a KEY=value entry from a .env file, ignoring blank and commented (#) lines. */
export function envValue(raw: string, key: string): string {
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() !== key) continue;
    const val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("'") && val.endsWith("'"))) {
      return val.slice(1, -1).trim();
    }
    return val.replace(/(?:^|\s+)#.*$/, "").trim();
  }
  return "";
}

export interface LiveAttempt {
  label: string;
  args: readonly string[];
}

export interface LiveFallback {
  mode(now?: number): { live: true; attempt: LiveAttempt } | { live: false };
  onLiveEnd(producedSec: number, now?: number): { failed: boolean; message: string | null };
  reset(): void;
  resetRoute(): void;
}

/**
 * Live-stream retry and local-clip backoff state machine (card lofi-radio-no-audio-2026-12-09).
 * Judges failure by actual audio produced (`producedSec < minAudioSec`), not wall-clock elapsed time,
 * so a hung socket/proxy that times out after >60 s with 0 s audio cannot trap the radio in an infinite loop.
 */
export function createLiveFallback(opts: {
  proxy?: string;
  backoffMs?: number;
  minAudioSec?: number;
} = {}): LiveFallback {
  const backoffMs = opts.backoffMs ?? 10 * 60_000;
  const minAudioSec = opts.minAudioSec ?? 60;
  const proxy = (opts.proxy ?? "").trim();
  const attempts: LiveAttempt[] = [
    { label: "direct", args: [] },
    { label: "visionos", args: ["--extractor-args", "youtube:player_client=visionos"] },
  ];
  if (proxy) {
    const host = proxy.includes("//") ? (proxy.split("//")[1] || proxy) : proxy;
    attempts.push({ label: host, args: ["--proxy", proxy] });
  }

  let idx = 0;
  let backoffUntil = 0;

  return {
    mode(now = Date.now()) {
      if (now < backoffUntil) return { live: false };
      return { live: true, attempt: attempts[idx] ?? attempts[0]! };
    },
    onLiveEnd(producedSec, now = Date.now()) {
      if (producedSec >= minAudioSec) return { failed: false, message: null };
      idx += 1;
      if (idx < attempts.length) {
        return {
          failed: true,
          message: `live stream failed (${producedSec.toFixed(0)} s audio); retrying via ${attempts[idx]!.label}`,
        };
      }
      idx = 0;
      backoffUntil = now + backoffMs;
      return {
        failed: true,
        message: `live stream failed on all routes (${producedSec.toFixed(0)} s audio); local clips for ${Math.round(backoffMs / 60_000)} min`,
      };
    },
    reset() {
      idx = 0;
      backoffUntil = 0;
    },
    resetRoute() {
      idx = 0;
    },
  };
}

/**
 * Abort a live-stream attempt that produces no decoded audio within `timeoutMs`
 * (e.g. unreachable proxy or stalled YouTube/HLS handshake).
 */
export function watchStartup(
  produced: () => number,
  onTimeout: () => void,
  timeoutMs = 25_000,
): () => void {
  let active = true;
  const timer = setTimeout(() => {
    if (!active) return;
    active = false;
    if (produced() <= 0) onTimeout();
  }, timeoutMs);
  return () => {
    if (!active) return;
    active = false;
    clearTimeout(timer);
  };
}
