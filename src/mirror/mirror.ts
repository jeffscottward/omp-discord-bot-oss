// Herdr tab ↔ Discord channel mirroring (read-only toward Herdr and the panes).
// Submodules (all re-exported here for backwards compatibility):
// - `src/mirror-types.ts`: shared types for mirroring and stall detection
// - `src/mirror-overflow.ts`: Discord category overflow, server sweep, config persistence, rate-limit guards
// - `src/mirror-parsers.ts`: Herdr/ps/JSONL parsers, channel naming/sorting, `sh`, transcript helpers
// - `src/mirror-progress.ts`: live progress reducer, subagent scan, and progress text renderer
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { CHIEF, isChiefName, isMainChannelName, stackNames } from "../core/chief.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ChannelType, ThreadAutoArchiveDuration, type Client, type Guild, type SendableChannels, type TextChannel, type ThreadChannel } from "discord.js";
import { CONFIG, CONFIG_FILE, CHIEF_CHANNEL_ID, CHIEF_SESSION, GUILD_ID, STATE_DIR } from "../config.ts";
import { Cause, Effect, Exit } from "effect";
import { atomicWriteJsonEffect, readJsonSafeEffect } from "../core/effect-runtime.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { classifyHerdrHealth, type PaneHealthStatus } from "../jobs/jobqueue.ts";
import { askInfo, isQuestionReply, questionLine, type AskInfo, type PaneWait } from "../jobs/quickreply.ts";
import { freshWatch, watchCheck, watchEvents } from "../jobs/stall.ts";
import { channelMention } from "../format/mention.ts";
import { SessionTail } from "../jobs/heartbeat.ts";
import type { HookEvent } from "../jobs/runfeed.ts";
import { isWorkingCard } from "./statuskeeper.ts";
import type { StackDef } from "../router/router.ts";
import { emojiKey } from "../router/stackemoji.ts";
import { categoryOrder, paneStack, parseStackCategories, stackCategoryName, surePaneStack, type StackCard } from "../router/stackcats.ts";

import type {
  Decision, LivePane, Machine, MirrorEntry, MirrorOptions, PaneQueueChannelSync,
  Progress, ProgressStep, ProgressSub, RigHerdr, ServerSweepResult, SessionEvent, StatusPoster,
  WaitHandler, WatchAction, WatchHandler, WatchState,
} from "./mirror-types.ts";
import {
  ARCHIVE_IDS, CATEGORY_IDS, CATEGORY_LIMIT, CREATE_WAIT_MAX_MS, DEFAULT_BOAT_PS_CMD,
  defaultCards, defaultStacks, DETACHED_CHANNEL_IDS, GUILD_CHANNEL_LIMIT, HOSTS,
  MOVES_PER_PASS, OVERFLOW_RETRY_MS, overflowKey, overflowList, overflowName, paneCategoryIds, parseSweepOutput, parseSweepRun,
  pickArchive, pickPaneCategory, rateLimitWait, rejectLongChannelCreate, runServerSweep,
  saveMirrorValue, saveOverflowIds, SERVER_FULL_RE, SERVER_SWEEP_AT, SERVER_SWEEP_GAP_MS, SERVER_SWEEP_MAX, serverChannelCount,
  STACK_CATEGORY_GAP_MS,
} from "./mirror-overflow.ts";
import {
  boatWorkerModels, boatWorkerPanes, busyReply, channelTitle, finalReplies, gitNotes,
  liveJobBusy, MAX_TAIL_BYTES, oneLine, ownerText, paneHasLiveOmp, parseHerdr,
  RENAME_GAP_MS, RENAME_SETTLE_MS, renameDue, sessionEvents, sh, sideSessionKey,
  slug, sortedChannelIds, sortKey, SSH_OPTS, stepLabel, tabHasBusyPane, tailOffset,
  transcriptExcerpt,
} from "./mirror-parsers.ts";
import {
  applyEvent, PROGRESS_EDIT_MS, PROGRESS_GIT, PROGRESS_STEPS, PROGRESS_SUBS,
  renderProgress, renderSubagents, scanSubagents,
} from "./mirror-progress.ts";

export * from "./mirror-types.ts";
export * from "./mirror-overflow.ts";
export * from "./mirror-parsers.ts";
export * from "./mirror-progress.ts";

const FILE = "src/mirror.ts";
const MAP_FILE = join(STATE_DIR, "agents.json");
const PRUNE_EVERY_MS = 24 * 3600_000;
/** First-sight turn-1 crash recency window (card dead-channel-e2big-error-guard). */
const FIRST_SIGHT_ERROR_MS = 5 * 60_000;
const GITHUB = join(homedir(), "Github");
const log = (...a: unknown[]) => console.log(new Date().toISOString(), "[mirror]", ...a);

/** Prefix for standalone turn-crash notices posted to mirrored channels (checked in src/main.ts post()). */
export const TURN_CRASH_PREFIX = "❌ **Agent turn crashed**";

