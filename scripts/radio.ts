// 📻 Lofi Radio: a second Discord bot that loops lofi clips in its own voice channel.
// Discord allows one voice connection per bot per server, and the main bot stays in 🎧 OMP Voice,
// so the radio needs its own bot token: ~/.config/omp-discord/radio.env (RADIO_BOT_TOKEN=...).
// Music: every .ogg in ~/.local/share/omp-discord-bot/radio/ plus the hold-music clips, shuffled.
// Owner 2026-10-15: the bot stays in the channel all the time; music plays while someone is listening
// and stops 5 minutes after the last person leaves.
import { createAudioPlayer, createAudioResource, entersState, joinVoiceChannel, AudioPlayerStatus, StreamType, VoiceConnectionStatus, type VoiceConnection } from "@discordjs/voice";
import { ActionRowBuilder, Client, Events, GatewayIntentBits, MessageFlags, StringSelectMenuBuilder, type VoiceBasedChannel } from "discord.js";
import { createReadStream, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { Transform } from "node:stream";
import { join } from "node:path";
import { CONFIG, GUILD_ID } from "../src/config.ts";
import { createLiveFallback, envValue, guardVoice, loginWithRetry, stuckWatch, watchStartup } from "./voice/radio-guard.ts";

const HOME = process.env.HOME ?? "";
const GUILD = GUILD_ID;
const CHANNEL = process.env.RADIO_CHANNEL_ID ?? CONFIG.radioChannelId;
const DIRS = [join(HOME, ".local/share/omp-discord-bot/radio"), join(HOME, ".local/share/omp-discord-bot/hold-music/ready")];
const env = readFileSync(join(HOME, ".config/omp-discord/radio.env"), "utf8");
const token = envValue(env, "RADIO_BOT_TOKEN");
if (!token) throw new Error("RADIO_BOT_TOKEN missing in radio.env");

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const tracks = () => DIRS.filter(existsSync).flatMap((d) => readdirSync(d).filter((f) => f.endsWith(".ogg") && !f.includes(".part")).map((f) => join(d, f)));
const shuffle = <T,>(a: T[]) => a.map((v) => [Math.random(), v] as const).sort((x, y) => x[0] - y[0]).map(([, v]) => v);

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
// Live input arrives in bursts; the default (5 missed frames) stopped playback every ~9 s.
const player = createAudioPlayer({ behaviors: { maxMissedFrames: 250 } });
let conn: VoiceConnection | null = null;
let queue: string[] = [];
let playing = false;
let active = false; // music wanted (someone is listening, or within the 5-min grace)
let stopTimer: ReturnType<typeof setTimeout> | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let streamGen = 0;
let activeStream: { stop: (intentional: boolean) => void } | null = null;
function stopActiveStream(intentional: boolean): void {
  if (intentional && retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  const cur = activeStream;
  activeStream = null;
  cur?.stop(intentional);
}
let joining = false;
const GRACE_MS = 5 * 60_000;
let failStreak = 0; // owner 2026-10-15: alert after repeated failures

function humans(ch: VoiceBasedChannel): number {
  return ch.members.filter((m) => !m.user.bot).size;
}

/** Owner 2026-10-31: stations to swap between with /station (a dropdown). The pick is kept across restarts. */
const STATIONS = [
  { id: "steezy", name: "🎧 STEEZYASFUCK lofi", url: process.env.RADIO_STREAM_URL || envValue(env, "RADIO_STREAM_URL") || "https://www.youtube.com/channel/UCsIg9WMfxjZZvwROleiVsQg/live" /* follows stream ID changes */ },
  { id: "lego-island", name: "🧱 LEGO Island Radio", url: "https://www.youtube.com/live/Poaxx9sMxjw" },
];
const STATION_FILE = join(HOME, ".config/omp-discord/radio-station");
let station = (() => {
  const saved = existsSync(STATION_FILE) ? readFileSync(STATION_FILE, "utf8").trim() : "";
  return STATIONS.find((s) => s.id === saved) ?? STATIONS[0]!;
})();
/** Optional SOCKS proxy for a final live-stream try (RADIO_PROXY in the environment or radio.env). Empty: no proxy retry. */
const PROXY = (process.env.RADIO_PROXY ?? envValue(env, "RADIO_PROXY")).trim();
/** Live-stream retry ladder (direct -> visionos -> optional proxy) + 10-min local-clip backoff. */
const liveFallback = createLiveFallback({ proxy: PROXY });
const STARTUP_TIMEOUT_MS = 25_000;

/**
 * Pass-through that logs startup buffering (debug, owner 2026-10-15): seconds of audio produced vs seconds
 * elapsed since the first audio. "ahead" below 0 means the player ran dry and inserted silence (a skip).
 */
function bufferProbe(label: string, launchedAt: number): { tap: Transform; produced: () => number } {
  let first = 0;
  let audio = 0;
  const checks = [5, 15, 30, 60];
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      const now = performance.now();
      if (!first) {
        first = now;
        log(`${label}: first audio ${((now - launchedAt) / 1000).toFixed(1)} s after start`);
      }
      for (let i = chunk.indexOf("OggS"); i >= 0 && i + 14 <= chunk.length; i = chunk.indexOf("OggS", i + 4)) {
        const g = Number(chunk.readBigInt64LE(i + 6));
        if (g > 0) audio = g / 48000;
      }
      const el = (now - first) / 1000;
      while (checks.length && el >= checks[0]!) log(`${label}: at ${checks.shift()} s, ${(audio - el).toFixed(1)} s ahead`);
      cb(null, chunk);
    },
  });
  return { tap, produced: () => audio };
}

