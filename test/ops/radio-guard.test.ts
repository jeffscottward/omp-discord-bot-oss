// Card radio-voice-crashes: the Lofi Radio exited on voice WebSocket errors and on a DNS timeout at login.
import { describe, expect, test, vi } from "bun:test";
import { EventEmitter } from "node:events";
import { joinVoiceChannel, VoiceConnectionStatus, type DiscordGatewayAdapterLibraryMethods, type VoiceConnection } from "@discordjs/voice";
import type { GatewayVoiceStateUpdateDispatchData } from "discord-api-types/v10";
import { createLiveFallback, envValue, guardVoice, loginDelay, loginWithRetry, stuckWatch, watchStartup } from "../../scripts/voice/radio-guard.ts";

let n = 0;
/** A real VoiceConnection on a fake gateway adapter. It starts in Signalling; `fail()` makes its voice
 * WebSocket connect to a closed local port, the same failure as the journal's discord.media errors. */
function connection(): { c: VoiceConnection; fail: () => void } {
  const guildId = `radio-guard-${++n}`;
  let m!: DiscordGatewayAdapterLibraryMethods;
  const c = joinVoiceChannel({
    channelId: "1",
    guildId,
    adapterCreator: (x) => {
      m = x;
      return { sendPayload: () => true, destroy: () => {} };
    },
  });
  const fail = () => {
    m.onVoiceStateUpdate({ session_id: "s", user_id: "u", channel_id: "1", guild_id: guildId } as GatewayVoiceStateUpdateDispatchData);
    m.onVoiceServerUpdate({ token: "t", guild_id: guildId, endpoint: "127.0.0.1:1" });
  };
  return { c, fail };
}

describe("guardVoice", () => {
  test("repro: a failed voice WebSocket reaches the connection's error event", async () => {
    const { c, fail } = connection();
    const got = Promise.withResolvers<Error>();
    c.once("error", got.resolve);
    fail();
    expect((await got.promise).message).toContain("127.0.0.1:1"); // Bun's wording may change; the endpoint will not
    c.destroy();
  });

  test("repro: with no error listener that event throws (the crash)", () => {
    const { c } = connection();
    expect(() => c.emit("error", new Error("WebSocket connection to 'wss://c-ewr13.discord.media:2096/?v=8' failed"))).toThrow("discord.media");
    c.destroy();
  });

  test("with the guard a real WebSocket failure is a log line", async () => {
    const { c, fail } = connection();
    const lines: string[] = [];
    const logged = Promise.withResolvers<void>();
    guardVoice(c, (m) => {
      lines.push(m);
      logged.resolve();
    }, () => {});
    fail();
    await logged.promise;
    expect(lines[0]).toStartWith("voice error: ");
    expect(lines[0]).toContain("127.0.0.1:1");
    c.destroy();
  });

  test("destroy calls onGone once, so the next sync joins again", () => {
    const { c } = connection();
    let gone = 0;
    guardVoice(c, () => {}, () => gone++);
    c.destroy();
    expect(c.state.status).toBe(VoiceConnectionStatus.Destroyed);
    expect(gone).toBe(1);
  });
});

