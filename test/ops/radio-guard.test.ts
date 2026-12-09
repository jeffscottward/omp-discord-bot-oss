// Card radio-voice-crashes: the Lofi Radio exited on voice WebSocket errors and on a DNS timeout at login.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { joinVoiceChannel, VoiceConnectionStatus, type DiscordGatewayAdapterLibraryMethods, type VoiceConnection } from "@discordjs/voice";
import type { GatewayVoiceStateUpdateDispatchData } from "discord-api-types/v10";
import { guardVoice, loginDelay, loginWithRetry, stuckWatch } from "../../scripts/voice/radio-guard.ts";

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