function groupAlive(pgid: number | undefined): boolean {
  if (!pgid) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}
function killProc(proc: ChildProcess | null, sig: NodeJS.Signals): void {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.kill(sig); } catch {}
}
function killGroup(proc: ChildProcess | null, sig: NodeJS.Signals): void {
  if (!proc) return;
  if (proc.pid && (groupAlive(proc.pid) || (proc.exitCode === null && proc.signalCode === null))) {
    try {
      process.kill(-proc.pid, sig);
      return;
    } catch {}
  }
  killProc(proc, sig);
}

async function next(): Promise<void> {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }
  if (!conn || !active) return void (playing = false);
  stopActiveStream(true);
  // Owner 2026-10-14: play the STEEZYASFUCK 24/7 YouTube live stream; local clips are the fallback.
  // Debug 2026-10-15: the skips after joining came from loudnorm. Its 3 s look-ahead used up the start-up
  // buffer, and yt-dlp delivers the live stream just in time (one ~2 s segment every ~2.1 s), so the player
  // ran dry 16 times in the first ~30 s. The live stream now uses a fixed gain (no look-ahead, no buffering).
  // One yt-dlp call per start (the separate -g probe doubled YouTube requests and start-up time).
  // Owner 2026-10-15: `touch ~/.config/omp-discord/radio-local-only` plays local clips only (wobble comparison).
  const localOnly = existsSync(join(HOME, ".config/omp-discord/radio-local-only"));
  const decision = localOnly ? ({ live: false } as const) : liveFallback.mode(Date.now());
  const live = decision.live;
  let file: string | undefined;
  if (!live) {
    if (!queue.length) queue = shuffle(tracks());
    file = queue.shift();
    if (!file) return void (playing = false);
  }
  const launchedAt = performance.now();
  const launchStation = station.id; // a /station switch closes the old stream on purpose: not a failure
  const gen = ++streamGen;
  let intentionalStop = false;
  let reported = false;
  let killed = false;
  const src = live
    ? spawn("yt-dlp", ["--no-warnings", "-q", "--socket-timeout", "15", ...decision.attempt.args, "-f", "bestaudio", "--hls-use-mpegts", "-o", "-", station.url], { stdio: ["ignore", "pipe", "pipe"], detached: true })
    : null;
  // Live: yt-dlp follows the HLS playlist itself (ffmpeg on a -g URL stopped every ~7 s -> cut-outs).
  // -4 dB approximates the old loudnorm -18 LUFS target for a YouTube master (~-14 LUFS; estimate).
  const filter = live ? "volume=-4dB" : "loudnorm=I=-18";
  const ff = spawn("ffmpeg", ["-loglevel", "error", "-i", live ? "pipe:0" : file!, "-vn", "-af", filter, "-c:a", "libopus", "-ar", "48000", "-ac", "2", "-b:a", "96k", "-f", "ogg", "pipe:1"], { stdio: [live ? "pipe" : "ignore", "pipe", "pipe"] });
  ff.stderr?.on("data", (d) => log(`ffmpeg: ${String(d).trim().slice(0, 200)}`));
  const routeTag = live && decision.attempt.label !== "direct" ? ` (${decision.attempt.label})` : "";
  const label = live ? `live stream ${station.id}${routeTag}` : file!;
  const probe = bufferProbe(label, launchedAt);
  const reportLiveEnd = () => {
    if (reported || !live || intentionalStop || !active || launchStation !== station.id || gen !== streamGen) return;
    reported = true;
    const res = liveFallback.onLiveEnd(probe.produced(), Date.now());
    if (res.message) log(res.message);
  };
  let hardTimer: NodeJS.Timeout | undefined;
  const clearHard = () => {
    if (!hardTimer) return;
    const srcGone = !src || ((src.exitCode !== null || src.signalCode !== null) && !groupAlive(src.pid));
    const ffGone = ff.exitCode !== null || ff.signalCode !== null;
    if (srcGone && ffGone) {
      clearTimeout(hardTimer);
      hardTimer = undefined;
    }
  };
  src?.on("close", clearHard);
  const killChildren = () => {
    if (killed) return;
    killed = true;
    killGroup(src, "SIGTERM");
    killProc(ff, "SIGTERM");
    hardTimer = setTimeout(() => {
      hardTimer = undefined;
      killGroup(src, "SIGKILL");
      killProc(ff, "SIGKILL");
    }, 3_000);
    hardTimer.unref?.();
    clearHard();
  };
  const cancelStartup = live
    ? watchStartup(probe.produced, () => {
        if (gen !== streamGen || intentionalStop) return;
        log(`${label}: timed out (no audio after ${STARTUP_TIMEOUT_MS / 1000} s)`);
        killChildren();
      }, STARTUP_TIMEOUT_MS)
    : () => {};
  const handle = {
    stop(intentional: boolean) {
      if (intentional) intentionalStop = true;
      else reportLiveEnd();
      cancelStartup();
      killChildren();
    },
  };
  activeStream = handle;
  ff.on("close", (c) => {
    cancelStartup();
    if (activeStream === handle) activeStream = null;
    log(`ffmpeg exited ${c}`);
    reportLiveEnd();
    killChildren();
    clearHard();
  });
  if (src && ff.stdin) {
    src.stderr?.on("data", (d) => log(`yt-dlp: ${String(d).trim().split("\n")[0]!.slice(0, 200)}`));
    src.stdout.pipe(ff.stdin);
    ff.stdin.on("error", () => {});
  }
  ff.stdout!.pipe(probe.tap);
  player.play(createAudioResource(probe.tap, { inputType: StreamType.OggOpus }));
  playing = true;
  log(`playing ${label}`);
}
// Track ended or stream dropped: continue only while music is wanted (avoid reloading after a stop).
player.on(AudioPlayerStatus.Idle, () => {
  stopActiveStream(false);
  playing = false;
  if (active && !retryTimer) {
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void next();
    }, 1_000);
  }
});
player.on("error", (e) => log(`player: ${e.message}`));