describe("stuckWatch", () => {
  test("destroys a connection not Ready for 60 s, not before", () => {
    const { c } = connection(); // Signalling, never Ready
    let t = 0;
    const lines: string[] = [];
    const watch = stuckWatch((m) => lines.push(m), 60_000, () => t);
    watch(c); // first seen at t=0
    t = 59_000;
    watch(c);
    expect(c.state.status).toBe(VoiceConnectionStatus.Signalling);
    t = 60_000;
    watch(c);
    expect(c.state.status).toBe(VoiceConnectionStatus.Destroyed);
    expect(lines).toEqual(["voice stuck in signalling for 60 s; rejoining"]);
  });

  test("a drop that recovered between two samples is not stuck", () => {
    // Fake connection: two short drops 90 s apart, each sampled while Connecting, Ready in between.
    let destroyed = 0;
    const c = Object.assign(new EventEmitter(), { state: { status: VoiceConnectionStatus.Connecting }, destroy: () => destroyed++ });
    const v = c as unknown as VoiceConnection;
    let t = 0;
    const watch = stuckWatch(() => {}, 60_000, () => t);
    watch(v); // first drop seen at t=0
    c.state.status = VoiceConnectionStatus.Ready;
    c.emit(VoiceConnectionStatus.Ready);
    c.state.status = VoiceConnectionStatus.Connecting; // second drop, not sampled while Ready
    t = 90_000;
    watch(v); // clock restarts here instead of counting 90 s
    expect(destroyed).toBe(0);
    t = 150_000;
    watch(v);
    expect(destroyed).toBe(1);
  });

  test("a new connection restarts the clock; null is ignored", () => {
    const a = connection().c;
    const b = connection().c;
    let t = 0;
    const watch = stuckWatch(() => {}, 60_000, () => t);
    watch(a);
    t = 60_000;
    watch(null);
    watch(b); // first seen at 60 s
    t = 119_000;
    watch(b);
    expect(b.state.status).toBe(VoiceConnectionStatus.Signalling);
    t = 120_000;
    watch(b);
    expect(b.state.status).toBe(VoiceConnectionStatus.Destroyed);
    expect(a.state.status).toBe(VoiceConnectionStatus.Signalling);
    a.destroy();
  });
});

describe("loginWithRetry", () => {
  const dnsError = () => Object.assign(new TypeError("getaddrinfo ETIMEOUT discord.com"), { code: "ETIMEOUT", syscall: "getaddrinfo" });

  test("retries a DNS timeout with backoff and resolves", async () => {
    let calls = 0;
    const waits: number[] = [];
    const lines: string[] = [];
    const res = await loginWithRetry(
      async () => {
        if (++calls < 3) throw dnsError();
        return "ok";
      },
      (m) => lines.push(m),
      async (ms) => waits.push(ms),
    );
    expect(res).toBe("ok");
    expect(calls).toBe(3);
    expect(waits).toEqual([5_000, 10_000]);
    expect(lines[0]).toContain("getaddrinfo ETIMEOUT");
  });

  test("a bad token is not retried", async () => {
    let calls = 0;
    const bad = Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" });
    const p = loginWithRetry(async () => { calls++; throw bad; }, () => {}, async () => {});
    await expect(p).rejects.toBe(bad);
    expect(calls).toBe(1);
  });

  test("backoff is capped at 5 min", () => {
    expect(loginDelay(0)).toBe(5_000);
    expect(loginDelay(3)).toBe(40_000);
    expect(loginDelay(20)).toBe(300_000);
  });
});

describe("envValue", () => {
  test("parses unquoted and quoted values, ignores commented lines and inline comments", () => {
    const raw = [
      "# RADIO_PROXY=socks5h://dead.example:1080",
      "RADIO_BOT_TOKEN=\"tok#123\"",
      "  # RADIO_STREAM_URL=https://ignored.example/live",
      "RADIO_STREAM_URL='https://youtube.com/live/ok'",
      "INLINE_EMPTY= # optional socks5h:// proxy",
      "INLINE_VAL=socks5h://good.example:1080 # trailing note",
      "EMPTY_KEY=",
    ].join("\n");
    expect(envValue(raw, "RADIO_PROXY")).toBe("");
    expect(envValue(raw, "RADIO_BOT_TOKEN")).toBe("tok#123");
    expect(envValue(raw, "RADIO_STREAM_URL")).toBe("https://youtube.com/live/ok");
    expect(envValue(raw, "INLINE_EMPTY")).toBe("");
    expect(envValue(raw, "INLINE_VAL")).toBe("socks5h://good.example:1080");
    expect(envValue(raw, "EMPTY_KEY")).toBe("");
    expect(envValue(raw, "MISSING")).toBe("");
  });
});