/** Sanitize an assistant turn crash error for Discord: single line, no mentions or backticks, preserve `_` and `/`. */
export function sanitizeCrashError(error?: string, maxLen = 300): string {
  const cleaned = (error ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/`/g, "'")
    .replace(/<@[!&]?\d+>/g, "[mention]")
    .replace(/@/g, "@\u200b")
    .trim();
  if (!cleaned) return "unknown error";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export class Mirror {
  entries: MirrorEntry[] = [];
  hostOk = new Map<Machine, boolean>();
  /** Last raw answers for the rig (sync, every 15 s): `herdr pane list`, `herdr tab list` and the mc-*-worker processes. Null when Herdr did not answer. */
  rigHerdr: RigHerdr | null = null;
  /** Channel ids with a pane-mode run in progress (tail skips them). */
  busy = new Set<string>();
  #syncing = false;
  #askingHerdr = false;
  #herdrAsks = 0;
  #herdrKept = 0;
  #tailing = false;
  /** Channels whose status message has unsent changes, and when each was last edited. */
  #pending = new Set<string>();
  /** Channels queued for an immediate (non-throttled) status flush (e.g. initial Boat card or Stop). */
  #urgent = new Set<string>();
  /** Last rendered status text per channel (skip identical edits to save Discord rate limits). */
  #lastRendered = new Map<string, string>();
  /** Boat sandboxes already stopped (ignore late out-of-order telemetry). */
  #stoppedSandboxes = new Set<string>();
  /** Short-lived buffer for early Boat hooks arriving before mirror.sync() creates the entry. */
  #hookBuffer = new Map<string, { ts: number; ev: HookEvent }[]>();
  /** Card provider-logo-emoji: per-channel rename debounce (renameDue). */
  #renames = new Map<string, { want: string; since: number; last: number }>();
  /** Topic edits and moves without an answer from Discord yet: "topic:<channel id>", "move:<channel id>" (#edit). */
  #openEdits = new Set<string>();
  /** How long a sync pass waits for a channel move. Public for tests. */
  editWaitMs = 5_000;
  #lastEdit = new Map<string, number>();
  /** Consecutive failed status-card writes per channel for exponential retry backoff. */
  #flushFails = new Map<string, number>();
  /** Subagent session tails per subagent file (card job-subagents-line). */
  #subTails = new Map<string, SessionTail>();
  /** Wait cards of panes that closed or switched session; closed on the next tail. */
  #staleWaits: { e: MirrorEntry; w: PaneWait; why: string }[] = [];
  /** Posts one line to #omp-alerts (set by main). */
  alert: ((text: string) => void) | null = null;
  /** Categories already reported full in this bot run. */
  #fullAlerted = new Set<string>();
  /** Category id -> time until it counts as full (Discord said full while the cache count was lower). */
  #fullUntil = new Map<string, number>();
  #categoryFull(key: string, text: string): void {
    if (this.#fullAlerted.has(key)) return;
    this.#fullAlerted.add(key);
    this.alert?.(`⚠️ Discord category limit: ${text}.`);
  }
  /** Owner 2026-10-24: Discord blocked channel creates until this time (ms); the sync skips creates until then.
   * Owner 2026-10-30: saved in create-pause.json next to agents.json, so a restart does not send a refused create. */
  #pausedUntil = 0;
  get createPausedUntil(): number {
    return this.#pausedUntil;
  }
  set createPausedUntil(v: number) {
    this.#pausedUntil = v;
    const f = join(dirname(this.file), "create-pause.json");
    const writeExit = Effect.runSyncExit(atomicWriteJsonEffect(f, { until: v }, { mode: 0o600, pretty: false, hub: this.#hub }));
    if (Exit.isFailure(writeExit)) {
      const err = Cause.squash(writeExit.cause);
      const msg = err instanceof Error ? err.message : String(err);
      turboError({ file: FILE, line: 902, fn: "Mirror.createPausedUntil", label: "mirror-create-pause-save-failed" }, "error", err, undefined, this.#hub);
      log(`saving create pause failed: ${msg}`);
    }
  }
  /** Callback notified whenever a pane moves to a new channel (promote or channel recreate). */
  onPromote: ((paneId: string, oldChannelId: string, newChannelId: string) => void) | null = null;
  #jobQueue: PaneQueueChannelSync | null = null;
  #hub: TurboLogHub = turboHub;
  /** Non-null when agents.json was corrupt on startup and backed up instead of silently wiped. */
  corruptBackupPath: string | null = null;

  /** Attach the PaneJobQueue so `#promote()` and channel recreates keep `PaneQueue.channelId` synchronized. */
  attachJobQueue(jobQueue: PaneQueueChannelSync | null): void {
    this.#jobQueue = jobQueue;
  }

  #syncChannelId(paneId: string, oldChannelId: string, newChannelId: string, reason: "promote" | "recreate"): boolean {
    if (oldChannelId === newChannelId) return false;
    let queueSynced = false;
    if (this.#jobQueue) {
      try {
        queueSynced = this.#jobQueue.setChannelId(paneId, newChannelId);
      } catch (err) {
        turboError(
          { file: FILE, line: 926, fn: "Mirror.#syncChannelId", channelId: newChannelId, label: "mirror-queue-sync-error" },
          "error",
          err,
          `failed syncing jobQueue channelId for ${paneId}`,
          this.#hub,
        );
      }
    }
    if (this.onPromote) {
      try {
        this.onPromote(paneId, oldChannelId, newChannelId);
      } catch (err) {
        turboError(
          { file: FILE, line: 938, fn: "Mirror.#syncChannelId", channelId: newChannelId, label: "mirror-onPromote-error" },
          "error",
          err,
          `onPromote callback failed for ${paneId}`,
          this.#hub,
        );
      }
    }
    turboState(
      {
        file: FILE,
        line: 949,
        fn: "Mirror.#syncChannelId",
        machineId: "mirrorPane",
        actorId: `mirrorPane:${paneId}`,
        channelId: newChannelId,
        prevState: reason === "promote" ? "active.channelBinding.threadOnly" : "active.channelBinding.promotedChannel",
        nextState: "active.channelBinding.promotedChannel",
        eventType: reason === "promote" ? "PROMOTE" : "RECREATE_CHANNEL",
        stateContext: { paneId, oldChannelId, newChannelId, queueSynced },
      },
      this.#hub,
    );
    return queueSynced;
  }
  /** Text channel that holds pane threads while creates are blocked (config mirror.threadHome). */
  threadHome: string = CONFIG.mirror.threadHome ?? "";
  /** Card desktop-medic: tab name prefix -> channel that holds one thread per matching pane for good (config mirror.tabThreads). */
  tabThreads: { prefix: string; channel: string }[] = CONFIG.mirror.tabThreads ?? [];
  /** The channel whose threads hold the panes of this tab for good, else undefined. */
  tabHome(tab: string): string | undefined {
    return this.tabThreads.find((x) => tab.startsWith(x.prefix))?.channel;
  }
  /** The entry has its final place: a channel of its own, or its permanent tab thread. */
  isPlaced(e: Pick<MirrorEntry, "threadOnly" | "tabThread">): boolean {
    return !e.threadOnly || !!e.tabThread;
  }
  /** Pane id -> last "no channel" reason logged, so a skipped create logs once, not every 15 s (4,062 lines in 36 h). */
  #skipLogged = new Map<string, string>();
  #skip(p: LivePane, why: string): null {
    if (this.#skipLogged.get(p.paneId) !== why) log(`no channel for ${p.name} (${p.machine}:${p.paneId}): ${why}`);
    this.#skipLogged.set(p.paneId, why);
    return null;
  }
  /** Chief channel id: no pane status card there (tests set a fixed id). */
  chiefId: string = CHIEF_CHANNEL_ID;
  /** config.json that keeps `mirror.overflow` (tests point it at a scratch file). */
  configFile = CONFIG_FILE;
  /** Last overflow-category create attempt (ms); at most one try per OVERFLOW_RETRY_MS after a failure. */
  #overflowFailedAt = 0;
  /** Last failed 🧵 jobs channel create and last failed thread-to-channel move (ms); retried after OVERFLOW_RETRY_MS.
   * One move time per host: a refused create stops the moves of all thread-only panes of that host for the window. */
  #homeFailedAt = 0;
  #promoteFailedAt = new Map<Machine, number>();
  /** Thread id -> its last refused move to a channel (every refusal that starts the #promoteFailedAt wait). */
  #promoteRefusedAt = new Map<string, number>();
  /** Thread creates refused (permission, thread cap, rate limit) until this time (ms). */
  #threadBlockedUntil = new Map<string, number>(); // per home channel: one refusing channel must not stop the others
  /** Owner 2026-10-30 (card mirror-create-loop): Herdr tab -> last refused channel create (ms). One try per pane per
   * OVERFLOW_RETRY_MS; rate limits (createPausedUntil) and full categories (#fullUntil) have their own gates.
   * Keyed by tab id: a Herdr restart changes pane ids, not tab ids. */
  #paneCreateFailedAt = new Map<string, number>();
  /** Channel id -> last failed move into a stack category (ms); retried after OVERFLOW_RETRY_MS. */
  #moveFailedAt = new Map<string, number>();
  /** Posts one line to Chief (set by main); null: #omp-alerts (`alert`). */
  alertChief: ((text: string) => void) | null = null;
  /** One Chief alert per key in this bot run. */
  #alertOnce(key: string, text: string): void {
    if (this.#fullAlerted.has(key)) return;
    this.#fullAlerted.add(key);
    (this.alertChief ?? this.alert)?.(text);
  }
  /** Owner 2026-10-30 (card bot-upgrades-1030): stack name -> category ids (config mirror.stackCategories).
   * null: no split (rig panes use 🖥️ Rig + overflow). Tests set it. */
  stackCats: Record<string, string[]> | null = CONFIG.mirror.stackCategories ? parseStackCategories(CONFIG.mirror.stackCategories) : null;
  /** Stacks and Chief cards for paneStack() (tests replace them). */
  stacks: () => StackDef[] = defaultStacks;
  cards: () => StackCard[] = defaultCards;
  /** Last category create of any kind (ms) and last failed stack-category create (ms, all stacks share it):
   * one category at a time, and one try per hour after a failure. */
  #lastCatCreate = 0;
  #catFailedAt = 0;
  /** Owner 2026-11-07 (card server-full-auto-drop): the server-full sweep. Null (off) unless main.ts sets it to
   * runServerSweep: a test with a full fake guild must never run a real drop with the rig's bot token. */
  serverSweep: ((hold: string[]) => Promise<ServerSweepResult>) | null = null;
  /** Channels of panes matched again in the current sync pass (their agents.json entry is saved at the pass end). */
  #passHold = new Set<string>();
  #sweepAt = 0;
  #sweeping: Promise<number> | null = null;
  /** Channels the last sweep deleted: a caller inside its window may try its create again. */
  #lastFreed = 0;
  /** Discord refused a create as "server full" and the sweep freed nothing: until then a create first tries a sweep. */
  #serverFullUntil = 0;
  /**
   * Owner 2026-11-07: run the server-full sweep (one at a time, at most one per SERVER_SWEEP_GAP_MS, never more than
   * SERVER_SWEEP_MAX channels), drop the deleted ids from the cache, reopen the gates the full server closed and tell
   * #omp-alerts once with the names. Returns the number of channels deleted (inside the window: the last sweep's).
   * Public for tests.
   */
  async sweepServer(guild: Guild, why: string): Promise<number> {
    const sweep = this.serverSweep;
    if (!sweep) return 0; // no sweeper wired (tests, or main.ts did not set one)
    if (this.#sweeping) return this.#sweeping;
    if (Date.now() - this.#sweepAt < SERVER_SWEEP_GAP_MS) return this.#lastFreed;
    this.#sweepAt = Date.now();
    this.#lastFreed = 0;
    const hour = Math.floor(Date.now() / OVERFLOW_RETRY_MS);
    const run = async (): Promise<number> => {
      await null; // the single-flight promise below is set before any of this runs
      try {
        const hold = new Set([...this.#passHold, ...this.detached, ...this.entries.filter((x) => !x.archived).map((x) => x.channelId)]);
        const r = await sweep([...hold]);
        if (!r.ids.length) {
          log(`server sweep (${why}): no deletable channel`);
          this.#alertOnce(`sweep-none:${hour}`, `⚠️ The Discord server is full (${why}) and the sweep found no channel it may delete (all held: open card, ask menu, queued job, keep list, live pane or active in the last hour). At 500 channels new jobs use a 🧵 thread until a slot frees.`);
          return 0;
        }
        for (const id of r.ids) guild.channels.cache.delete(id);
        if (r.ids.length > SERVER_SWEEP_MAX) this.alert?.(`🚨 The server-full sweep deleted ${r.ids.length} channels, more than the ${SERVER_SWEEP_MAX} allowed. Check scripts/purge-archive.py --drop-oldest.`);
        // Freed slots reopen only the gates the full server closed (other failures keep their own hour-long gates):
        // the "server full" window, and the one-per-minute category gap, so a category is made right after the sweep.
        this.#serverFullUntil = 0;
        this.#lastCatCreate = 0;
        this.#fullAlerted.delete("guild-limit");
        this.#lastFreed = r.ids.length;
        const names = r.names.map((n) => `#${n}`).join(", ");
        log(`server sweep (${why}): deleted ${r.ids.length} oldest idle channels: ${names}`);
        this.alert?.(`🧹 The Discord server was full (${why}): deleted the ${r.ids.length} oldest idle closed-job channels (JSON + HTML copies saved): ${names}. Job channels are created now.`);
        return r.ids.length;
      } catch (err) {
        log(`server sweep (${why}) failed: ${(err as Error).message}`);
        this.#alertOnce(`sweep-fail:${hour}`, `⚠️ The Discord server is full (${why}) and the channel sweep failed: ${(err as Error).message.slice(0, 300)}. New jobs use a 🧵 thread meanwhile.`);
        return 0;
      } finally {
        this.#sweeping = null;
      }
    };
    this.#sweeping = run();
    return this.#sweeping;
  }
  /**
   * Permission overwrites for a new pane category, copied from the first existing category among `ids`
   * (🖥️ Rig first). Null when none exists: the caller must not create a category with server default permissions.
   */
  #overwrites(guild: Guild, ids: string[]): { id: string; type: number; allow: bigint; deny: bigint }[] | null {
    for (const id of ids) {
      const c = id ? guild.channels.cache.get(id) : undefined;
      if (c && "permissionOverwrites" in c) return [...c.permissionOverwrites.cache.values()].map((o) => ({ id: o.id, type: o.type, allow: o.allow.bitfield, deny: o.deny.bitfield }));
    }
    return null;
  }
  /**
   * Owner 2026-10-30 (card bot-upgrades-1030): create the next category of a stack ("💹 trading", then
   * "💹 trading 2") with the 🖥️ Rig permission overwrites, after the last pane category, and save it in config.json
   * `mirror.stackCategories`. At most one category create per STACK_CATEGORY_GAP_MS, never during a create pause,
   * and one try per OVERFLOW_RETRY_MS after any failure (all stacks). Returns the id or undefined. Public for tests.
   */
  async addStackCategory(guild: Guild, stack: StackDef, ids: string[], baseId: string): Promise<string | undefined> {
    const now = Date.now();
    if (!this.stackCats || now < this.createPausedUntil || now - this.#lastCatCreate < STACK_CATEGORY_GAP_MS) return undefined;
    // Card server-full-auto-drop: Discord said "server full" -> no category create until the sweep frees slots.
    if (now - this.#catFailedAt < OVERFLOW_RETRY_MS || now < this.#serverFullUntil) return undefined;
    const channels = serverChannelCount(guild);
    // The server limit is the sweep's job (make() sweeps at SERVER_SWEEP_AT), so this local refusal sets no hour-long
    // failure gate. A category needs room for itself and its first channel.
    if (channels >= GUILD_CHANNEL_LIMIT - 1) {
      this.#categoryFull("guild-limit", `the server has ${channels}/${GUILD_CHANNEL_LIMIT} channels; no new stack category`);
      return undefined;
    }
    const allIds = [baseId, ...Object.values(this.stackCats).flat(), ...overflowList("rig")];
    const permissionOverwrites = this.#overwrites(guild, allIds);
    if (!permissionOverwrites) {
      this.#catFailedAt = now;
      this.#alertOnce("stackcat-noperm", "⚠️ No pane category is left to copy permissions from, so the bot does not create stack categories (a new one would use the server default permissions). Create one category with the right permissions and add its id to config.json mirror.stackCategories.");
      return undefined;
    }
    this.#lastCatCreate = now;
    const positions = allIds
      .map((id) => guild.channels.cache.get(id))
      .map((c) => (c && "position" in c && typeof c.position === "number" ? c.position : -1))
      .filter((x) => x >= 0);
    // The next unused name: after "💹 trading" was deleted, "💹 trading 2" stays and the new one is "💹 trading 3".
    const taken = new Set(ids.map((id) => guild.channels.cache.get(id)?.name));
    let k = ids.length;
    while (taken.has(stackCategoryName(stack, k))) k++;
    const name = stackCategoryName(stack, k);
    try {
      const cat = await guild.channels.create({ name, type: ChannelType.GuildCategory, permissionOverwrites, ...(positions.length ? { position: Math.max(...positions) + 1 } : {}), reason: `stack ${stack.name} pane channels` });
      this.stackCats[stack.name] = [...ids, cat.id];
      log(`created stack category ${name} (${cat.id})`);
      // Owner 2026-11-01: bots cannot mute a category; tell the owner so they can mute it once.
      this.alert?.(`🗂️ New category "${name}" ${channelMention(cat.id, "")}: mute it once (long-press → Mute) and its future channels stay quiet.`);
      await this.orderCategories(guild, baseId);
      try {
        saveMirrorValue("stackCategories", this.stackCats, this.configFile);
      } catch (e) {
        log(`stack category ${cat.id} made, but saving config.json failed: ${(e as Error).message}`);
        this.alert?.(`⚠️ Created category "${name}" (${cat.id}) but could not save it in config.json mirror.stackCategories: ${(e as Error).message}. Add the id by hand before the next bot restart.`);
      }
      return cat.id;
    } catch (err) {
      // Server full (30013): the sweep in make() handles it (and reopens the category gap), not the hour-long gate.
      const full = SERVER_FULL_RE.test((err as Error).message);
      if (full) this.#serverFullUntil = Date.now() + SERVER_SWEEP_GAP_MS;
      else this.#catFailedAt = Date.now();
      const wait = rateLimitWait(err);
      if (wait !== null) this.createPausedUntil = Date.now() + wait;
      log(`create stack category ${name} failed: ${(err as Error).message}`);
      if (wait === null && !full) this.#alertOnce("stackcat-fail", `⚠️ Could not create category "${name}" (${(err as Error).message}). Pane channels stay in 🖥️ Rig; the bot tries one stack category again in one hour.`);
      return undefined;
    }
  }
  /** Category order fixed in this bot run (one try per run; each new stack category orders again). */
  #catsOrdered = false;
  /**
   * Owner 2026-10-30 (review): keep 🖥️ Rig and the stack categories together (stacks by name, each stack's
   * overflow after it); the other categories keep their order. One bulk PATCH, only when the order is off.
   */
  async orderCategories(guild: Guild, baseId: string): Promise<void> {
    this.#catsOrdered = true;
    if (!this.stackCats) return;
    // Owner 2026-11-07 (card stack-emoji-unique): a stack whose emoji changed renames its categories once per run.
    const byName = new Map(this.stacks().map((s) => [s.name, s]));
    for (const [name, ids] of Object.entries(this.stackCats)) {
      const stack = byName.get(name);
      if (!stack) continue;
      for (const id of ids) {
        const cat = guild.channels.cache.get(id);
        const m = cat?.name.match(new RegExp(`^(.*?) ((?:${stackNames(name).map((n) => n.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")).join("|")})(?: \\d+)?)$`));
        if (!cat || !m || emojiKey(m[1]!) === emojiKey(stack.emoji ?? "")) continue;
        const want = `${stack.emoji} ${m[2]}`.slice(0, 100);
        // Not awaited: a channel rename rate limit (2 per 10 min) must not stall startup or the reorder below.
        void cat.edit({ name: want, reason: "unique stack emoji" }).then(() => log(`renamed category ${cat.name} -> ${want}`), (err: Error) => log(`rename category ${id} failed: ${err.message}`));
      }
    }
    const group = [baseId, ...Object.keys(this.stackCats).sort().flatMap((s) => this.stackCats?.[s] ?? [])];
    const cats = [...guild.channels.cache.values()]
      .filter((c) => c.type === ChannelType.GuildCategory)
      .map((c) => ({ id: c.id, position: "position" in c && typeof c.position === "number" ? c.position : 0 }));
    const want = categoryOrder(cats, group);
    const now = categoryOrder(cats, []);
    if (want.join() === now.join() && new Set(cats.map((c) => c.position)).size === cats.length) return;
    log(`order ${want.length} categories`);
    await guild.channels.setPositions(want.map((id, i) => ({ channel: id, position: i }))).catch((err: Error) => log(`category order failed: ${err.message}`));
  }
  /**
   * Owner 2026-10-28 (card stack-catalog): create the next pane overflow category with the same permission
   * overwrites as the machine's own category, add it to OVERFLOW_IDS and `cats`, and save it in config.json.
   * Returns its id, or undefined (alerted once) when it cannot be made. Public for tests.
   */
  async addOverflow(guild: Guild, baseId: string, cats: string[], machine = "rig"): Promise<string | undefined> {
    const list = overflowList(machine);
    if (Date.now() - this.#overflowFailedAt < OVERFLOW_RETRY_MS || Date.now() - this.#lastCatCreate < STACK_CATEGORY_GAP_MS || Date.now() < this.#serverFullUntil) return undefined;
    // Threads do not count toward the server limit (the cache holds active threads too).
    const channels = serverChannelCount(guild);
    if (channels >= GUILD_CHANNEL_LIMIT - 1) {
      // No hour-long gate for the server limit: the sweep in make() frees slots and the next try may run at once.
      this.#categoryFull("guild-limit", `the server has ${channels}/${GUILD_CHANNEL_LIMIT} channels; no new pane category`);
      return undefined;
    }
    const base = guild.channels.cache.get(baseId);
    const last = guild.channels.cache.get(cats[cats.length - 1] ?? baseId);
    const name = overflowName(base?.name ?? "🖥️ Rig", cats.length);
    // Never a pane category with server default permissions (owner privacy): copy 🖥️ Rig, else an overflow category.
    const permissionOverwrites = this.#overwrites(guild, [baseId, ...cats]);
    if (!permissionOverwrites) {
      this.#overflowFailedAt = Date.now();
      this.#categoryFull("no-perm-source", `no ${machine} pane category is left to copy permissions from; no new pane category`);
      return undefined;
    }
    this.#lastCatCreate = Date.now();
    try {
      const cat = await guild.channels.create({ name, type: ChannelType.GuildCategory, permissionOverwrites, ...(last && "position" in last ? { position: last.position + 1 } : {}), reason: "pane categories full" });
      list.push(cat.id);
      cats.push(cat.id);
      try {
        saveOverflowIds(list, this.configFile, overflowKey(machine));
      } catch (e) {
        log(`overflow category ${cat.id} made, but saving config.json failed: ${(e as Error).message}`);
        this.alert?.(`⚠️ Created pane category "${name}" (${cat.id}) but could not save it in config.json mirror.overflow: ${(e as Error).message}. Add the id by hand before the next bot restart.`);
      }
      log(`created overflow category ${name} (${cat.id}); pane categories: ${cats.length}`);
      this.alert?.(`🗂️ All pane categories were full: created category "${name}" ${channelMention(cat.id, "")} for new pane channels. Mute it once (long-press → Mute) and its future channels stay quiet.`);
      return cat.id;
    } catch (err) {
      // Server full (30013): the sweep in make() handles it (and reopens the category gap), not the hour-long gate.
      if (SERVER_FULL_RE.test((err as Error).message)) this.#serverFullUntil = Date.now() + SERVER_SWEEP_GAP_MS;
      else this.#overflowFailedAt = Date.now();
      const wait = rateLimitWait(err);
      if (wait !== null) this.createPausedUntil = Date.now() + wait;
      log(`create overflow category ${name} failed: ${(err as Error).message}`);
      this.#categoryFull(`overflow:${Math.floor(Date.now() / OVERFLOW_RETRY_MS)}`, `pane categories are full and creating "${name}" failed (${(err as Error).message}); new panes get no channel`);
      return undefined;
    }
  }

  constructor(
    private client: Client | null,
    private file = MAP_FILE,
    /** Channel ids detached from their pane: never updated, renamed, archived or tailed. */
    private detached: Set<string> = DETACHED_CHANNEL_IDS,
    opts: MirrorOptions = {},
  ) {
    this.#jobQueue = opts.jobQueue ?? null;
    this.onPromote = opts.onPromote ?? null;
    this.#hub = opts.hub ?? turboHub;
    try {
      const saved: unknown = JSON.parse(readFileSync(join(dirname(file), "create-pause.json"), "utf8"));
      if (saved && typeof saved === "object" && "until" in saved && typeof saved.until === "number") this.#pausedUntil = saved.until;
    } catch { /* no saved pause */ }
    const loadExit = Effect.runSyncExit(
      readJsonSafeEffect<MirrorEntry[]>(
        file,
        (raw) => {
          if (!Array.isArray(raw)) throw new Error("agents.json root must be a JSON array");
          return raw as MirrorEntry[];
        },
        { backupCorrupt: true, label: "mirror:agents-json", hub: this.#hub },
      ),
    );
    if (Exit.isSuccess(loadExit)) {
      this.entries = loadExit.value.map(
        ({ machine, paneId, tabId, workspace, tab, name, channelId, archived, cwd, sessionFile, offset, progress, watch, wait, threadOnly, tabThread, boat, boatModel, sandboxId, lastErrorKey }) =>
          ({
            machine, paneId, tabId, workspace, tab, name, channelId, archived, cwd, sessionFile, offset, progress, watch, wait,
            ...(threadOnly ? { threadOnly } : {}),
            ...(tabThread ? { tabThread } : {}),
            ...(boat ? { boat } : {}),
            ...(boatModel ? { boatModel } : {}),
            ...(sandboxId ? { sandboxId } : {}),
            ...(lastErrorKey ? { lastErrorKey } : {}),
          }),
      );
      turboLog(
        { file: FILE, line: 1196, fn: "Mirror.constructor", label: "mirror-loaded" },
        "loaded",
        { file, entryCount: this.entries.length },
        undefined,
        this.#hub,
      );
    } else {
      const err = Cause.squash(loadExit.cause) as { code?: string; backupPath?: string; message?: string };
      this.entries = [];
      if (err?.code !== "ENOENT") {
        this.corruptBackupPath = err?.backupPath ?? null;
        turboError(
          { file: FILE, line: 1207, fn: "Mirror.constructor", label: "mirror-agents-json-corrupt" },
          "corruptAgentsJson",
          { file, backupPath: this.corruptBackupPath, code: err?.code, message: err?.message },
          `agents.json corrupt; preserved backup at ${this.corruptBackupPath ?? "unavailable"}`,
          this.#hub,
        );
        log(`ERROR: agents.json corrupt (${err?.message ?? "parse error"}); backed up to ${this.corruptBackupPath ?? "(backup failed)"}; refusing silent wipe`);
      }
    }
  }

  #prunedAt = 0;

  /**
   * Card agents-json-prune (owner 2026-11-09): drop archived entries whose Discord channel no longer exists.
   * purge-archive.py only needs archived entries while their channel exists (it deletes the channel, then the
   * entry is dead weight); the learners read OMP session logs, never agents.json. Thread entries (threads are not
   * all in the guild cache) and detached channels are kept. Returns the number dropped; the caller saves.
   */
  pruneArchived(channelExists: (id: string) => boolean): number {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => !e.archived || e.threadOnly || this.detached.has(e.channelId) || channelExists(e.channelId));
    return before - this.entries.length;
  }

  save(): void {
    // Never silently overwrite a corrupt agents.json with an empty array before any live entries exist.
    if (this.corruptBackupPath && this.entries.length === 0 && existsSync(this.file)) {
      turboWarn(
        { file: FILE, line: 1205, fn: "Mirror.save", label: "mirror-skip-empty-overwrite" },
        "skipSave",
        { file: this.file, corruptBackupPath: this.corruptBackupPath },
        "refusing to overwrite corrupt agents.json with empty list",
        this.#hub,
      );
      return;
    }
    const writeExit = Effect.runSyncExit(
      atomicWriteJsonEffect(this.file, this.entries, { mode: 0o600, pretty: true, hub: this.#hub }),
    );
    if (Exit.isFailure(writeExit)) {
      const err = Cause.squash(writeExit.cause);
      const msg = err instanceof Error ? err.message : String(err);
      turboError({ file: FILE, line: 1219, fn: "Mirror.save", label: "mirror-save-failed" }, "error", err, undefined, this.#hub);
      log(`agents.json save failed: ${msg}`);
    }
  }

  /** Owner 2026-10-30: the live channel of a card's `job` token (pane id, tab id, tab label or channel name). Rig only: card jobs are rig panes, ids repeat per machine. */
  byJob(token: string, includeArchived = false): MirrorEntry | undefined {
    const t = token.trim().toLowerCase();
    if (!t) return undefined;
    const matchIn = (pool: MirrorEntry[]): MirrorEntry | null | undefined => {
      // Ids first, labels only when no id matches; more than one channel = ambiguous (null, never guess).
      for (const keys of [(e: MirrorEntry) => [e.paneId, e.tabId], (e: MirrorEntry) => [e.tab, e.name]]) {
        const hits = new Set(pool.filter((e) => keys(e).some((v) => v?.toLowerCase() === t)).map((e) => e.channelId));
        if (hits.size === 1) return pool.find((e) => e.channelId === [...hits][0]);
        if (hits.size > 1) return null;
      }
      return undefined;
    };
    const live = this.entries.filter((e) => e.machine === "rig" && !e.archived && !this.detached.has(e.channelId));
    const liveHit = matchIn(live);
    if (liveHit !== undefined || !includeArchived) return liveHit ?? undefined;
    const archived = this.entries.filter((e) => e.machine === "rig" && e.archived && !this.detached.has(e.channelId));
    return matchIn(archived) ?? undefined;
  }

  /** Card stack-job-channel-update: id of the pane's own live channel (or its permanent tab thread); undefined for a
   * fallback thread, a closed pane or a deleted channel. */
  ownChannel(machine: Machine, paneId: string, exists: (id: string) => boolean): string | undefined {
    return this.entries.find((e) => e.machine === machine && e.paneId === paneId && !e.archived && this.isPlaced(e) && !this.detached.has(e.channelId) && exists(e.channelId))?.channelId;
  }

  byChannel(channelId: string): MirrorEntry | undefined {
    if (this.detached.has(channelId)) return undefined; // local-omp channels: never a pane route
    return this.entries.find((e) => e.channelId === channelId);
  }

  /**
   * Owner 2026-10-30: the pane entry for a message channel, and the thread id when the message is in a thread
   * under the pane channel. A pane thread in the 🧵 jobs channel is the pane's own channel (threadId null).
   */
  resolve(channelId: string, parentId: string | null): { entry: MirrorEntry | undefined; threadId: string | null } {
    const own = this.byChannel(channelId);
    if (own?.threadOnly) return { entry: own, threadId: null };
    return { entry: this.byChannel(parentId ?? channelId), threadId: parentId ? channelId : null };
  }

  /** Reconcile live panes (one host) into entries; pure apart from entry mutation. Returns work to do. */
  plan(machine: Machine, live: LivePane[]): { create: LivePane[]; update: { e: MirrorEntry; p: LivePane }[]; archive: MirrorEntry[] } {
    const liveIds = new Set(live.map((p) => p.paneId));
    const create: LivePane[] = [];
    const update: { e: MirrorEntry; p: LivePane }[] = [];
    const claimed = new Set<MirrorEntry>();
    const free = (x: MirrorEntry) => x.machine === machine && !claimed.has(x);
    // Detached channels keep their pane claimed (no new channel for it) but get no update or archive.
    for (const x of this.entries) if (x.machine === machine && this.detached.has(x.channelId)) claimed.add(x);
    // Stable mapping: pane id first (all panes), then tab id (Herdr restart changes pane ids), then name.
    const exact = new Map(live.map((p) => [p, this.entries.find((x) => free(x) && x.paneId === p.paneId)]));
    for (const e of exact.values()) if (e) claimed.add(e);
    const detachedPanes = new Set(this.entries.filter((x) => x.machine === machine && this.detached.has(x.channelId)).map((x) => x.paneId));
    for (const p of live) {
      if (detachedPanes.has(p.paneId)) continue;
      const e =
        exact.get(p) ??
        this.entries.find((x) => free(x) && x.tabId === p.tabId && !liveIds.has(x.paneId)) ??
        // Two jobs can have the same tab name (card desktop-medic): a tab with its own thread channel never matches by name.
        (this.tabHome(p.tab) ? undefined : this.entries.find((x) => free(x) && !x.tabThread && x.name === p.name && !liveIds.has(x.paneId)));
      if (e) {
        claimed.add(e);
        update.push({ e, p });
      } else create.push(p);
    }
    const archive = this.entries.filter((x) => x.machine === machine && !x.archived && !claimed.has(x));
    return { create, update, archive };
  }

  /**
   * The text channel that holds pane threads: config mirror.threadHome, else #omp-alerts (owner 2026-10-31).
   * Never creates a channel; returns undefined when neither channel exists. Single source of truth for
   * #thread(); public for tests.
   */
  async threadHomeChannel(guild: Guild): Promise<TextChannel | undefined> {
    // Owner 2026-10-31: job threads open in #omp-alerts (an existing channel); the bot never creates a 🧵-jobs channel.
    const id = this.threadHome || CONFIG.alertsChannelId || "";
    const have = id ? guild.channels.cache.get(id) : undefined;
    return have?.type === ChannelType.GuildText ? (have as TextChannel) : undefined;
  }


  /** The existing text channel of tabHome(); undefined when it was deleted, so the pane gets a normal channel. */
  #tabChannel(guild: Guild, p: LivePane): TextChannel | undefined {
    const ch = guild.channels.cache.get(this.tabHome(p.tab) ?? "");
    return ch?.type === ChannelType.GuildText ? (ch as TextChannel) : undefined;
  }

  /** A public thread for the pane in the thread home (threadHomeChannel); its first message holds the topic text. */
  async #thread(guild: Guild, p: LivePane, why: string, pinned?: TextChannel): Promise<{ id: string; threadOnly: true; tabThread?: true } | null> {
    // A refused tab thread continues to a normal channel: its reason is logged under its own key, once.
    const skip = (reason: string) => this.#skip(pinned ? { ...p, paneId: `${p.paneId} (tab channel)` } : p, reason);
    // Only an existing home is used (no create call): the tab's own channel (`pinned`), else mirror.threadHome, else #omp-alerts.
    const home = pinned ?? (await this.threadHomeChannel(guild));
    if (!home) return skip(`${why}; no thread home (mirror.threadHome or #omp-alerts)`);
    // A refused thread create (permission, thread cap, rate limit) is retried only after the block ends.
    const blocked = this.#threadBlockedUntil.get(home.id) ?? 0;
    if (Date.now() < blocked) return skip(`${why}; thread creates blocked until ${new Date(blocked).toISOString()}`);
    try {
      const t = await home.threads.create({ name: channelTitle(p.name, p.machine, p.short).slice(0, 100), type: ChannelType.PublicThread, autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek, reason: why });
      await t.send({ content: `🧵 ${this.#topic(p)}${pinned ? "" : `\nNo own channel yet: ${why}. This thread moves to a channel when Discord allows it.`}`, allowedMentions: { parse: [] } }).catch(() => {});
      this.#skipLogged.delete(p.paneId);
      log(`created thread ${t.id} for ${p.name} (${p.machine}:${p.paneId}): ${why}`);
      return { id: t.id, threadOnly: true, ...(pinned ? { tabThread: true as const } : {}) };
    } catch (err) {
      this.#threadBlockedUntil.set(home.id, Date.now() + (rateLimitWait(err) ?? OVERFLOW_RETRY_MS));
      return skip(`${why}; thread create failed: ${(err as Error).message}`);
    }
  }

  /** Move a thread-only entry to its new channel: link it in the thread, remap, archive the thread. */
  async #promote(guild: Guild, e: MirrorEntry, channelId: string): Promise<void> {
    const oldChannelId = e.channelId;
    const old = (guild.channels.cache.get(oldChannelId) ?? (await this.client?.channels.fetch(oldChannelId).catch(() => null))) as ThreadChannel | null | undefined;
    log(`moved ${e.name} from thread ${oldChannelId} to channel ${channelId}`);
    e.channelId = channelId;
    delete e.threadOnly;
    delete e.tabThread;
    e.progress = undefined; // the status message lives in the thread
    // An open card moves with the pane: tail() posts it again in the channel (msgId unset).
    e.wait = e.wait && !e.wait.sending ? { ...e.wait, msgId: undefined } : undefined;
    const queueSynced = this.#syncChannelId(e.paneId, oldChannelId, channelId, "promote");
    turboLog(
      { file: FILE, line: 1309, fn: "Mirror.#promote", channelId, label: "mirror-promote" },
      "promote",
      { paneId: e.paneId, name: e.name, oldChannelId, newChannelId: channelId, queueSynced },
      `promoted ${e.paneId} ${oldChannelId} -> ${channelId}`,
      this.#hub,
    );
    if (old?.isThread()) {
      await old.send({ content: `➡️ This pane now has its own channel: ${channelMention(channelId, "a new channel")}.`, allowedMentions: { parse: [] } }).catch(() => {});
      await old.setArchived(true).catch(() => {});
    }
  }

  #topic(p: LivePane): string {
    const tab = isChiefName(p.tab) ? CHIEF : p.tab;
    if (p.boat) {
      return `Mirrors Herdr ${p.machine}:${p.paneId} (tab ${tab}, ⛵ Boat sandbox). Worker notices are posted here. Messages here never type into the pane: while the Boat worker runs they wait in the channel queue, otherwise a linked rig side session runs.`;
    }
    return `Mirrors Herdr ${p.machine}:${p.paneId} (tab ${tab}). Terminal replies are posted here. Messages here never type into the pane: they continue its session only when no omp process holds it, otherwise a linked side session runs.`;
  }

  /**
   * Owner decision 2026-10-14: a mirrored channel was deleted in Discord. Close its Herdr tab only
   * when the tab's agent is idle; if it is working or waiting for input (or its state is unknown),
   * leave the tab open (the next sync recreates the channel). Returns what happened.
   */
  async closeDeleted(channelId: string): Promise<{ tab: string; result: "closed" | "busy" | "unknown" | "failed" } | null> {
    const e = this.entries.find((x) => x.channelId === channelId && !x.archived);
    if (!e) return null;
    const host = HOSTS.find((h) => h.machine === e.machine);
    if (!host || !e.tabId) return { tab: e.tab, result: "unknown" };
    const psCmd = host.psCmd ?? DEFAULT_BOAT_PS_CMD;
    const r = await sh(host.ssh, `${host.herdr} pane list; printf '\\n@@\\n'; ${psCmd}`);
    if (r.code !== 0) return { tab: e.tab, result: "unknown" };
    const raw = r.out.toString("utf8");
    const sep = raw.indexOf("\n@@\n");
    if (sep < 0) return { tab: e.tab, result: "unknown" };
    const panesRaw = raw.slice(0, sep);
    const psRaw = raw.slice(sep + 4);
    const boatPanes = boatWorkerPanes(psRaw);
    let panes: { pane_id: string; tab_id: string; agent_status?: string | null }[] = [];
    let status: string | null = null;
    try {
      panes = JSON.parse(panesRaw).result.panes;
      status = panes.find((x) => x.pane_id === e.paneId)?.agent_status ?? null;
    } catch {
      return { tab: e.tab, result: "unknown" };
    }
    // Any agent in the tab working/blocked, or any live Boat worker in the tab, blocks the close.
    if (tabHasBusyPane(panes, e.tabId, boatPanes)) return { tab: e.tab, result: "busy" };
    if (status === null) return { tab: e.tab, result: "unknown" };
    const c = await sh(host.ssh, `${host.herdr} tab close ${JSON.stringify(e.tabId)}`);
    if (c.code !== 0) return { tab: e.tab, result: "failed" };
    this.entries = this.entries.filter((x) => x !== e);
    this.save();
    log(`closed ${e.machine} tab ${e.tabId} (${e.tab}) after its channel was deleted`);
    return { tab: e.tab, result: "closed" };
  }

  /** Keep a Herdr answer for the boards, unless a later question already has its answer. `asked`: number from #herdrAsks. */
  #keepRigHerdr(asked: number, answer: RigHerdr | null): void {
    if (asked < this.#herdrKept) return;
    this.#herdrKept = asked;
    this.rigHerdr = answer;
  }

  /** Only the Herdr answer for the boards (rigHerdr), for a moment when no sync pass runs. */
  async askRigHerdr(): Promise<void> {
    const host = HOSTS.find((h) => h.machine === "rig");
    if (!host || this.#askingHerdr) return;
    this.#askingHerdr = true;
    const asked = ++this.#herdrAsks;
    const r = await sh(host.ssh, `${host.herdr} pane list; printf '\\n@@\\n'; ${host.herdr} tab list; printf '\\n@@\\n'; ${host.psCmd ?? DEFAULT_BOAT_PS_CMD}`);
    this.#askingHerdr = false;
    const [panes = "", tabs = "", ps = ""] = r.out.toString("utf8").split("\n@@\n");
    this.#keepRigHerdr(asked, r.code === 0 ? { at: Date.now(), panes, tabs, ps } : null);
  }

  async sync(): Promise<void> {
    // No pass now: one still waits (a Discord rate limit can hold it for minutes), or no mirror categories are configured.
    if (this.#syncing || !this.client || !CATEGORY_IDS.rig) return this.askRigHerdr();
    this.#syncing = true;
    try {
      const guild = await this.client.guilds.fetch(GUILD_ID);
      await guild.channels.fetch();
      for (const host of HOSTS) {
        const psCmd = host.psCmd ?? DEFAULT_BOAT_PS_CMD;
        const asked = ++this.#herdrAsks;
        const r = await sh(host.ssh, `${host.herdr} agent list; printf '\\n@@\\n'; ${host.herdr} tab list; printf '\\n@@\\n'; ${host.herdr} workspace list; printf '\\n@@\\n'; ${host.herdr} pane list; printf '\\n@@\\n'; ${psCmd}`);
        const [agentsRaw = "", tabsRaw = "", wsRaw = "", panesRaw = "", psRaw = ""] = r.out.toString("utf8").split("\n@@\n");
        const live = r.code === 0 ? parseHerdr(host.machine, agentsRaw, tabsRaw, wsRaw, panesRaw, psRaw) : null;
        this.hostOk.set(host.machine, live !== null);
        if (host.machine === "rig") this.#keepRigHerdr(asked, live ? { at: Date.now(), panes: panesRaw, tabs: tabsRaw, ps: psRaw } : null);
        if (!live) {
          turboWarn(
            { file: FILE, line: 1359, fn: "Mirror.sync", label: "mirror-host-offline" },
            "hostOffline",
            { machine: host.machine, exitCode: r.code },
            undefined,
            this.#hub,
          );
          continue; // host offline: leave its channels alone
        }
        turboLog(
          { file: FILE, line: 1368, fn: "Mirror.sync", label: "mirror-discover" },
          "discover",
          { machine: host.machine, paneCount: live.length },
          undefined,
          this.#hub,
        );
        await this.apply(guild, host.machine, live);
      }
      // Card agents-json-prune (owner 2026-11-09): once a day drop archived entries whose channel is gone.
      if (Date.now() - this.#prunedAt >= PRUNE_EVERY_MS && guild.channels.cache.size > 0) {
        this.#prunedAt = Date.now();
        const n = this.pruneArchived((id) => guild.channels.cache.has(id));
        if (n) log(`pruned ${n} archived agents.json entries whose channel was deleted`);
      }
      this.save();
    } catch (e) {
      turboError({ file: FILE, line: 1383, fn: "Mirror.sync", label: "mirror-sync-error" }, "error", e, undefined, this.#hub);
      log(`sync failed: ${(e as Error).message}`);
    } finally {
      this.#syncing = false;
    }
  }

  /**
   * Send a channel edit that must not stop the sync pass (card mirror-topic-edit-stall). Discord allows 2 name or topic edits
   * per channel in 10 min; discord.js waits that out, and queues a later move of the same channel behind it. While an edit is
   * open no second one of its kind is sent for the channel: the first pass after the answer sends the value wanted then.
   * True: Discord did it. False: refused, or no answer within editWaitMs (the edit stays open).
   */
  async #edit(kind: "topic" | "move", ch: TextChannel, send: () => Promise<boolean>): Promise<boolean> {
    const key = `${kind}:${ch.id}`;
    if (this.#openEdits.has(key)) return false;
    this.#openEdits.add(key);
    const t0 = Date.now();
    const done = (async () => {
      let result = "refused";
      try {
        const ok = await send();
        if (ok) result = "accepted";
        return ok;
      } catch (err) {
        result = `refused (${(err as Error).message})`;
        return false;
      } finally {
        this.#openEdits.delete(key);
        const ms = Date.now() - t0;
        if (ms > this.editWaitMs) log(`${kind} edit of ${ch.name}: Discord answered after ${Math.round(ms / 1000)} s: ${result}`);
      }
    })();
    const ok = await Promise.race([done, Bun.sleep(this.editWaitMs).then(() => false)]);
    if (this.#openEdits.has(key)) log(`${kind} edit of ${ch.name}: no answer from Discord after ${this.editWaitMs / 1000} s; it stays open and the sync goes on`);
    return ok;
  }

  /** Public for tests. */
  async apply(guild: Guild, machine: Machine, live: LivePane[]): Promise<void> {
    const { create, update, archive } = this.plan(machine, live);
    // Review 2026-11-07: a server-full sweep in this pass must not delete a channel this pass hands back to its pane.
    this.#passHold = new Set(update.map(({ e }) => e.channelId));
    const parentId = CATEGORY_IDS[machine];
    // A full category (50 channels) must not stop the whole sync pass: catch per pane, alert once.
    // Owner 2026-10-24: never call Discord when every pane category is full or Discord paused channel creates.
    // Retrying every 15 s (4,062 creates in 36 h) made Discord block all channel creates for about 17 h.
    // Owner 2026-10-30: a deleted overflow category (CHANNEL_PARENT_INVALID, "0 channels") must never block new
    // channels: drop ids Discord no longer has, save the list, and let addOverflow make the next one.
    const ovf = overflowList(machine);
    if (guild.channels.cache.size > 0) {
      const gone = ovf.filter((id) => !guild.channels.cache.has(id));
      if (gone.length) {
        for (const id of gone) ovf.splice(ovf.indexOf(id), 1);
        log(`dropped deleted overflow categories: ${gone.join(", ")}`);
        try {
          saveOverflowIds(ovf, this.configFile, overflowKey(machine));
        } catch (e) {
          log(`saving config.json after dropping overflow categories failed: ${(e as Error).message}`);
        }
      }
    }
    // Owner 2026-10-30 (card mirror-create-loop): a deleted pane category is never a create target. A category
    // exists when the cache has it or a cached channel names it as parent (an empty cache: assume it exists).
    const exists = (id: string) => guild.channels.cache.size === 0 || guild.channels.cache.has(id) || [...guild.channels.cache.values()].some((c) => c.parentId === id);
    const baseGone = !!parentId && !exists(parentId);
    if (baseGone && !this.#fullAlerted.has(`missing:${parentId}`)) {
      this.#fullAlerted.add(`missing:${parentId}`);
      log(`${machine} pane category ${parentId} no longer exists; new channels use the overflow or stack categories`);
    }
    const cats = [...(baseGone ? [] : [parentId ?? ""]), ...ovf];
    // Owner 2026-10-30: Discord says "maximum number of channels" while the cache count is lower -> treat the
    // category as full for an hour, so the next or a new overflow category gets the channel.
    const count = (id: string) => ((this.#fullUntil.get(id) ?? 0) > Date.now() ? CATEGORY_LIMIT : [...guild.channels.cache.values()].filter((c) => c.parentId === id).length);
    // Owner 2026-10-30 (card bot-upgrades-1030): rig pane channels go to the category of their stack. A deleted
    // stack category id is dropped (and saved). Without a stack category (not made yet, or full and its next one
    // cannot be made yet) the channel uses 🖥️ Rig + overflow as before.
    const split = machine === "rig" && this.stackCats !== null;
    const stackCats = this.stackCats ?? {};
    const stacks = split ? this.stacks() : [];
    const cards = split ? this.cards() : [];
    if (split && guild.channels.cache.size > 0) {
      let dropped = false;
      for (const [s, ids] of Object.entries(stackCats)) {
        const keep = ids.filter(exists);
        if (keep.length === ids.length) continue;
        dropped = true;
        log(`dropped deleted ${s} stack categories: ${ids.filter((id) => !keep.includes(id)).join(", ")}`);
        if (keep.length) stackCats[s] = keep;
        else delete stackCats[s];
      }
      if (dropped) {
        try {
          saveMirrorValue("stackCategories", stackCats, this.configFile);
        } catch (e) {
          log(`saving config.json after dropping stack categories failed: ${(e as Error).message}`);
        }
      }
    }
    if (split && !this.#catsOrdered && !baseGone && parentId && guild.channels.cache.size > 0) await this.orderCategories(guild, parentId);
    const stackOf = (p: LivePane | MirrorEntry) => paneStack(p, cards, stacks);
    /** A category of stack `s` with room; with `create`, makes the stack's next category (one at a time, gated). */
    const stackParent = async (s: string, create: boolean): Promise<string | undefined> => {
      if (!split) return undefined;
      const ids = stackCats[s] ?? [];
      const room = pickPaneCategory(ids, count);
      if (room !== undefined || !create) return room;
      const def = stacks.find((x) => x.name === s);
      return def ? this.addStackCategory(guild, def, ids, parentId ?? "") : undefined;
    };
    let moves = 0;
    /** True once make() sent a channel create to Discord (a promote that only hit a local gate is not a failure). */
    let attempted = false;
    /** True when make() fell back because the server is full: the sweep window gates it, not the hour-long promote gate. */
    let fullFail = false;
    /** Move a channel into a stack category (counts toward MOVES_PER_PASS). A failed move waits OVERFLOW_RETRY_MS. */
    const move = async (ch: TextChannel, target: string, s: string): Promise<boolean> => {
      if (this.#openEdits.has(`move:${ch.id}`) || Date.now() - (this.#moveFailedAt.get(ch.id) ?? 0) < OVERFLOW_RETRY_MS) return false;
      moves++;
      return this.#edit("move", ch, async () => {
        try {
          await ch.setParent(target, { lockPermissions: false });
          this.#moveFailedAt.delete(ch.id);
          log(`moved ${ch.name} to the ${s} stack category ${target}`);
          return true;
        } catch (err) {
          this.#moveFailedAt.set(ch.id, Date.now());
          log(`move ${ch.name} to ${target} failed: ${(err as Error).message}`);
          if (/maximum number of channels/i.test((err as Error).message)) this.#fullUntil.set(target, Date.now() + OVERFLOW_RETRY_MS);
          return false;
        }
      });
    };
    // Owner 2026-10-30 (card discord-thread-fallback): when no channel can be made, the pane gets a public thread
    // in the 🧵 jobs channel, so the owner can still read replies, answer menus and type. allowThread=false: real channel only.
    const make = async (p: LivePane, allowThread = true): Promise<{ id: string; threadOnly?: true; tabThread?: true } | null> => {
      const now = Date.now();
      const fallback = (why: string) => (allowThread ? this.#thread(guild, p, why) : this.#skip(p, why));
      const tabChannel = allowThread ? this.#tabChannel(guild, p) : undefined;
      const tabThread = tabChannel && (await this.#thread(guild, p, "this tab's jobs share one channel", tabChannel));
      if (tabThread) return tabThread; // refused: the pane gets a normal channel
      if (now < this.createPausedUntil) return fallback(`Discord blocks channel creates until ${new Date(this.createPausedUntil).toISOString()}`);
      // Owner 2026-10-30 (card mirror-create-loop): after a refused create, one try per pane per hour.
      const failKey = p.tabId ? `${p.tabId}:${p.name}` : p.paneId;
      const failedAt = this.#paneCreateFailedAt.get(failKey) ?? 0;
      if (now - failedAt < OVERFLOW_RETRY_MS) return fallback(`the last channel create failed at ${new Date(failedAt).toISOString()}; next try after ${new Date(failedAt + OVERFLOW_RETRY_MS).toISOString()}`);
      // Owner 2026-11-07 (card server-full-auto-drop): a (nearly) full server first sweeps the oldest idle closed-job
      // channels; the create follows at once (no hour wait). Nothing deletable at 495-499: the create still goes out.
      const serverFull = () => serverChannelCount(guild) >= SERVER_SWEEP_AT || Date.now() < this.#serverFullUntil;
      if (serverFull()) {
        await this.sweepServer(guild, `${serverChannelCount(guild)}/${GUILD_CHANNEL_LIMIT} channels before the create for ${p.name}`);
        if (serverChannelCount(guild) >= GUILD_CHANNEL_LIMIT || Date.now() < this.#serverFullUntil) {
          fullFail = true;
          return fallback(`the server is full (${serverChannelCount(guild)}/${GUILD_CHANNEL_LIMIT}) and no channel could be dropped yet`);
        }
      }
      const pickParent = async (): Promise<string | undefined> => {
        const own = await stackParent(stackOf(p), true);
        if (Date.now() < this.createPausedUntil) return undefined; // the caller falls back for the pause
        const got = own ?? pickPaneCategory(cats, count);
        // Owner 2026-10-28: every rig pane category full -> create the next "🖥️ Rig N" overflow category.
        // With the stack split, stack categories replace that: the pane waits in a 🧵 thread for its stack category.
        return got === undefined && parentId && !split ? this.addOverflow(guild, parentId, cats, machine) : got;
      };
      let parent = await pickParent();
      // A new category refused for the server limit (cache count, or Discord's 30013 on the category): sweep, then
      // try once more in this pass.
      if (parent === undefined && Date.now() >= this.createPausedUntil && serverFull() && (await this.sweepServer(guild, `no room for a new pane category (${serverChannelCount(guild)}/${GUILD_CHANNEL_LIMIT})`)) > 0)
        parent = await pickParent();
      if (Date.now() < this.createPausedUntil) return fallback(`Discord blocks channel creates until ${new Date(this.createPausedUntil).toISOString()}`);
      if (parent === undefined) {
        if (split) this.#categoryFull(`stackwait:${parentId}`, `${machine} pane categories are full and the stack category cannot be made yet (one category create per minute, one try per hour after a failure); new panes use a 🧵 thread meanwhile`);
        else this.#categoryFull(parentId ?? "", `${machine} pane category is full (${count(parentId ?? "")}/${CATEGORY_LIMIT}); new panes get no channel`);
        return fallback(`pane categories full (${cats.length} × ${CATEGORY_LIMIT})`);
      }
      log(`create channel ${p.name} for ${machine}:${p.paneId}`);
      attempted = true;
      const baseCreate = channelTitle(p.name, machine, p.short);
      // Card mq-emoji-cleanup (owner 2026-11-26): no provider mark in channel names; the board row shows the logo.
      const createName = baseCreate;
      const create = () => guild.channels.create({ name: createName, type: ChannelType.GuildText, parent: parent || undefined, topic: this.#topic(p) });
      try {
        const ch = await create().catch(async (err: Error) => {
          // Discord 30013 (server at 500): sweep, then the create again right away.
          if (!SERVER_FULL_RE.test(err.message) || !(await this.sweepServer(guild, `Discord refused the channel for ${p.name}: ${err.message}`))) throw err;
          log(`create channel ${p.name} again after the server sweep`);
          return create();
        });
        this.#skipLogged.delete(p.paneId);
        this.#paneCreateFailedAt.delete(failKey);
        return ch;
      } catch (err) {
        const wait = rateLimitWait(err);
        if (wait !== null) {
          this.createPausedUntil = now + wait;
          const until = new Date(this.createPausedUntil);
          log(`channel creates rate-limited by Discord for ${Math.round(wait / 60_000)} min (until ${until.toISOString()})`);
          this.#categoryFull(`ratelimit:${Math.floor(this.createPausedUntil / 3_600_000)}`, `Discord blocks new channels until ${until.toTimeString().slice(0, 5)} (rate limit); new panes get their channel after that`);
          return fallback(`Discord blocks channel creates until ${until.toISOString()}`);
        }
        const n = count(parent);
        const msg = (err as Error).message;
        log(`create channel ${p.name} failed (${n} channels in category): ${msg}`);
        if (SERVER_FULL_RE.test(msg)) {
          // The sweep freed nothing (or is waiting for its window): the next create tries a sweep first, no hour wait.
          this.#serverFullUntil = Date.now() + SERVER_SWEEP_GAP_MS;
          fullFail = true;
          return fallback(`the server is full (${msg}); no channel could be dropped yet`);
        }
        // Category vanished between cache and create: forget it so the next pass picks or makes another one.
        if (/CHANNEL_PARENT_INVALID|Category does not exist/i.test(msg)) {
          if (ovf.includes(parent)) {
            ovf.splice(ovf.indexOf(parent), 1);
            try { saveOverflowIds(ovf, this.configFile, overflowKey(machine)); } catch { /* logged on next prune */ }
          }
          for (const [s, ids] of Object.entries(stackCats)) {
            if (!ids.includes(parent)) continue;
            if (ids.length > 1) stackCats[s] = ids.filter((id) => id !== parent);
            else delete stackCats[s];
            try { saveMirrorValue("stackCategories", stackCats, this.configFile); } catch { /* logged on next prune */ }
          }
        }
        if (/maximum number of channels in category/i.test(msg)) this.#fullUntil.set(parent, Date.now() + OVERFLOW_RETRY_MS);
        if (n >= CATEGORY_LIMIT || /maximum number of channels/i.test(msg)) this.#categoryFull(parent, `${machine} pane category is full (${n}/${CATEGORY_LIMIT}); no channel for ${p.name}`);
        else {
          // Not a full category (that one has its own gate): this pane waits an hour; Chief hears once per error.
          this.#paneCreateFailedAt.set(failKey, Date.now());
          this.#alertOnce(`createfail:${msg.slice(0, 80)}`, `⚠️ Channel create for ${p.name} failed: ${msg}. Each pane tries again at most once per hour; it uses a 🧵 thread meanwhile.`);
        }
        return fallback(`channel create failed: ${msg}`);
      }
    };
    for (const p of create) {
      const ch = await make(p);
      if (ch) {
        const created: MirrorEntry = { ...p, channelId: ch.id, archived: false, offset: undefined, ...(ch.threadOnly ? { threadOnly: true } : {}), ...(ch.tabThread ? { tabThread: true } : {}) };
        this.entries.push(created);
        this.replayBufferedHooks(created);
        turboLog(
          { file: FILE, line: 1564, fn: "Mirror.apply", channelId: ch.id, label: "mirror-pane-created" },
          "paneCreated",
          { machine: p.machine, paneId: p.paneId, tab: p.tab, channelId: ch.id, threadOnly: Boolean(ch.threadOnly) },
          undefined,
          this.#hub,
        );
      }
    }
    // One refused move blocks all moves of this host for OVERFLOW_RETRY_MS (repeated refused creates made Discord block creates for
    // 17 h). Oldest refusal first: else a pane that Discord always refuses takes every try, and the thread-only panes
    // after it never get a channel.
    const refusedAt = (e: MirrorEntry) => (e.threadOnly ? (this.#promoteRefusedAt.get(e.channelId) ?? 0) : 0);
    update.sort((a, b) => refusedAt(a.e) - refusedAt(b.e));
    for (const { e, p } of update) {
      if (e.threadOnly) {
        // Creates allowed again: make the real channel, link it in the thread, remap, archive the thread.
        // At most one try per OVERFLOW_RETRY_MS: a refused create must not repeat every 15 s.
        // Card desktop-medic: a tab with a permanent thread channel is never moved to a channel of its own.
        if (!e.tabThread && Date.now() >= this.createPausedUntil && Date.now() - (this.#promoteFailedAt.get(machine) ?? 0) >= OVERFLOW_RETRY_MS) {
          attempted = false;
          fullFail = false;
          const fresh = await make(p, false);
          if (fresh) {
            this.#promoteFailedAt.delete(machine);
            this.#promoteRefusedAt.delete(e.channelId);
            await this.#promote(guild, e, fresh.id);
          } else if (attempted && !fullFail) {
            this.#promoteFailedAt.set(machine, Date.now());
            this.#promoteRefusedAt.set(e.channelId, Date.now());
          }
        } else if (!guild.channels.cache.has(e.channelId) && this.client) {
          // Only Discord's "Unknown Channel" (10003) means the thread was deleted; other fetch errors keep it.
          const gone = await this.client.channels.fetch(e.channelId).then(
            () => false,
            (err: unknown) => err !== null && typeof err === "object" && "code" in err && err.code === 10003,
          );
          // A tab thread that cannot be made again gives a normal channel, as for a new pane.
          const again = !gone ? null : e.tabThread ? await make(p) : await this.#thread(guild, p, "the pane thread was deleted");
          if (again) {
            const oldChannelId = e.channelId;
            e.channelId = again.id;
            e.threadOnly = again.threadOnly;
            e.tabThread = "tabThread" in again ? again.tabThread : undefined;
            this.#syncChannelId(e.paneId, oldChannelId, again.id, "recreate");
          }
        }
      } else if (!guild.channels.cache.get(e.channelId)) {
        // make() logs the create (or the skip reason once); no line every 15 s while creates are blocked.
        const fresh = await make(p);
        if (!fresh) continue;
        const oldChannelId = e.channelId;
        e.channelId = fresh.id;
        if (fresh.threadOnly) e.threadOnly = true;
        if (fresh.tabThread) e.tabThread = true;
        this.#syncChannelId(e.paneId, oldChannelId, fresh.id, "recreate");
      } else {
        const ch = guild.channels.cache.get(e.channelId) as TextChannel;
        // A rename blocked by Discord's limit (2 per 10 min) must not stall every later sync.
        // Card mq-emoji-cleanup (owner 2026-11-26): no provider mark in channel names (the board row shows the
        // logo); a channel that still has one loses it on this rename pass.
        // Card chief-rename-phases-1-2: the main channel keeps "chief" or "chief"; it does not follow the tab name.
        const title = ch.id === this.chiefId && isMainChannelName(ch.name) ? ch.name : channelTitle(p.name, machine, p.short);
        const same = ch.name.replace(/\uFE0F/g, "") === title.replace(/\uFE0F/g, "");
        if (same) this.#renames.delete(ch.id); // a later want starts its settle time fresh
        else if (renameDue(this.#renames, ch.id, title, Date.now())) {
          log(`rename ${ch.name} -> ${title}`);
          turboLog(
            { file: FILE, line: 1606, fn: "Mirror.apply", channelId: ch.id, label: "mirror-rename" },
            "rename",
            { paneId: e.paneId, channelId: ch.id, from: ch.name, to: title },
            undefined,
            this.#hub,
          );
          void ch.setName(title).catch((err: Error) => {
            turboWarn(
              { file: FILE, line: 1614, fn: "Mirror.apply", channelId: ch.id, label: "mirror-rename-failed" },
              "renameError",
              { paneId: e.paneId, channelId: ch.id, to: title, error: err.message },
              undefined,
              this.#hub,
            );
            log(`rename failed: ${err.message}`);
          });
        }
        // Owner 2026-10-18: channels the owner put in the 📌 Pinned category stay there.
        const pinned = /pinned/i.test(ch.parent?.name ?? "");
        // Owner 2026-10-30: a pane channel moves to its stack category (made here when missing, one at a time).
        let moved = false;
        if (split && !pinned && moves < MOVES_PER_PASS) {
          // Already in a stack category: move only when a card (or a fixed rule) names the stack, never on a guess.
          const placed = Object.values(stackCats).some((ids) => ids.includes(ch.parentId ?? ""));
          const s = placed ? surePaneStack(p, cards, stacks) : stackOf(p);
          if (s !== undefined && !(stackCats[s] ?? []).includes(ch.parentId ?? "")) {
            const target = await stackParent(s, true);
            if (target !== undefined && target !== ch.parentId) moved = await move(ch, target, s);
          }
        }
        // Owner 2026-10-24: a channel in an overflow or stack category stays there (moving it back fails while 🖥️ Rig is full).
        const paneCats = new Set([...cats, ...Object.values(stackCats).flat()]);
        // A full 🖥️ Rig would refuse the move: no PATCH every pass.
        if (!moved && !pinned && !baseGone && !paneCats.has(ch.parentId ?? "") && count(parentId ?? "") < CATEGORY_LIMIT) await this.#edit("move", ch, () => ch.setParent(parentId, { lockPermissions: false }).then(() => true));
        // Not awaited: no step of the pass needs the answer.
        const topic = this.#topic(p);
        if (ch.topic !== topic) void this.#edit("topic", ch, () => ch.setTopic(topic).then(() => true));
      }
      if (e.sessionFile !== p.sessionFile) {
        e.offset = undefined; // new session: mirror from now on
        e.lastErrorKey = undefined;
        this.#halt(e, "new session");
      }
      Object.assign(e, { paneId: p.paneId, tabId: p.tabId, workspace: p.workspace, tab: p.tab, name: p.name, cwd: p.cwd, sessionFile: p.sessionFile, archived: false, boat: p.boat, boatModel: p.boat ? (p.boatModel ?? e.boatModel) : undefined, ...(p.boat ? {} : { sandboxId: undefined }) });
      this.replayBufferedHooks(e);
    }
    for (const e of archive) {
      const ch = guild.channels.cache.get(e.channelId) as TextChannel | undefined;
      log(`archive ${e.name}`);
      if (e.threadOnly) {
        const t = guild.channels.cache.get(e.channelId);
        if (t?.isThread()) void t.setArchived(true).catch(() => {});
      }
      // Owner 2026-10-23: "archive" = delete. The channel stays where it is; scripts/purge-archive.py deletes it
      // after the learners (daily-skill-bot) processed its OMP logs. No archive category, no move, no categoryFull.
      void ch;
      e.archived = true;
      this.#halt(e, "pane closed");
    }
    // Owner 2026-10-30: channels of closed panes (not purged yet) leave 🖥️ Rig and overflow too, when their stack
    // category exists and has room (no category is made for them).
    if (split) {
      for (const e of this.entries) {
        if (moves >= MOVES_PER_PASS) break;
        if (e.machine !== machine || !e.archived || e.threadOnly || this.detached.has(e.channelId)) continue;
        const ch = guild.channels.cache.get(e.channelId) as TextChannel | undefined;
        if (!ch || ch.type !== ChannelType.GuildText || !cats.includes(ch.parentId ?? "")) continue;
        const s = stackOf(e);
        const target = await stackParent(s, false);
        if (target !== undefined) await move(ch, target, s);
      }
    }
    for (const id of new Set([...cats, ...(split ? Object.values(stackCats).flat() : [])])) await this.#sort(guild, id);
  }

  /** Keep the category's text channels sorted by emoji group; one bulk PATCH only when the order is off. */
  async #sort(guild: Guild, parentId: string | undefined): Promise<void> {
    if (!parentId) return;
    const chans = [...guild.channels.cache.values()].filter((c) => c.parentId === parentId && c.type === ChannelType.GuildText) as TextChannel[];
    const now = [...chans].sort((a, b) => a.rawPosition - b.rawPosition).map((c) => c.id);
    const want = sortedChannelIds(chans, this.chiefId, CONFIG.usageChannelId, CONFIG.masterQueueChannelId, CONFIG.finishedJobsChannelId, CONFIG.authDropsChannelId);
    if (now.join() === want.join()) return;
    const base = Math.min(...chans.map((c) => c.rawPosition));
    log(`sort ${chans.length} channels in ${parentId}`);
    await guild.channels.setPositions(want.map((id, i) => ({ channel: id, position: base + i }))).catch((err: Error) => log(`sort failed: ${err.message}`));
  }

  /** Read [offset, offset+MAX) of a session file on its host; size is the current file size. */
  async #read(e: MirrorEntry, offset: number): Promise<{ size: number; chunk: Buffer } | null> {
    if (!e.sessionFile) return null;
    if (e.machine === "rig") {
      // OMP creates the file lazily: a missing file reads as empty, so mirroring starts at byte 0.
      if (!existsSync(e.sessionFile)) return { size: 0, chunk: Buffer.alloc(0) };
      try {
        const size = statSync(e.sessionFile).size;
        if (size <= offset) return { size, chunk: Buffer.alloc(0) };
        const len = Math.min(size - offset, MAX_TAIL_BYTES);
        const buf = Buffer.alloc(len);
        const fd = openSync(e.sessionFile, "r");
        try {
          readSync(fd, buf, 0, len, offset);
        } finally {
          closeSync(fd);
        }
        return { size, chunk: buf };
      } catch {
        return null;
      }
    }
    const q = `'${e.sessionFile.replace(/'/g, "'\\''")}'`;
    const r = await sh(
      HOSTS.find((h) => h.machine === e.machine)!.ssh,
      `if [ -e ${q} ]; then stat -c %s ${q} && tail -c +${offset + 1} ${q} | head -c ${MAX_TAIL_BYTES}; else echo 0; fi`,
    );
    if (r.code !== 0) return null;
    const nl = r.out.indexOf(0x0a);
    if (nl === -1) return null;
    return { size: Number(r.out.subarray(0, nl).toString()), chunk: r.out.subarray(nl + 1) };
  }

  /** A working status whose session ended without a final entry: mark it stopped. */
  #halt(e: MirrorEntry, reason: string): void {
    if (e.watch?.error) e.watch.error = undefined;
    if (e.wait) {
      this.#staleWaits.push({ e, w: e.wait, why: reason });
      e.wait = undefined;
    }
    if (e.progress?.state !== "working") return;
    if (!e.progress.msgId) {
      e.progress = undefined; // nothing was posted yet: nothing to mark
      return;
    }
    e.progress = { ...e.progress, state: "stopped", reason, lastTs: Date.now() };
    this.#pending.add(e.channelId);
  }

  /** Card job-status-last: the channel's status card id (undefined = none). */
  statusMsg(channelId: string): string | undefined {
    return this.entries.find((x) => x.channelId === channelId)?.progress?.msgId;
  }
  /** The status card was moved (reposted) as `msgId`. */
  setStatusMsg(channelId: string, msgId: string): void {
    const e = this.entries.find((x) => x.channelId === channelId);
    if (!e?.progress) return;
    e.progress.msgId = msgId;
    this.#lastRendered.delete(channelId);
    this.#pending.add(channelId); // redraw from progress: an edit may have raced the copy
    this.save();
  }

  /** Threads that are a live pane's own channel (thread fallback): the idle alert-thread sweep must not archive them. */
  paneThreadIds(): Set<string> {
    return new Set(this.entries.filter((x) => x.threadOnly && !x.archived).map((x) => x.channelId));
  }

  /** Pane threads whose 1-week auto-archive change Discord refused (not retried in this bot run). */
  #autoArchiveFailed = new Set<string>();
  /**
   * Owner 2026-11-07 (card server-full-auto-drop): a pane thread in use never stays archived. Unarchive it (and keep
   * the 1-week auto-archive) before a post. `force`: Discord said "Thread is archived" while the cache did not know.
   * Returns true when the thread is open (or the channel is no thread). Public for tests.
   */
  async openThread(id: string, force = false): Promise<boolean> {
    const cached = this.client?.channels.cache.get(id);
    const t = (force || !cached ? await this.client?.channels.fetch(id, { force: true }).catch(() => null) : cached) as ThreadChannel | null | undefined;
    if (!t?.isThread?.()) return true;
    if (t.archived || force) {
      try {
        await t.setArchived(false, "pane thread in use");
        log(`unarchived pane thread ${id}`);
      } catch (err) {
        log(`unarchive pane thread ${id} failed: ${(err as Error).message}`);
        return false;
      }
    }
    // A refused change is not retried on every post (one try per thread per bot run).
    if (t.autoArchiveDuration !== ThreadAutoArchiveDuration.OneWeek && !this.#autoArchiveFailed.has(id))
      await t.setAutoArchiveDuration(ThreadAutoArchiveDuration.OneWeek).catch((err: Error) => {
        this.#autoArchiveFailed.add(id);
        log(`set 1-week auto-archive on pane thread ${id} failed: ${err.message}`);
      });
    return true;
  }

  /** One post into the pane's channel; a pane thread is unarchived first, and once more if Discord still says archived. */
  async #toPane<T>(e: MirrorEntry, send: () => Promise<T>): Promise<T> {
    if (e.threadOnly) await this.openThread(e.channelId);
    return send().catch(async (err: Error) => {
      // The cache missed the archive: unarchive for real, then post once more.
      if (!/thread is archived/i.test(err.message) || !(await this.openThread(e.channelId, true))) throw err;
      return send();
    });
  }

  /** Record a stopped sandbox id (bounded) so late out-of-order telemetry is ignored. */
  #markSandboxStopped(sandboxId: string | undefined): void {
    if (!sandboxId) return;
    this.#stoppedSandboxes.add(sandboxId);
    if (this.#stoppedSandboxes.size > 500) {
      const oldest = this.#stoppedSandboxes.values().next().value;
      if (oldest) this.#stoppedSandboxes.delete(oldest);
    }
  }

  /** Match a live rig entry for a /hook event by pane id or card id. */
  #entryForHook(ev: HookEvent): MirrorEntry | undefined {
    if (ev.pane) {
      const byPane = this.entries.find((x) => !x.archived && x.machine === "rig" && x.paneId === ev.pane);
      if (byPane) return byPane;
    }
    if (ev.card) {
      const cardLow = ev.card.toLowerCase();
      return this.entries.find(
        (x) =>
          !x.archived &&
          x.machine === "rig" &&
          (x.tab.toLowerCase() === cardLow || x.name.toLowerCase() === cardLow || x.name.toLowerCase().endsWith(`-${cardLow}`)),
      );
    }
    return undefined;
  }

  /** Apply one /hook telemetry event directly onto a MirrorEntry's live Progress state. */
  #applyHookToEntry(e: MirrorEntry, ev: HookEvent, now: number): void {
    // Restrict /hook progress ingestion strictly to Boat entries with no local JSONL session file.
    // Regular rig OMP panes already tail e.sessionFile via mirror.tail() and also post rig /hook events
    // via mc-runfeed.ts; mixing both double-counts tools and turns finished rig turns into "stopped".
    if (!e.boat || e.sessionFile) return;
    const ts = ev.ts ?? now;
    if (ev.sandbox) e.sandboxId = ev.sandbox;
    if (ev.model) e.boatModel = ev.model;
    if (ev.thinking) e.thinking = ev.thinking;
    const ensureWorking = (): Progress => {
      if (e.progress?.state === "working") return e.progress;
      return {
        startTs: ts,
        lastTs: ts,
        count: 0,
        steps: [],
        state: "working",
        ...(e.progress?.msgId ? { msgId: e.progress.msgId } : {}),
        ...(ev.model ?? e.progress?.model ?? e.boatModel ? { model: ev.model ?? e.progress?.model ?? e.boatModel } : {}),
        ...(ev.thinking ?? e.progress?.thinking ?? e.thinking ? { thinking: ev.thinking ?? e.progress?.thinking ?? e.thinking } : {}),
      };
    };

    const before = e.progress;
    let p = e.progress;
    let urgent = false;

    switch (ev.event) {
      case "SessionStart": {
        if (ev.sandbox) this.#stoppedSandboxes.delete(ev.sandbox);
        p = applyEvent(p, { kind: "turn", ts, text: ev.task }).p ?? ensureWorking();
        const model = ev.model ?? p.model ?? e.boatModel;
        const thinking = ev.thinking ?? p.thinking ?? e.thinking;
        p = { ...p, ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) };
        if (!p.msgId) urgent = true;
        break;
      }
      case "ModelChange": {
        if (!ev.model) break;
        const cur = p?.state === "working" ? p : ensureWorking();
        p = applyEvent(cur, { kind: "model", ts, model: ev.model }).p;
        break;
      }
      case "ThinkingChange": {
        if (!ev.thinking) break;
        const cur = p?.state === "working" ? p : ensureWorking();
        p = applyEvent(cur, { kind: "thinking", ts, level: ev.thinking }).p;
        break;
      }
      case "PreToolUse": {
        if (!ev.tool) break;
        const cur = p?.state === "working" ? p : ensureWorking();
        const label = ev.intent ? `${ev.tool} · ${ev.intent}` : ev.tool;
        const r = applyEvent(cur, { kind: "step", ts, label, tool: ev.tool, intent: ev.intent ?? "", callId: ev.call_id });
        p = r.p;
        if (p) {
          if (!p.model && e.boatModel) p = { ...p, model: e.boatModel };
          if (!p.thinking && e.thinking) p = { ...p, thinking: e.thinking };
          if (!p.msgId) urgent = true;
        }
        break;
      }
      case "PostToolUse": {
        if (!p) break;
        if (ev.call_id) {
          p = applyEvent(p, { kind: "result", ts, callId: ev.call_id }).p;
        } else if (p.lastTool && !p.lastTool.done) {
          p = { ...p, lastTool: { ...p.lastTool, done: true }, lastTs: ts };
        }
        break;
      }
      case "Note": {
        if (!ev.text) break;
        const cur = p?.state === "working" ? p : ensureWorking();
        p = applyEvent(cur, { kind: "note", ts, text: ev.text }).p;
        break;
      }
      case "Git": {
        if (!ev.label) break;
        const cur = p?.state === "working" ? p : ensureWorking();
        p = applyEvent(cur, { kind: "git", ts, label: ev.label }).p;
        break;
      }
      case "SubagentUpdate": {
        if (!ev.subagents) break;
        const cur = p?.state === "working" ? p : ensureWorking();
        const key = (x?: ProgressSub[]) => JSON.stringify((x ?? []).map((y) => [y.name, y.model, y.done, y.lastTool, y.running, y.calls]));
        if (key(ev.subagents) !== key(cur.subagents)) {
          p = { ...cur, subagents: ev.subagents.length ? ev.subagents : undefined, lastTs: ts };
        }
        break;
      }
      case "Stop": {
        this.#markSandboxStopped(ev.sandbox ?? e.sandboxId);
        if (!p || p.state !== "working") break;
        const done = ev.reason === "done";
        p = {
          ...p,
          state: done ? "done" : "stopped",
          reason: done ? undefined : (ev.reason ?? "stopped"),
          lastTs: ts,
          ...(p.lastTool && !p.lastTool.done ? { lastTool: { ...p.lastTool, done: true } } : {}),
        };
        urgent = true;
        break;
      }
    }

    e.progress = p;
    if (p && (p !== before || urgent)) {
      this.#pending.add(e.channelId);
      if (urgent) this.#urgent.add(e.channelId);
    }
  }

  /**
   * Ingest one POST /hook telemetry event (e.g. from mc-boat-worker / McBridgeServer) into live channel progress.
   * Buffers early hooks briefly if mirror.sync() has not yet created the MirrorEntry.
   */
  ingestHook(ev: HookEvent, now = Date.now()): boolean {
    if (ev.sandbox && ev.event !== "SessionStart" && this.#stoppedSandboxes.has(ev.sandbox)) return false;
    if (ev.event === "SessionStart" && ev.sandbox) this.#stoppedSandboxes.delete(ev.sandbox);
    if (ev.event === "Stop" && ev.sandbox) this.#markSandboxStopped(ev.sandbox);

    const e = this.#entryForHook(ev);
    if (e) {
      if (!e.boat || e.sessionFile) return false;
      this.#applyHookToEntry(e, ev, now);
      this.save();
      return true;
    }

    const key = ev.pane ?? ev.card;
    if (!key) return false;
    // Only buffer early hooks that belong to a Boat job (or continue an already-buffered Boat stream).
    // Regular rig workers post /hook without host/sandbox via mc-runfeed.ts and must never fill the buffer.
    if (ev.host !== "boat" && !ev.sandbox && !this.#hookBuffer.has(key)) return false;
    const cutoff = now - 5 * 60_000;
    for (const [k, list] of this.#hookBuffer) {
      const fresh = list.filter((x) => x.ts >= cutoff);
      if (fresh.length) this.#hookBuffer.set(k, fresh);
      else this.#hookBuffer.delete(k);
    }
    const list = [...(this.#hookBuffer.get(key) ?? []), { ts: ev.ts ?? now, ev }].slice(-50);
    this.#hookBuffer.set(key, list);
    if (this.#hookBuffer.size > 50) {
      const oldestKey = this.#hookBuffer.keys().next().value;
      if (oldestKey) this.#hookBuffer.delete(oldestKey);
    }
    return true;
  }

  /** Replay any buffered early hooks onto a newly created/updated MirrorEntry. */
  replayBufferedHooks(e: MirrorEntry, now = Date.now()): void {
    if (!e.boat || e.sessionFile) return;
    const cutoff = now - 5 * 60_000;
    const tabLow = e.tab.toLowerCase();
    const nameLow = e.name.toLowerCase();
    const matchedKeys: string[] = [];
    for (const k of this.#hookBuffer.keys()) {
      const kLow = k.toLowerCase();
      if (k === e.paneId || kLow === tabLow || kLow === nameLow || nameLow.endsWith(`-${kLow}`)) {
        matchedKeys.push(k);
      }
    }
    let replayed = false;
    for (const k of matchedKeys) {
      const list = this.#hookBuffer.get(k);
      if (!list?.length) continue;
      this.#hookBuffer.delete(k);
      for (const item of list) {
        if (item.ts < cutoff) continue;
        this.#applyHookToEntry(e, item.ev, item.ts);
        replayed = true;
      }
    }
    if (replayed) this.save();
  }

  /** Immediately mark a job channel's status card stopped (e.g. after owner presses ❌ Stop). */
  markStopped(channelId: string, reason: string, now = Date.now()): void {
    const e = this.entries.find((x) => x.channelId === channelId);
    if (!e) return;
    if (e.sandboxId) this.#markSandboxStopped(e.sandboxId);
    if (!e.progress || e.progress.state !== "working") return;
    e.progress = {
      ...e.progress,
      state: "stopped",
      reason,
      lastTs: now,
      ...(e.progress.lastTool && !e.progress.lastTool.done ? { lastTool: { ...e.progress.lastTool, done: true } } : {}),
    };
    this.#pending.add(e.channelId);
    this.#urgent.add(e.channelId);
    this.save();
  }

  /** Create or edit the channel's status message (throttled unless urgent; skips identical payloads). */
  async #flush(e: MirrorEntry, status: StatusPoster, urgent: boolean): Promise<boolean> {
    const p = e.progress;
    if (!p || !this.#pending.has(e.channelId)) return false;
    // Owner 2026-11-14: Chief shows only the 📋 Master queue; its pane status card ("turn finished 7 days ago")
    // said nothing useful, since Chief answers run in a side session, not in the pane.
    if (this.chiefId && e.channelId === this.chiefId) {
      this.#pending.delete(e.channelId);
      this.#urgent.delete(e.channelId);
      return false;
    }
    const now = Date.now();
    const fails = this.#flushFails.get(e.channelId) ?? 0;
    const waitMs = fails > 0 ? Math.min(PROGRESS_EDIT_MS * (1 << Math.min(fails - 1, 4)), 120_000) : PROGRESS_EDIT_MS;
    if (!urgent && (p.msgId || fails > 0) && now - (this.#lastEdit.get(e.channelId) ?? 0) < waitMs) return false;
    const rendered = renderProgress(e.tab, p, e.boat ? "boat" : e.machine);
    this.#pending.delete(e.channelId);
    if (p.msgId && this.#lastRendered.get(e.channelId) === rendered) return false;
    this.#lastEdit.set(e.channelId, now);
    const sent = p.msgId;
    let failed = false;
    const id = await this.#toPane(e, () => status(e.channelId, rendered, sent)).catch((err: Error) => {
      failed = true;
      log(`status failed: ${err.message}`);
      return sent;
    });
    if (failed || id === undefined) {
      const nextFails = fails + 1;
      if (e.archived && nextFails >= 3) {
        this.#flushFails.delete(e.channelId);
        return false;
      }
      this.#flushFails.set(e.channelId, nextFails);
      this.#pending.add(e.channelId);
      return false;
    }
    this.#flushFails.delete(e.channelId);
    this.#lastRendered.set(e.channelId, rendered);
    const wantWorkingShown = p.state === "working";
    const flagChanged = Boolean(p.workingShown) !== wantWorkingShown;
    if (wantWorkingShown) p.workingShown = true;
    else delete p.workingShown;
    if (id === sent || p.msgId !== sent) return flagChanged; // a move (job-status-last) replaced the card meanwhile
    p.msgId = id;
    return true;
  }

  /**
   * Post new final replies (and keep the live status message current) for every mirrored pane session.
   * `onWatch` (plan P5): stall detector and automatic-continue decisions; `now` is the clock.
   */
  async tail(post: (channelId: string, text: string) => Promise<void>, status?: StatusPoster, onWatch?: WatchHandler, now = Date.now, onWait?: WaitHandler): Promise<void> {
    if (this.#tailing) return;
    this.#tailing = true;
    let dirty = false;
    try {
      // Cards of panes that closed or switched session (see #halt).
      for (const s of this.#staleWaits.splice(0)) if (onWait && s.w.msgId && !s.w.sending) await onWait(s.e, s.w, { close: `-# ⏹️ Closed: ${s.why}.` }).catch(() => undefined);
      for (const e of this.entries) {
        // Throttled (or urgent hook) edits still go out when nothing new was read (also for a just-archived pane).
        const urgentQueued = this.#urgent.delete(e.channelId);
        if (status && (await this.#flush(e, status, urgentQueued))) dirty = true;
        if (e.archived || !e.sessionFile || this.busy.has(e.channelId) || this.detached.has(e.channelId)) continue;
        if (e.machine !== "rig" && this.hostOk.get(e.machine) === false) continue;
        // A wait card that moved with its pane (thread -> channel, see #promote) opens again in the new channel.
        if (onWait && e.wait && !e.wait.msgId && !e.wait.sending) {
          e.wait.msgId = await onWait(e, e.wait, { open: true }).catch((err: Error) => (log(`wait card failed: ${err.message}`), undefined));
          dirty = true;
        }
        const start = e.offset;
        const r = await this.#read(e, start ?? 0);
        if (!r) continue;
        if (start === undefined || r.size < start) {
          const isFirstSight = start === undefined;
          e.offset = r.size; // first sight or truncated: start mirroring from here
          if (onWatch) e.watch = { ...freshWatch(now()), size: r.size };
          // Card dead-channel-e2big-error-guard: if a brand-new session crashed on turn 1 before our first poll
          // (e.g. 5s after mc-spawn), still post the visible error notice once (deduped by lastErrorKey).
          if (isFirstSight && r.size > 0 && r.size <= MAX_TAIL_BYTES && r.chunk.length) {
            const firstEvs = sessionEvents(r.chunk, now()).events;
            const lastLife = [...firstEvs].reverse().find((ev) => ev.kind === "turn" || ev.kind === "step" || ev.kind === "reply" || ev.kind === "stopped");
            if (lastLife?.kind === "stopped" && lastLife.reason === "error" && Math.abs(now() - lastLife.ts) <= FIRST_SIGHT_ERROR_MS) {
              await this.#postTurnError(e, lastLife, post);
            }
          }
          dirty = true;
          continue;
        }
        const { events, consumed } = r.chunk.length ? sessionEvents(r.chunk, now()) : { events: [], consumed: 0 };
        if (onWatch && (await this.#watch(e, events, r.size, onWatch, now()))) dirty = true;
        // Card job-subagents-line: list the turn's subagents (rig session files only; remote hosts are skipped).
        if (status && e.machine === "rig" && e.progress?.state === "working" && e.progress.count > 0) {
          const subs = scanSubagents(e.sessionFile, e.progress.startTs - 5_000, this.#subTails);
          const key = (x?: ProgressSub[]) => JSON.stringify((x ?? []).map((y) => [y.name, y.model, y.done, y.lastTool, y.running, y.calls]));
          if (key(subs) !== key(e.progress.subagents)) {
            e.progress = { ...e.progress, subagents: subs.length ? subs : undefined };
            this.#pending.add(e.channelId);
          }
        }
        const next = tailOffset(start, r.chunk.length, consumed);
        if (next === null) continue;
        e.offset = next;
        dirty = true;
        // A wait answered in the same chunk needs no card (for example after a bot restart).
        const answered = new Set(events.flatMap((ev) => (ev.kind === "result" ? [ev.callId] : [])));
        for (const [n, ev] of events.entries()) {
          if (status) {
            if (ev.kind === "thinking") e.thinking = ev.level;
            const r0 = applyEvent(e.progress, ev);
            const p = r0.p && e.thinking && !r0.p.thinking ? { ...r0.p, thinking: e.thinking } : r0.p;
            // The first tool step of a new turn shows at once on a reused card (job-status-last), as a new card did.
            // Finding #3: if a working card was already rendered on turn start (count === 0), finishing/stopping MUST flush urgently.
            const hadWorkingCard = Boolean(e.progress?.msgId) && (Boolean(e.progress?.workingShown) || isWorkingCard(this.#lastRendered.get(e.channelId) ?? ""));
            const closingWorking = (ev.kind === "reply" || ev.kind === "stopped") && hadWorkingCard && p?.state !== "working";
            const urgent = r0.urgent || closingWorking || (!!p?.msgId && p.state === "working" && p.count > 0 && (e.progress?.state !== "working" || e.progress.count === 0));
            if (p && p !== e.progress && ((p.state === "working" && p.count > 0) || urgent)) this.#pending.add(e.channelId);
            e.progress = p;
            if (urgent) await this.#flush(e, status, true); // finish the status before the reply posts below it
          }
          // Card firstmate-channel-declutter (owner 2026-11-20): Chief answers run in side sessions; the pane's
          // own replies were long duplicate walls of text there, so they are not mirrored into Chief.
          if (ev.kind === "reply" && ev.text && !(this.chiefId && e.channelId === this.chiefId)) {
            await this.#toPane(e, () => post(e.channelId, `🖥️ **${e.tab}** · terminal reply\n${ev.text}`)).catch((err: Error) => log(`post failed: ${err.message}`));
          }
          // Card dead-channel-e2big-error-guard: always surface turn-crash errors visibly, even on turn-1 (p null / count === 0).
          if (ev.kind === "stopped" && ev.reason === "error") {
            if (await this.#postTurnError(e, ev, post)) dirty = true;
          }
          if (onWait) await this.#waitEvent(e, ev, events.slice(n + 1), answered, onWait, now());
        }
        // Prompt rig status card on turn start when model/task is already known (and the turn is still working after this chunk).
        if (status && e.progress?.state === "working" && !e.progress.msgId && (e.progress.count > 0 || Boolean(e.progress.model || e.progress.task))) {
          this.#pending.add(e.channelId);
        }
        if (status) await this.#flush(e, status, false);
      }
    } finally {
      if (dirty) this.save();
      this.#tailing = false;
    }
  }

  /** Post a visible crash notice once per session error entry (deduped across polls and bot restarts via lastErrorKey). */
  async #postTurnError(
    e: MirrorEntry,
    ev: Extract<SessionEvent, { kind: "stopped" }>,
    post: (channelId: string, text: string) => Promise<void>,
  ): Promise<boolean> {
    if (this.chiefId && e.channelId === this.chiefId) return false;
    const cleanErr = sanitizeCrashError(ev.error);
    const key = `${e.sessionFile ?? e.paneId}:${ev.entryId ?? `${ev.ts}:${cleanErr.slice(0, 80)}`}`;
    if (e.lastErrorKey === key) return false;
    let ok = true;
    await this.#toPane(e, () => post(e.channelId, `${TURN_CRASH_PREFIX} (\`error\`): ${cleanErr}`)).catch((err: Error) => {
      ok = false;
      log(`crash notice post failed: ${err.message}`);
    });
    if (!ok) return false;
    e.lastErrorKey = key;
    return true;
  }

  /** Orca #2: open or close the pane's wait card for one session event. */
  async #waitEvent(e: MirrorEntry, ev: SessionEvent, later: SessionEvent[], answered: Set<string>, onWait: WaitHandler, now: number): Promise<void> {
    const nonce = () => `${now.toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
    if (ev.kind === "step" && ev.ask && ev.callId) {
      if (answered.has(ev.callId)) return;
      return this.#setWait(e, { nonce: nonce(), kind: "ask", ts: ev.ts, callId: ev.callId, rec: ev.entryId, ask: ev.ask }, "a new question", onWait);
    }
    if (ev.kind === "result" && e.wait?.kind === "ask" && e.wait.callId === ev.callId) return this.#setWait(e, undefined, "answered at the terminal", onWait);
    if (ev.kind === "stopped" && e.wait?.kind === "ask") return this.#setWait(e, undefined, `the turn stopped (${ev.reason})`, onWait);
    if (ev.kind === "turn" && e.wait) return this.#setWait(e, undefined, "answered at the terminal", onWait);
    if (ev.kind === "reply" && ev.text && isQuestionReply(ev.text)) {
      if (later.some((x) => x.kind === "turn")) return;
      return this.#setWait(e, { nonce: nonce(), kind: "question", ts: ev.ts, rec: ev.entryId, question: questionLine(ev.text) }, "a new question", onWait);
    }
  }

  /** Replace the pane's wait: close the old card (unless an inject owns it), then post the new card. */
  async #setWait(e: MirrorEntry, next: PaneWait | undefined, why: string, onWait: WaitHandler): Promise<void> {
    const old = e.wait;
    e.wait = next;
    if (old?.msgId && !old.sending) await onWait(e, old, { close: `-# ⏹️ Closed: ${why}.` }).catch((err: Error) => log(`wait close failed: ${err.message}`));
    if (next) next.msgId = await onWait(e, next, { open: true }).catch((err: Error) => (log(`wait card failed: ${err.message}`), undefined));
  }

  /** Last `bytes` of an entry's session file (rig: local read; Mac: over SSH). */
  async readTail(e: { machine: string; sessionFile?: string | null }, bytes = 256 * 1024): Promise<string | null> {
    const entry = this.entries.find((x) => x.machine === e.machine && x.sessionFile === e.sessionFile);
    if (!entry) return null;
    const probe = await this.#read(entry, Number.MAX_SAFE_INTEGER);
    if (!probe) return null;
    const r = await this.#read(entry, Math.max(0, probe.size - bytes));
    return r ? r.chunk.toString("utf8") : null;
  }

  /** Feed the stall/continue watch; run its actions. True when the saved state changed. */
  async #watch(e: MirrorEntry, events: SessionEvent[], size: number, onWatch: WatchHandler, now: number): Promise<boolean> {
    const w = (e.watch ??= freshWatch(now));
    const before = JSON.stringify(w);
    watchEvents(w, events, size, now);
    for (const a of watchCheck(w, now)) await onWatch(e, a).catch((err: Error) => log(`watch ${a.kind} failed: ${err.message}`));
    return JSON.stringify(w) !== before;
  }

  /**
   * After a pane-mode run: skip what the run itself appended (it was posted from stdout). The watch still
   * reads it (plan P5), so a continue run that stops on a new transient error is seen.
   */
  async markConsumed(e: MirrorEntry, now = Date.now()): Promise<void> {
    const probe = await this.#read(e, Number.MAX_SAFE_INTEGER);
    if (!probe) return;
    if (e.watch && e.offset !== undefined && probe.size > e.offset) {
      const r = await this.#read(e, Math.max(e.offset, probe.size - MAX_TAIL_BYTES));
      if (r) watchEvents(e.watch, sessionEvents(r.chunk).events, r.size, now);
    }
    e.offset = probe.size;
    this.save();
  }

  /** True only when the probe ran and found a live omp (a failed probe is "unknown", not live). */
  async #confirmedLiveOmp(e: MirrorEntry): Promise<boolean> {
    const host = HOSTS.find((h) => h.machine === e.machine)!;
    const pane = e.paneId.replace(/[^A-Za-z0-9:_-]/g, "");
    const r = await sh(host.ssh, `${host.herdr} pane process-info --pane '${pane}'; printf '\\n@@\\n'; ps -eo pid=,ppid=,comm=,args=`);
    if (r.code !== 0) return false;
    const [info = "", ps = ""] = r.out.toString("utf8").split("\n@@\n");
    return paneHasLiveOmp(info, ps);
  }

  async #liveOmp(e: MirrorEntry): Promise<boolean> {
    const host = HOSTS.find((h) => h.machine === e.machine)!;
    const pane = e.paneId.replace(/[^A-Za-z0-9:_-]/g, "");
    const r = await sh(host.ssh, `${host.herdr} pane process-info --pane '${pane}'; printf '\\n@@\\n'; ps -eo pid=,ppid=,comm=,args=`);
    if (r.code !== 0) return true;
    const [info = "", ps = ""] = r.out.toString("utf8").split("\n@@\n");
    return paneHasLiveOmp(info, ps);
  }

  async #excerpt(e: MirrorEntry): Promise<string> {
    if (!e.sessionFile) return "";
    const probe = await this.#read(e, Number.MAX_SAFE_INTEGER);
    if (!probe) return "";
    const from = Math.max(0, probe.size - 256 * 1024);
    const r = await this.#read(e, from);
    return r ? transcriptExcerpt(r.chunk) : "";
  }

  /**
   * Decide where a Discord message in a mirrored channel runs. threadId: messages in a thread
   * under the channel always get their own side session.
   */
  /**
   * Tri-state pane health probe for PaneJobQueue: distinguishes confirmed `"gone"` from transient `"unknown"`
   * so temporary `herdr` / SSH errors retry with backoff instead of dropping queued work.
   */
  async paneHealth(channelId: string, chiefId = this.chiefId): Promise<PaneHealthStatus> {
    const e = this.byChannel(channelId);
    if (!e || e.archived) return "gone";
    const cwdOk = e.machine === "rig" && e.cwd && (e.cwd === GITHUB || e.cwd.startsWith(`${GITHUB}/`)) && existsSync(e.cwd);
    if (!cwdOk) return "gone";
    const host = HOSTS.find((h) => h.machine === e.machine);
    if (!host) return "unknown";
    const pane = e.paneId.replace(/[^A-Za-z0-9:_-]/g, "");
    const r = await sh(
      host.ssh,
      `out=$(${host.herdr} pane process-info --pane '${pane}' 2>&1); rc=$?; if [ "$rc" -ne 0 ]; then printf '%s' "$out"; exit "$rc"; fi; printf '%s\\n@@\\n' "$out"; ps -eo pid=,ppid=,comm=,args=`,
    );
    if (r.code !== 0) {
      const classified = classifyHerdrHealth({ code: r.code, out: r.out.toString("utf8") });
      turboWarn(
        { file: FILE, line: 1981, fn: "Mirror.paneHealth", channelId, label: "mirror-pane-health-error" },
        "paneHealth",
        { paneId: e.paneId, channelId, exitCode: r.code, status: classified },
        undefined,
        this.#hub,
      );
      return classified;
    }
    const [info = "", ps = ""] = r.out.toString("utf8").split("\n@@\n");
    const live = paneHasLiveOmp(info, ps);
    const busy = liveJobBusy({ machine: e.machine, cwd: e.cwd!, github: GITHUB, chief: e.channelId === chiefId || isChiefName(e.tab), live });
    return busy ? "live" : "gone";
  }

  /**
   * Decide where a Discord message in a mirrored channel runs. threadId: messages in a thread
   * under the channel always get their own side session.
   */
  async decide(channelId: string, threadId: string | null, chiefId = ""): Promise<Decision | null> {
    const e = this.byChannel(channelId);
    if (!e) return null;
    const sideKey = sideSessionKey(e, threadId);
    const cwdOk = e.machine === "rig" && e.cwd && (e.cwd === GITHUB || e.cwd.startsWith(`${GITHUB}/`)) && existsSync(e.cwd);
    const cwd = cwdOk ? e.cwd! : GITHUB;
    const side = async (reason: string): Promise<Decision> => {
      turboLog(
        { file: FILE, line: 2005, fn: "Mirror.decide", channelId, label: "mirror-side-session-attach" },
        "sideSessionAttach",
        { paneId: e.paneId, channelId, threadId, sideKey, cwd, reason },
        undefined,
        this.#hub,
      );
      return { mode: "side", entry: e, key: sideKey, cwd, reason, context: await this.#excerpt(e) };
    };
    if (cwdOk && !e.archived && liveJobBusy({ machine: e.machine, cwd, github: GITHUB, chief: e.channelId === chiefId || isChiefName(e.tab), live: await this.#confirmedLiveOmp(e) })) {
      turboLog(
        { file: FILE, line: 2016, fn: "Mirror.decide", channelId, label: "mirror-decide-busy" },
        "decideBusy",
        { paneId: e.paneId, channelId, cwd },
        undefined,
        this.#hub,
      );
      return { mode: "busy", entry: e, cwd, reason: e.boat ? "a live Boat worker runs in this job pane" : "a live omp in the job pane works in this folder" };
    }
    if (threadId) return side("thread under the channel");
    if (e.archived) return side("the pane is closed");
    if (e.machine !== "rig") return side("Mac panes are continued in a rig side session");
    if (e.boat) return side("Boat sandbox pane has no local session");
    if (!e.sessionFile || !existsSync(e.sessionFile)) return side("the pane has no session file");
    if (await this.#liveOmp(e)) return side("an omp process holds the pane's session");
    turboLog(
      { file: FILE, line: 2031, fn: "Mirror.decide", channelId, label: "mirror-decide-pane" },
      "decidePane",
      { paneId: e.paneId, channelId, cwd, key: `pane-${e.channelId}` },
      undefined,
      this.#hub,
    );
    return { mode: "pane", entry: e, sessionFile: e.sessionFile, cwd, key: `pane-${e.channelId}` };
  }

  /** Post target lookup for tail(). */
  async channel(channelId: string): Promise<SendableChannels | null> {
    const ch = await this.client?.channels.fetch(channelId).catch(() => null);
    return ch?.isSendable() ? ch : null;
  }
}