function fail(why: string): void {
  log(`could not connect: ${why}`);
  if (++failStreak === 3)
    Bun.spawn(["bun", `${import.meta.dir}/notify-owner.ts`,
      "⚠️ **Lofi Radio cannot join 📻 Lofi Radio** (3 failed attempts; still retrying). Check that the bot can see the channel (View Channel, Connect, Speak).", "--stack", "infra"], { stdout: "ignore", stderr: "ignore" });
}

/** Stay connected all the time (owner 2026-10-15). */
async function ensureConnected(): Promise<VoiceBasedChannel | null> {
  const ch = await client.channels.fetch(CHANNEL).catch(() => null);
  if (!ch?.isVoiceBased()) {
    fail("channel not visible to the bot");
    return null;
  }
  if (conn || joining) return ch;
  joining = true;
  let c: VoiceConnection;
  try {
    c = joinVoiceChannel({ channelId: ch.id, guildId: GUILD, adapterCreator: ch.guild.voiceAdapterCreator, selfDeaf: true, debug: true });
  } catch (e) {
    joining = false; // else the radio never tries to join again
    fail(`join: ${(e as Error).message}`);
    return ch;
  }
  // Card radio-voice-crashes: a voice WebSocket failure is an `error` event; unhandled, it killed the process.
  guardVoice(c, log, () => {
    if (conn !== c) return;
    stopActiveStream(true);
    conn = null;
    playing = false;
  });
  // Debug 2026-10-30 (owner: "clicking and bubble sounds"): the rig side tested clean (source, transcode,
  // 20 ms send timing). Log DAVE end-to-end-encryption events (session init, transitions, MLS errors), so the
  // next report can be matched to a key change. Other debug lines (every WS message) are dropped.
  c.on("debug", (m) => {
    if (m.includes("[DAVE]")) log(`voice: ${m.replace(/\s+/g, " ").slice(0, 200)}`);
  });
  try {
    await entersState(c, VoiceConnectionStatus.Ready, 20_000);
  } catch {
    try { c.destroy(); } catch {}
    joining = false;
    fail("voice connection timed out");
    return ch;
  }
  joining = false;
  conn = c;
  c.subscribe(player);
  instrument(c);
  c.on(VoiceConnectionStatus.Disconnected, () => {
    void Promise.race([entersState(c, VoiceConnectionStatus.Signalling, 5_000), entersState(c, VoiceConnectionStatus.Connecting, 5_000)]).catch(() => {
      log("disconnected; reconnecting");
      try { c.destroy(); } catch {}
      if (conn !== c) return; // a newer connection may already play; guardVoice's onGone usually ran already
      stopActiveStream(true);
      conn = null;
      playing = false;
    });
  });
  if (failStreak >= 3) Bun.spawn(["bun", `${import.meta.dir}/notify-owner.ts`, "✅ **Lofi Radio is back in 📻 Lofi Radio.**", "--stack", "infra"], { stdout: "ignore", stderr: "ignore" });
  failStreak = 0;
  log("connected (always on)");
  return ch;
}