describe("createLiveFallback", () => {
  test("repro: a >60 s hung proxy producing 0 s audio fails over to local clips instead of looping forever", () => {
    const fb = createLiveFallback({ proxy: "socks5h://us-chi-wg-socks5-301.relays.mullvad.net:1080" });
    let now = 1_000_000;

    // 1. Direct attempt fails quickly with 0 s audio (YouTube bot check) -> tries visionos
    const m1 = fb.mode(now);
    expect(m1.live).toBe(true);
    if (m1.live) expect(m1.attempt.label).toBe("direct");
    now += 3_000;
    const r1 = fb.onLiveEnd(0, now);
    expect(r1.failed).toBe(true);
    expect(r1.message).toContain("retrying via visionos");

    // 2. visionos fails with 0 s audio -> tries proxy
    const m2 = fb.mode(now);
    expect(m2.live).toBe(true);
    if (m2.live) expect(m2.attempt.args).toEqual(["--extractor-args", "youtube:player_client=visionos"]);
    now += 3_000;
    const r2 = fb.onLiveEnd(0, now);
    expect(r2.failed).toBe(true);
    expect(r2.message).toContain("us-chi-wg-socks5-301.relays.mullvad.net:1080");

    // 3. Dead proxy hangs for 161 s (> 60 s wall clock!) and exits with 0 s audio -> MUST fail over to local clips
    const m3 = fb.mode(now);
    expect(m3.live).toBe(true);
    if (m3.live) expect(m3.attempt.args).toEqual(["--proxy", "socks5h://us-chi-wg-socks5-301.relays.mullvad.net:1080"]);
    now += 161_000;
    const r3 = fb.onLiveEnd(0, now);
    expect(r3.failed).toBe(true);
    expect(r3.message).toContain("local clips for 10 min");

    // 4. Local clips play during the 10-min backoff window
    expect(fb.mode(now + 60_000).live).toBe(false);

    // 5. After 10 min, resumes at direct (not stuck on dead proxy)
    const m5 = fb.mode(now + 10 * 60_000);
    expect(m5.live).toBe(true);
    if (m5.live) expect(m5.attempt.label).toBe("direct");
  });

  test("without proxy: direct -> visionos -> local clips", () => {
    const fb = createLiveFallback({ proxy: "" });
    const now = 5_000;
    expect(fb.onLiveEnd(0, now).message).toContain("visionos");
    expect(fb.onLiveEnd(5, now + 5_000).message).toContain("local clips");
    expect(fb.mode(now + 10_000).live).toBe(false);
  });

  test("healthy stream (>= 60 s audio) is not counted as a failure", () => {
    const fb = createLiveFallback({ proxy: "" });
    const res = fb.onLiveEnd(120, 10_000);
    expect(res.failed).toBe(false);
    expect(res.message).toBeNull();
    const next = fb.mode(10_000);
    expect(next.live).toBe(true);
    if (next.live) expect(next.attempt.label).toBe("direct");
  });

  test("reset clears backoff and route; resetRoute resets route without clearing backoff", () => {
    const fb = createLiveFallback({ proxy: "" });
    fb.onLiveEnd(0, 1_000); // moves to visionos
    fb.resetRoute();
    const m1 = fb.mode(2_000);
    expect(m1.live).toBe(true);
    if (m1.live) expect(m1.attempt.label).toBe("direct");

    // Exhaust routes into backoff
    fb.onLiveEnd(0, 2_000);
    fb.onLiveEnd(0, 3_000);
    expect(fb.mode(4_000).live).toBe(false);
    fb.resetRoute();
    expect(fb.mode(4_000).live).toBe(false);
    fb.reset();
    expect(fb.mode(4_000).live).toBe(true);
  });
});

describe("watchStartup", () => {
  test("fires onTimeout when no audio is produced within timeoutMs", () => {
    vi.useFakeTimers();
    try {
      let timedOut = 0;
      const cancel = watchStartup(() => 0, () => timedOut++, 25_000);
      vi.advanceTimersByTime(24_999);
      expect(timedOut).toBe(0);
      vi.advanceTimersByTime(1);
      expect(timedOut).toBe(1);
      cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not fire when audio has already been produced", () => {
    vi.useFakeTimers();
    try {
      let timedOut = 0;
      const cancel = watchStartup(() => 1.5, () => timedOut++, 25_000);
      vi.advanceTimersByTime(30_000);
      cancel();
      expect(timedOut).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not fire after cancel", () => {
    vi.useFakeTimers();
    try {
      let timedOut = 0;
      const cancel = watchStartup(() => 0, () => timedOut++, 25_000);
      cancel();
      vi.advanceTimersByTime(30_000);
      expect(timedOut).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