/**
 * Debug (owner 2026-10-15, "speeds up and slows down"): Discord clients stretch or squeeze audio when packets
 * arrive unevenly. Log how evenly we send the 20 ms packets and how much the event loop stalls, every 30 s.
 */
let sends: number[] = [];
let loopLagMax = 0;
function instrument(c: VoiceConnection): void {
  const orig = c.dispatchAudio.bind(c);
  c.dispatchAudio = () => {
    sends.push(performance.now());
    return orig();
  };
}
{
  let last = performance.now();
  setInterval(() => {
    const now = performance.now();
    loopLagMax = Math.max(loopLagMax, now - last - 50);
    last = now;
  }, 50);
  setInterval(() => {
    const t = sends;
    sends = [];
    const lag = loopLagMax;
    loopLagMax = 0;
    if (t.length < 10) return;
    const d = t.slice(1).map((x, i) => x - t[i]!).sort((a, b) => a - b);
    const q = (f: number) => d[Math.min(d.length - 1, Math.floor(f * d.length))]!.toFixed(1);
    const late = d.filter((x) => x > 40).length;
    const sec = (t.at(-1)! - t[0]!) / 1000;
    log(`net: ${t.length} packets in ${sec.toFixed(1)} s (${((t.length * 0.02) / sec * 100).toFixed(1)}% of real time); gap p50 ${q(0.5)} p99 ${q(0.99)} max ${q(1)} ms; ${late} gaps >40 ms; event-loop stall max ${lag.toFixed(0)} ms`);
  }, 30_000);
}

/** Debug: `kill -USR1 <pid>` plays 90 s even with nobody in the channel (for the stats above). */
process.on("SIGUSR1", () => {
  if (!conn) return log("test play: not connected");
  log("test play: 90 s");
  active = true;
  if (!playing) void next();
  setTimeout(() => void (async () => {
    const ch = await client.channels.fetch(CHANNEL).catch(() => null);
    if (ch?.isVoiceBased() && humans(ch) === 0 && !stopTimer) {
      active = false;
      stopActiveStream(true);
      player.stop(true);
      playing = false;
      log("test play: done");
    }
  })(), 90_000);
});

const watchStuck = stuckWatch(log);
/** sync() for event and timer callers: a rejection is logged (an unhandled one would end the process). */
function runSync(): void {
  sync().catch((e) => log(`sync: ${(e as Error).message}`));
}
async function sync(): Promise<void> {
  watchStuck(conn); // destroys a connection stuck not Ready; ensureConnected then joins again
  const ch = await ensureConnected();
  if (!ch || !conn) return;
  if (humans(ch) > 0) {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = undefined;
    }
    if (!active) {
      active = true;
      log("listener joined; music on");
    }
    if (!playing) void next();
  } else if (active && !stopTimer) {
    log("channel empty; music stops in 5 min unless someone returns");
    stopTimer = setTimeout(() => {
      stopTimer = undefined;
      active = false;
      stopActiveStream(true);
      liveFallback.resetRoute();
      player.stop(true);
      playing = false;
      log("music off (channel empty 5 min)");
    }, GRACE_MS);
  }
}

client.once(Events.ClientReady, () => {
  log(`ready; ${tracks().length} tracks; station ${station.id}`);
  void client.guilds.cache.get(GUILD)?.commands.create({ name: "station", description: "📻 Pick the Lofi Radio station" }).catch((e) => log(`slash: ${(e as Error).message}`));
  runSync();
  setInterval(runSync, 60_000); // reconnect after drops; re-check listeners
});
client.on(Events.InteractionCreate, async (i) => {
  try {
    if (i.isChatInputCommand() && i.commandName === "station") {
      const menu = new StringSelectMenuBuilder().setCustomId("radio-station").setPlaceholder(`Now: ${station.name}`)
        .addOptions(STATIONS.map((s) => ({ label: s.name, value: s.id, default: s.id === station.id })));
      await i.reply({ content: "📻 Pick a station:", components: [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu)], flags: MessageFlags.Ephemeral });
    } else if (i.isStringSelectMenu() && i.customId === "radio-station") {
      const pick = STATIONS.find((s) => s.id === i.values[0]);
      if (!pick) return;
      station = pick;
      writeFileSync(STATION_FILE, pick.id);
      liveFallback.reset();
      log(`station -> ${pick.id} by ${i.user.id}`);
      stopActiveStream(true);
      if (player.state.status !== AudioPlayerStatus.Idle) player.stop(true); // Idle handler starts the new station
      else if (active) void next();
      await i.deferUpdate();
      await i.deleteReply(); // close the menu after the pick (owner 2026-10-31)
    }
  } catch (e) {
    log(`station: ${(e as Error).message}`);
  }
});
client.on(Events.VoiceStateUpdate, (o, n) => {
  if (o.channelId === CHANNEL || n.channelId === CHANNEL) runSync();
});
client.on(Events.Error, (e) => log(`client error: ${e.message.slice(0, 200)}`));
// Card radio-voice-crashes: a DNS blip (getaddrinfo ETIMEOUT) at start no longer kills the process.
await loginWithRetry(() => client.login(token), log);
