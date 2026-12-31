// Card discord-queue-for-job (owner pick 2026-11-03): an owner message in a job channel whose pane has a
// live omp is queued instead of refused. The queue is per pane and kept in a state file, so it survives a
// bot restart. The mirror sync loop calls tick(): when the pane's omp is idle (herdr agent idle, finished
// session turn, input box empty — and not focused for automated bot notices; explicit owner replies from
// Discord deliver even when the pane is focused once idle with an empty editor box, matching
// ChiefSender, per owner 2026-11-21) all queued messages go to that pane as ONE prompt, in order
// (`herdr agent prompt`, this pane only). When the job ends before delivery, each message starts the
// normal run instead.
import { Cause, Effect, Exit } from "effect";
import { createActor, type ActorRefFrom } from "xstate";
import { atomicWriteJsonEffect, HerdrError, readJsonSafeEffect, runBotEffect, withRetryEffect } from "../core/effect-runtime.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { agentState, editorEmpty, parseAgentPane, sessionIdle, statusBarIdle } from "../channels/chief.ts";
import { mirrorPaneMachine } from "../machines/mirror-pane.machine.ts";
import { paneFacts } from "./quickreply.ts";
import { channelMention } from "../format/mention.ts";
import type { OwnerTurnState } from "../board/queuestate.ts";

const FILE = "src/jobqueue.ts";

export const QUEUED_NOTE = "📨 Queued for the job: it gets this after its current step.";
export const STEERING_NOTE = "⚡ Steering the job: pausing its current step to deliver your message…";
export const DELIVERED_NOTE = "✅ Delivered to the job";
/** Card job-channel-auto-steer: cooldown between Escape interrupts and max attempts per steering batch. */
export const INTERRUPT_COOLDOWN_MS = 10_000;
export const MAX_INTERRUPT_ATTEMPTS = 3;
export const QUEUE_LABEL = "[Queued from Discord by the owner while you worked; read in order]";

export const BOT_LABEL = "[Notice from the Discord bot, not from the owner]";
export const BOT_ENDED_NOTE = "↩️ Not sent back: the job ended first.";
export const BOT_DROPPED_NOTE = "↩️ Not sent back: the job moved on.";
export const PICTURE_DROPPED_NOTE = "↩️ Picture request not sent: a question notice for the same reply went to the job.";
export const HELD_NOTE = "⏸️ Held: work is paused. It goes out after ▶️ Resume.";

/** Default bounded delivery verification window (90 s): prevents 6-hour head-of-line deadlocks. */
export const DELIVERY_VERIFY_MS = 90_000;
/** Maximum wait once a delivered turn is confirmed running (session file grew). */
export const DELIVERY_TURN_STALE_MS = 6 * 3600_000;
export const DELIVERY_TIMEOUT_NOTE = "⚠️ Delivery was not confirmed in time; cleared so queued work can continue.";
/** Card zero-idle-pickup: an owner item waiting this long may go to a pane herdr reports idle (stuck "turn in progress"). */
export const STUCK_TURN_MS = 5 * 60_000;
/** Still not delivered this long after it was queued: alert once per pane. */
export const STUCK_ALERT_MS = 6 * 60_000;
export const DELIVERY_REQUEUED_NOTE = "🔄 Delivery was not confirmed in time; re-queued to retry.";

export type PaneHealthStatus = "live" | "gone" | "unknown";

/**
 * `bot`: a notice from the bot itself (card ux-ask-or-bounce: a reply that asked the owner without an ask block),
 * never run as an owner message when the job is gone. `note`: the delivered-note text instead of DELIVERED_NOTE.
 * `kind` (card egm-visuals-gate / answer-shadow-jev): "picture" = a picture bounce; "shadow" = an answer-shadow
 * nudge (passive like picture, never posts a fallback ask menu if the pane ends). An ask bounce for the same reply
 * replaces a picture/shadow item. Absent = "ask".
 */
export type QueuedItem = {
  messageId: string;
  channelId: string;
  noteId: string | null;
  url: string;
  text: string;
  at: number;
  bot?: boolean;
  note?: string;
  question?: string;
  kind?: "ask" | "picture" | "shadow";
  shadowLine?: string;
  /** Card bot-run-hold-edge-cases: the owner turn (its cards), for the run that starts when the job ends first. */
  turn?: OwnerTurnState;
  /** The failed bot job that this message runs again: its retry record ends when that run starts. */
  retryOf?: number;
  livePause?: boolean;
  held?: boolean;
  deliveryAttempts?: number;
};
export type DeliveredState = {
  noteIds: string[];
  afterId: string;
  sessionFile: string;
  size: number;
  at: number;
  verifiedAt?: number;
  notes?: Record<string, string>;
  noteChannels?: Record<string, string>;
  items?: QueuedItem[];
};

export type PaneQueue = {
  paneId: string;
  channelId: string;
  items: QueuedItem[];
  delivered?: DeliveredState;
};

type Herdr = (args: string[]) => Promise<{ code: number; out: string; err?: string }>;
type MirrorPaneActor = ActorRefFrom<typeof mirrorPaneMachine>;

export interface JobQueueDeps {
  file: string;
  herdr: Herdr;
  readTail: (file: string) => string | null;
  fileSize: (file: string) => number;
  /** Still a live job pane for this channel (Mirror.decide() → "busy")? Throws when unsure (no fallback run then). */
  jobLive: (channelId: string) => Promise<boolean>;
  /**
   * Optional explicit tri-state pane health probe distinguishing confirmed `"gone"` from transient `"unknown"`.
   * When provided, transient `"unknown"` retries with bounded backoff instead of dropping the queue.
   */
  paneHealth?: (channelId: string, paneId: string) => Promise<PaneHealthStatus>;
  editNote: (channelId: string, noteId: string, content: string) => Promise<void>;
  /** The job's own terminal reply posted after afterId, as a URL (null when none was recorded). */
  latestAfter: (channelId: string, afterId: string) => Promise<string | null>;
  /** Job ended before delivery: run the message the normal way. */
  runNormally: (item: QueuedItem) => Promise<void>;
  /** Card ux-ask-or-bounce: a bot notice the job never got (it ended first); main.ts posts the fallback menu. */
  botUndelivered?: (item: QueuedItem) => Promise<void>;
  /** Card answer-shadow-jev: called right after non-bot owner items are delivered to the pane. */
  onOwnerDelivered?: (info: { paneId: string; channelId: string; messageIds: string[]; afterId: string }) => void;
  log?: (...a: unknown[]) => void;
  /**
   * Card pane-queue-respects-pause: is work paused for this pane (maintenance pause, or a pause-all / IBKR-yield state
   * that lists the pane)? While paused only owner messages sent during the pause go to the pane; older items and bot
   * notices are held until resume. Absent = never paused.
   */
  paused?: (paneId: string) => boolean;
  now?: () => number;
  /** Card zero-idle-pickup: one #omp-alerts line (main.ts sendOpsAlert). */
  alert?: (text: string) => Promise<void>;
  /** Bounded delivery verification window in ms (default 90_000 ms). */
  deliveryVerifyMs?: number;
  /** Max requeue attempts on verification timeout before marking failed and unblocking (default 0). */
  maxDeliveryRetries?: number;
  /** Bounded retries for transient herdr / unknown health errors (default 3). */
  maxHealthRetries?: number;
  /** Base exponential backoff delay in ms for transient health retries (default 200 ms). */
  healthRetryBaseDelayMs?: number;
  /** Optional TurboLogHub instance for structured telemetry. */
  hub?: TurboLogHub;
  /** Card job-channel-auto-steer: schedule a follow-up tick after sending Escape to a working pane. */
  scheduleTick?: (delayMs: number) => void;
}

const GONE_HERDR_RE = /\b(pane\s+not\s+found|no\s+such\s+pane|unknown\s+pane|pane\s+does\s+not\s+exist|not\s+found|agent_not_found|pane_not_found)\b/i;

/** Combine herdr stderr and stdout into a concise error string for logging and classification. */
export function herdrErrorText(res: { out?: string; err?: string } | null | undefined): string {
  if (!res) return "";
  const err = (res.err ?? "").trim();
  const out = (res.out ?? "").trim();
  if (err && out && err !== out) return `${err} | stdout: ${out}`;
  return err || out;
}

/**
 * Distinguishes confirmed pane absence (`"gone"`) from transient CLI/network/timeout errors (`"unknown"`).
 * Only an explicit pane-missing signal counts as `"gone"`; timeouts, SSH drops, and malformed responses are `"unknown"`.
 */
export function classifyHerdrHealth(
  res: { code: number; out: string; err?: string } | null | undefined,
  err?: unknown,
): PaneHealthStatus {
  if (err !== undefined && err !== null) return "unknown";
  if (!res) return "unknown";
  if (res.code !== 0) {
    return GONE_HERDR_RE.test(herdrErrorText(res)) ? "gone" : "unknown";
  }
  const text = (res.out ?? "").trim();
  if (!text) return "unknown";
  try {
    const parsed = JSON.parse(text) as { result?: { agent?: unknown; panes?: unknown[] } };
    if (parsed?.result && "agent" in parsed.result) {
      return parsed.result.agent ? "live" : "gone";
    }
    if (parsed?.result && Array.isArray(parsed.result.panes)) {
      return "live";
    }
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Card job-channel-auto-steer: true when `#idle()` failed because the pane is actively working
 * (never for blocked/modal prompts, non-empty editor boxes, focused-pane guards, or transient errors).
 */
export function shouldAutoInterrupt(idle: { ok: boolean; reason?: string; transient?: boolean; stuck?: boolean }): boolean {
  if (idle.ok || idle.transient || idle.stuck) return false;
  const r = idle.reason ?? "";
  return r === "agent working" || r === "turn in progress" || r === "session is being written";
}

/** One prompt for several queued messages, oldest first. */
export function queuedPrompt(items: QueuedItem[]): string {
  const head = items.some((it) => !it.bot) ? QUEUE_LABEL : BOT_LABEL;
  return [head, ...items.map((it, i) => `--- ${it.bot ? "Bot notice" : "Message"} ${i + 1} of ${items.length} (${it.url}) ---\n${it.text}`)].join("\n\n");
}

export class PaneJobQueue {
  readonly queues = new Map<string, PaneQueue>();
  #ticking = false;
  #tickAgain = false;
  #waitReason = new Map<string, string>();
  /** Card zero-idle-pickup: panes already alerted for an owner item stuck on a forced delivery (one alert each). */
  readonly #stuckAlerted = new Set<string>();
  /** Card zero-idle-pickup: when each pane was first seen herdr-idle with a session that reads "turn in progress". */
  readonly #stuckSince = new Map<string, { at: number; size: number }>();
  readonly #promptFails = new Map<string, { count: number; nextAt: number; lastErr: string }>();
  readonly #interrupts = new Map<string, { sentAt: number; attempts: number }>();
  #paneActors = new Map<string, MirrorPaneActor>();
  readonly #log: (...a: unknown[]) => void;
  readonly #now: () => number;
  readonly #deliveryVerifyMs: number;
  readonly #maxDeliveryRetries: number;
  readonly #maxHealthRetries: number;
  readonly #healthRetryBaseDelayMs: number;
  readonly #hub: TurboLogHub;

  constructor(private readonly d: JobQueueDeps) {
    this.#log = d.log ?? (() => {});
    this.#now = d.now ?? Date.now;
    this.#deliveryVerifyMs = Math.max(1, d.deliveryVerifyMs ?? DELIVERY_VERIFY_MS);
    this.#maxDeliveryRetries = Math.max(0, d.maxDeliveryRetries ?? 0);
    this.#maxHealthRetries = Math.max(0, d.maxHealthRetries ?? 3);
    this.#healthRetryBaseDelayMs = Math.max(1, d.healthRetryBaseDelayMs ?? 200);
    this.#hub = d.hub ?? turboHub;

    const loadExit = Effect.runSyncExit(
      readJsonSafeEffect<PaneQueue[]>(
        d.file,
        (raw) => {
          if (!Array.isArray(raw)) throw new Error("jobqueue state root must be an array");
          return raw as PaneQueue[];
        },
        { backupCorrupt: true, label: "jobqueue:load", hub: this.#hub },
      ),
    );
    if (Exit.isSuccess(loadExit)) {
      for (const q of loadExit.value) {
        if (q && typeof q.paneId === "string" && typeof q.channelId === "string" && Array.isArray(q.items)) {
          this.queues.set(q.paneId, q);
        }
      }
      turboLog(
        { file: FILE, line: 193, fn: "PaneJobQueue.constructor", label: "jobqueue-loaded" },
        "loaded",
        { file: d.file, paneCount: this.queues.size },
        undefined,
        this.#hub,
      );
    } else {
      const err = Cause.squash(loadExit.cause) as { code?: string; message?: string };
      if (err?.code !== "ENOENT") {
        this.#log(`jobqueue: state unreadable: ${err?.message ?? String(err)}`);
      }
    }
  }

  #actorFor(paneId: string, channelId: string): MirrorPaneActor {
    let actor = this.#paneActors.get(paneId);
    if (!actor) {
      actor = createActor(mirrorPaneMachine, {
        id: `mirrorPane:${paneId}`,
        input: { paneId, threadId: channelId, maxHealthRetries: this.#maxHealthRetries },
      });
      actor.start();
      actor.send({ type: "BIND_THREAD", threadId: channelId });
      this.#paneActors.set(paneId, actor);
    }
    return actor;
  }

  #sendPaneEvent(
    paneId: string,
    channelId: string,
    event: Parameters<MirrorPaneActor["send"]>[0],
    meta: { fn: string; line: number },
  ): void {
    const actor = this.#actorFor(paneId, channelId);
    const prev = JSON.stringify(actor.getSnapshot().value);
    actor.send(event);
    const snap = actor.getSnapshot();
    const next = JSON.stringify(snap.value);
    turboState(
      {
        file: FILE,
        line: meta.line,
        fn: meta.fn,
        machineId: "mirrorPane",
        actorId: `mirrorPane:${paneId}`,
        channelId,
        prevState: prev,
        nextState: next,
        eventType: event.type,
        stateContext: {
          paneId,
          queueChannelId: snap.context.queueChannelId,
          healthRetryCount: snap.context.healthRetryCount,
          verifiedCount: snap.context.verifiedCount,
          fallbackCount: snap.context.fallbackCount,
          lastError: snap.context.lastError,
        },
      },
      this.#hub,
    );
  }

  #save(): void {
    const writeExit = Effect.runSyncExit(
      atomicWriteJsonEffect(this.d.file, [...this.queues.values()], {
        mode: 0o600,
        pretty: true,
        hub: this.#hub,
      }),
    );
    if (Exit.isFailure(writeExit)) {
      const err = Cause.squash(writeExit.cause);
      this.#log(`jobqueue: save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Synchronize a pane queue's channelId when `Mirror.#promote()` promotes a thread-only pane
   * to a full channel (or recreates a channel). Accepts either `paneId` or the old `channelId`.
   */
  setChannelId(paneIdOrOldChannelId: string, newChannelId: string): boolean {
    let q = this.queues.get(paneIdOrOldChannelId);
    if (!q) {
      for (const candidate of this.queues.values()) {
        if (candidate.channelId === paneIdOrOldChannelId) {
          q = candidate;
          break;
        }
      }
    }
    if (!q) return false;
    const oldChannelId = q.channelId;
    if (oldChannelId === newChannelId) return true;
    q.channelId = newChannelId;
    const actor = this.#actorFor(q.paneId, oldChannelId);
    const snap = actor.getSnapshot();
    const inPromoted =
      typeof snap.value === "object" &&
      snap.value !== null &&
      "active" in snap.value &&
      typeof snap.value.active === "object" &&
      snap.value.active !== null &&
      "channelBinding" in snap.value.active &&
      snap.value.active.channelBinding === "promotedChannel";
    this.#sendPaneEvent(
      q.paneId,
      newChannelId,
      inPromoted ? { type: "RECREATE_CHANNEL", channelId: newChannelId } : { type: "PROMOTE", channelId: newChannelId },
      { fn: "PaneJobQueue.setChannelId", line: 294 },
    );
    this.#save();
    turboLog(
      {
        file: FILE,
        line: 300,
        fn: "PaneJobQueue.setChannelId",
        channelId: newChannelId,
        label: "jobqueue-channel-sync",
      },
      "channelSync",
      { paneId: q.paneId, oldChannelId, newChannelId, queuedItems: q.items.length, hasDelivered: Boolean(q.delivered) },
      `synced ${q.paneId} channel ${oldChannelId} -> ${newChannelId}`,
      this.#hub,
    );
    return true;
  }

  /** Returns false when nothing was queued (a repeat, or a bot notice behind a waiting owner message). */
  add(paneId: string, item: Omit<QueuedItem, "at">): boolean {
    const q = this.queues.get(paneId) ?? { paneId, channelId: item.channelId, items: [] };
    const same = q.items.filter((x) => x.messageId === item.messageId);
    const passive = item.kind === "picture" || item.kind === "shadow";
    // A picture or shadow nudge never joins another item for the same reply; an ask bounce replaces a passive item.
    if (passive ? same.length : same.some((x) => x.kind !== "picture" && x.kind !== "shadow")) return false;
    // An owner message makes a waiting bot notice stale (the owner answered or moved the job on); a bot notice
    // behind a waiting owner message is stale already.
    if (!item.bot) this.dropBot(paneId);
    else if (this.hasOwnerItem(paneId)) return false;
    const replaced = same.filter((x) => (x.kind === "picture" || x.kind === "shadow") && q.items.includes(x));
    if (replaced.length) {
      q.items = q.items.filter((x) => !replaced.includes(x));
      for (const it of replaced) if (it.noteId) void this.d.editNote(it.channelId, it.noteId, PICTURE_DROPPED_NOTE).catch(() => {});
    }
    // Card pane-queue-respects-pause: an owner message sent while the pane is paused is a live owner message (it
    // goes to the job even during the pause); everything else waits for resume.
    const livePause = !item.bot && (this.d.paused?.(paneId) ?? false);
    q.items.push({ ...item, at: this.#now(), ...(livePause ? { livePause } : {}) });
    if (!item.bot) {
      const prevInt = this.#interrupts.get(paneId);
      if (prevInt) this.#interrupts.set(paneId, { sentAt: prevInt.sentAt, attempts: 0 });
    }
    this.queues.set(paneId, q);
    this.#sendPaneEvent(paneId, q.channelId, { type: "PANE_BUSY" }, { fn: "PaneJobQueue.add", line: 335 });
    this.#sendPaneEvent(
      paneId,
      q.channelId,
      { type: "QUEUE_PROMPT", promptId: item.messageId },
      { fn: "PaneJobQueue.add", line: 336 },
    );
    this.#save();
    turboLog(
      {
        file: FILE,
        line: 344,
        fn: "PaneJobQueue.add",
        channelId: q.channelId,
        label: "jobqueue-enqueue",
      },
      "enqueue",
      {
        paneId,
        channelId: q.channelId,
        messageId: item.messageId,
        bot: Boolean(item.bot),
        kind: item.kind ?? "ask",
        livePause,
        queuedCount: q.items.length,
      },
      `queued ${item.messageId} for ${paneId}`,
      this.#hub,
    );
    return true;
  }

  /** An owner message is waiting for this pane. */
  hasOwnerItem(paneId: string): boolean {
    return !!this.queues.get(paneId)?.items.some((x) => !x.bot);
  }

  /** Card ux-ask-or-bounce: drop bot notices still waiting for this pane (a newer reply or owner message came). */
  dropBot(paneId: string): number {
    const q = this.queues.get(paneId);
    if (!q?.items.some((x) => x.bot)) return 0;
    const gone = q.items.filter((x) => x.bot);
    q.items = q.items.filter((x) => !x.bot);
    this.#save();
    turboLog(
      {
        file: FILE,
        line: 377,
        fn: "PaneJobQueue.dropBot",
        channelId: q.channelId,
        label: "jobqueue-drop-bot",
      },
      "dropBot",
      { paneId, dropped: gone.length, remaining: q.items.length },
      `dropped ${gone.length} bot notice(s) for ${paneId}`,
      this.#hub,
    );
    for (const it of gone) if (it.noteId) void this.d.editNote(it.channelId, it.noteId, BOT_DROPPED_NOTE).catch(() => {});
    return gone.length;
  }

  /**
   * Probes pane liveness with bounded exponential backoff via Effect `withRetryEffect`.
   * Distinguishes confirmed `"gone"` from transient `"unknown"` so temporary `herdr` / CLI failures
   * never drop queued work or misclassify a live pane as dead.
   */
  async #checkPaneHealth(q: PaneQueue): Promise<PaneHealthStatus> {
    let attempt = 0;
    const probeEffect = Effect.tryPromise({
      try: async (): Promise<"live" | "gone"> => {
        attempt++;
        if (this.d.paneHealth) {
          const status = await this.d.paneHealth(q.channelId, q.paneId);
          if (status === "unknown") {
            throw new HerdrError({
              message: `transient pane health unknown for ${q.paneId}`,
              tab: q.paneId,
              code: "TRANSIENT",
            });
          }
          return status;
        }
        const live = await this.d.jobLive(q.channelId);
        return live ? "live" : "gone";
      },
      catch: (cause) => {
        if (cause instanceof HerdrError) return cause;
        return new HerdrError({
          message: cause instanceof Error ? cause.message : String(cause),
          tab: q.paneId,
          code: "TRANSIENT",
          cause,
        });
      },
    });

    const retried = withRetryEffect(probeEffect, {
      times: this.#maxHealthRetries,
      baseDelayMs: this.#healthRetryBaseDelayMs,
      label: `jobqueue-health:${q.paneId}`,
      while: (err) => {
        if (err.code !== "TRANSIENT") return false;
        this.#sendPaneEvent(
          q.paneId,
          q.channelId,
          attempt <= 1 ? { type: "HEALTH_ERROR", error: err.message } : { type: "HEALTH_RETRY" },
          { fn: "PaneJobQueue.#checkPaneHealth", line: 437 },
        );
        return true;
      },
      hub: this.#hub,
    });

    try {
      const status = await runBotEffect(retried, this.#hub);
      const snap = this.#paneActors.get(q.paneId)?.getSnapshot();
      const inUnknownHealth = snap?.matches({ active: { deliveryLifecycle: "unknownHealth" } }) ?? false;
      const inPaneGone = snap?.matches({ active: { deliveryLifecycle: "paneGone" } }) ?? false;
      if ((attempt > 1 || inUnknownHealth || inPaneGone) && status === "live") {
        this.#sendPaneEvent(
          q.paneId,
          q.channelId,
          { type: inPaneGone ? "PANE_RECOVERED" : "HEALTH_RECOVERED" },
          { fn: "PaneJobQueue.#checkPaneHealth", line: 447 },
        );
        turboLog(
          {
            file: FILE,
            line: 451,
            fn: "PaneJobQueue.#checkPaneHealth",
            channelId: q.channelId,
            label: "jobqueue-health-recovered",
          },
          "healthRecovered",
          { paneId: q.paneId, attempts: attempt },
          `pane ${q.paneId} health recovered after ${attempt} attempt(s)`,
          this.#hub,
        );
      }
      return status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.#sendPaneEvent(q.paneId, q.channelId, { type: "HEALTH_ERROR", error: msg }, { fn: "PaneJobQueue.#checkPaneHealth", line: 465 });
      turboWarn(
        {
          file: FILE,
          line: 469,
          fn: "PaneJobQueue.#checkPaneHealth",
          channelId: q.channelId,
          label: "jobqueue-health-unknown",
        },
        "healthUnknown",
        { paneId: q.paneId, channelId: q.channelId, attempts: attempt, error: msg },
        `pane ${q.paneId} health unknown; preserving queue`,
        this.#hub,
      );
      this.#log(`jobqueue ${q.paneId}: transient health error (${msg}); keeping queue intact`);
      return "unknown";
    }
  }

  /** Runs a herdr CLI command with bounded retry when a transient error occurs. */
  async #runHerdr(
    paneId: string,
    channelId: string,
    args: string[],
  ): Promise<{ ok: true; res: { code: number; out: string; err?: string } } | { ok: false; status: "gone" | "unknown"; reason: string }> {
    let attempt = 0;
    const cmdEffect = Effect.tryPromise({
      try: async () => {
        attempt++;
        const res = await this.d.herdr(args);
        if (res.code !== 0) {
          const health = classifyHerdrHealth(res);
          if (health === "unknown") {
            const detail = herdrErrorText(res).slice(0, 160);
            throw new HerdrError({
              message: `herdr ${args.slice(0, 2).join(" ")} failed (code ${res.code}${detail ? `: ${detail}` : ""})`,
              tab: paneId,
              code: "TRANSIENT",
            });
          }
        }
        return res;
      },
      catch: (cause) => {
        if (cause instanceof HerdrError) return cause;
        return new HerdrError({
          message: cause instanceof Error ? cause.message : String(cause),
          tab: paneId,
          code: "TRANSIENT",
          cause,
        });
      },
    });

    const retried = withRetryEffect(cmdEffect, {
      times: this.#maxHealthRetries,
      baseDelayMs: this.#healthRetryBaseDelayMs,
      label: `jobqueue-herdr:${paneId}:${args[0] ?? "cmd"}`,
      while: (err) => {
        if (err.code !== "TRANSIENT") return false;
        this.#sendPaneEvent(
          paneId,
          channelId,
          attempt <= 1 ? { type: "HEALTH_ERROR", error: err.message } : { type: "HEALTH_RETRY" },
          { fn: "PaneJobQueue.#runHerdr", line: 530 },
        );
        return true;
      },
      hub: this.#hub,
    });

    try {
      const res = await runBotEffect(retried, this.#hub);
      const snap = this.#paneActors.get(paneId)?.getSnapshot();
      const inUnknownHealth = snap?.matches({ active: { deliveryLifecycle: "unknownHealth" } }) ?? false;
      const inPaneGone = snap?.matches({ active: { deliveryLifecycle: "paneGone" } }) ?? false;
      if ((attempt > 1 || inUnknownHealth || inPaneGone) && res.code === 0) {
        this.#sendPaneEvent(
          paneId,
          channelId,
          { type: inPaneGone ? "PANE_RECOVERED" : "HEALTH_RECOVERED" },
          { fn: "PaneJobQueue.#runHerdr", line: 540 },
        );
      }
      if (res.code !== 0) {
        return { ok: false, status: "gone", reason: herdrErrorText(res).slice(0, 160) || `herdr exited ${res.code}` };
      }
      return { ok: true, res };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      turboWarn(
        {
          file: FILE,
          line: 552,
          fn: "PaneJobQueue.#runHerdr",
          channelId,
          label: "jobqueue-herdr-transient",
        },
        "herdrTransient",
        { paneId, args: args.slice(0, 3), attempts: attempt, error: msg },
        undefined,
        this.#hub,
      );
      return { ok: false, status: "unknown", reason: `transient herdr error: ${msg}` };
    }
  }

  /** Idle check for one pane. Returns the session file when it is safe to send. */
  async #idle(
    paneId: string,
    channelId: string,
    allowFocused = false,
    stuckOk = false,
    stuckSize = -1,
  ): Promise<{ ok: true; sessionFile: string; forced?: boolean; stuck?: boolean } | { ok: false; reason: string; transient?: boolean; forced?: boolean; stuck?: boolean; size?: number }> {
    const agentCall = await this.#runHerdr(paneId, channelId, ["agent", "get", paneId]);
    if (!agentCall.ok) {
      return { ok: false, reason: agentCall.reason, transient: agentCall.status === "unknown" };
    }
    const rawAgent = agentCall.res.out;
    const st = agentState(rawAgent, paneId);
    let sessionFile: string;
    let staleWorking = false;
    if (st.ok) {
      sessionFile = st.sessionFile;
    } else {
      // Herdr's lifecycle hook can occasionally leave agent_status stuck on "working" after a canceled tool or
      // advisor turn. Never bypass "blocked" or invalid panes; only recover from stale "working" when OMP's own
      // session JSONL is idle AND its rendered status bar explicitly shows the idle glyph (󰵗) with an empty editor.
      const parsed = parseAgentPane(rawAgent, paneId);
      if (!parsed.ok || parsed.status !== "working") return st;
      sessionFile = parsed.sessionFile;
      staleWorking = true;
    }
    const listCall = await this.#runHerdr(paneId, channelId, ["pane", "list"]);
    if (!listCall.ok) {
      return { ok: false, reason: listCall.reason, transient: listCall.status === "unknown" };
    }
    const pf = paneFacts(listCall.res.out, paneId, sessionFile);
    if (!pf.ok) return pf;
    if (!allowFocused && pf.focused) return { ok: false, reason: "the pane is focused (the owner may type there)" };
    const tail = this.d.readTail(sessionFile);
    if (tail === null) return { ok: false, reason: "session unreadable" };
    const idle = sessionIdle(tail);
    // Card zero-idle-pickup: herdr reports the agent done/idle but the session tail still reads "turn in progress"
    // (an entry kind sessionIdle does not know, a lost final message). `stuck` reports that state; once it lasted
    // STUCK_TURN_MS (tick passes `stuckOk`) the queue trusts herdr; the editor box must still be empty. `forced` marks
    // this path for the log and the alert.
    const stuck = !idle.ok && st.ok && idle.reason === "turn in progress";
    // The session file must not have grown since the stuck state was first seen: herdr can say idle in a live turn.
    const size = stuck ? this.d.fileSize(sessionFile) : -1;
    const forced = stuck && stuckOk && size === stuckSize;
    if (!idle.ok && !forced) return stuck ? { ...idle, stuck, size } : staleWorking ? st : idle;
    const screenCall = await this.#runHerdr(paneId, channelId, ["agent", "read", paneId, "--source", "visible", "--lines", "6", "--ansi"]);
    if (!screenCall.ok) return { ok: false, reason: "input box unreadable", transient: screenCall.status === "unknown", ...(forced ? { forced } : {}) };
    if (staleWorking && !statusBarIdle(screenCall.res.out)) return st;
    const ed = editorEmpty(screenCall.res.out);
    if (!ed.ok) return forced ? { ...ed, forced } : ed;
    return { ok: true, sessionFile, ...(forced ? { forced } : {}) };
  }

  /**
   * Card pane-queue-respects-pause: tell the owner once per owner item that the pause holds it, and put the queued
   * note back after resume (the item then waits for the job's current step as before). Bot notices wait silently:
   * their notes keep their own text.
   */
  async #syncHeld(q: PaneQueue, ready: (it: QueuedItem) => boolean): Promise<void> {
    const hold = q.items.filter((x) => !x.bot && !ready(x) && !x.held);
    const release = q.items.filter((x) => ready(x) && x.held);
    if (!hold.length && !release.length) return;
    for (const it of hold) it.held = true;
    for (const it of release) delete it.held;
    this.#save();
    if (hold.length) {
      this.#log(`jobqueue ${q.paneId}: paused; holding ${hold.length} item(s)`);
      turboLog(
        { file: FILE, line: 625, fn: "PaneJobQueue.#syncHeld", channelId: q.channelId, label: "jobqueue-held" },
        "held",
        { paneId: q.paneId, heldCount: hold.length },
        undefined,
        this.#hub,
      );
    }
    if (release.length) {
      turboLog(
        { file: FILE, line: 634, fn: "PaneJobQueue.#syncHeld", channelId: q.channelId, label: "jobqueue-released" },
        "released",
        { paneId: q.paneId, releasedCount: release.length },
        undefined,
        this.#hub,
      );
    }
    for (const it of hold) if (it.noteId) await this.d.editNote(it.channelId, it.noteId, HELD_NOTE).catch(() => {});
    for (const it of release) if (it.noteId) await this.d.editNote(it.channelId, it.noteId, QUEUED_NOTE).catch(() => {});
  }

  /** Called by the mirror sync loop and right after owner add(). Coalesces overlapping calls into one follow-up pass. */
  async tick(): Promise<void> {
    if (this.#ticking) {
      this.#tickAgain = true;
      return;
    }
    this.#ticking = true;
    try {
      do {
        this.#tickAgain = false;
        for (const q of [...this.queues.values()]) {
          await this.#tickOne(q).catch((e) => {
            turboError(
              { file: FILE, line: 659, fn: "PaneJobQueue.tick", channelId: q.channelId, label: "jobqueue-tick-error" },
              "error",
              e,
              `tick failed for ${q.paneId}`,
              this.#hub,
            );
            this.#log(`jobqueue ${q.paneId}: ${(e as Error).message}`);
          });
        }
      } while (this.#tickAgain);
    } finally {
      this.#ticking = false;
    }
  }

  async #tickOne(q: PaneQueue): Promise<void> {
    // After delivery: confirm delivery within bounded 90s verification window (never block for 6h unconfirmed!).
    if (q.delivered) {
      const dl = q.delivered;
      const grown = this.d.fileSize(dl.sessionFile) > dl.size;
      const now = this.#now();
      if (grown && dl.verifiedAt === undefined) {
        dl.verifiedAt = now;
        this.#save();
        turboLog(
          {
            file: FILE,
            line: 685,
            fn: "PaneJobQueue.#tickOne",
            channelId: q.channelId,
            label: "jobqueue-delivery-confirmed",
          },
          "deliveryConfirmed",
          { paneId: q.paneId, elapsedMs: now - dl.at },
          undefined,
          this.#hub,
        );
      }

      const idleAfter = grown ? await this.#idle(q.paneId, q.channelId, true) : null;
      const done = Boolean(grown && idleAfter?.ok);
      const verifyTimedOut = !grown && dl.verifiedAt === undefined && now - dl.at >= this.#deliveryVerifyMs;
      const stale = (grown || dl.verifiedAt !== undefined) && now - dl.at > DELIVERY_TURN_STALE_MS;

      if (done) {
        const url = await this.d.latestAfter(q.channelId, dl.afterId);
        for (const n of dl.noteIds) {
          const head = dl.notes?.[n] ?? DELIVERED_NOTE;
          const noteChannel = dl.noteChannels?.[n] ?? q.channelId;
          await this.d.editNote(noteChannel, n, url ? `${head}: [reply](${url})` : head).catch(() => {});
        }
        delete q.delivered;
        this.#sendPaneEvent(q.paneId, q.channelId, { type: "DELIVERY_VERIFIED" }, { fn: "PaneJobQueue.#tickOne", line: 710 });
        turboLog(
          {
            file: FILE,
            line: 713,
            fn: "PaneJobQueue.#tickOne",
            channelId: q.channelId,
            label: "jobqueue-delivery-verified",
          },
          "deliveryVerified",
          { paneId: q.paneId, elapsedMs: now - dl.at, replyLinked: Boolean(url) },
          undefined,
          this.#hub,
        );
        this.#save();
      } else if (verifyTimedOut) {
        // Bounded 90s verification timeout: unblock head-of-line instead of waiting 6 hours!
        this.#sendPaneEvent(q.paneId, q.channelId, { type: "VERIFY_TIMEOUT_90S" }, { fn: "PaneJobQueue.#tickOne", line: 727 });
        const retryable: QueuedItem[] = [];
        const failedNoteIds = new Set<string>(dl.noteIds);

        if (this.#maxDeliveryRetries > 0 && dl.items?.length) {
          for (const it of dl.items) {
            const attempts = it.deliveryAttempts ?? 0;
            if (attempts < this.#maxDeliveryRetries) {
              retryable.push({ ...it, deliveryAttempts: attempts + 1 });
              if (it.noteId) failedNoteIds.delete(it.noteId);
            }
          }
        }

        delete q.delivered;
        if (retryable.length) {
          q.items = [...retryable, ...q.items];
        }
        this.#save();

        turboWarn(
          {
            file: FILE,
            line: 749,
            fn: "PaneJobQueue.#tickOne",
            channelId: q.channelId,
            label: "jobqueue-delivery-timeout",
          },
          "deliveryTimeout",
          {
            paneId: q.paneId,
            channelId: q.channelId,
            elapsedMs: now - dl.at,
            verifyMs: this.#deliveryVerifyMs,
            requeuedCount: retryable.length,
            failedNoteCount: failedNoteIds.size,
            pendingItems: q.items.length,
          },
          `delivery not confirmed within ${Math.round(this.#deliveryVerifyMs / 1000)}s for ${q.paneId}`,
          this.#hub,
        );
        this.#log(
          `jobqueue ${q.paneId}: delivery not confirmed within ${Math.round(this.#deliveryVerifyMs / 1000)}s` +
            (retryable.length ? `; re-queued ${retryable.length} item(s)` : "; marked failed to unblock queue"),
        );

        for (const it of retryable) {
          if (it.noteId) {
            await this.d.editNote(dl.noteChannels?.[it.noteId] ?? it.channelId, it.noteId, DELIVERY_REQUEUED_NOTE).catch(() => {});
          }
        }
        for (const n of failedNoteIds) {
          await this.d.editNote(dl.noteChannels?.[n] ?? q.channelId, n, DELIVERY_TIMEOUT_NOTE).catch(() => {});
        }
        this.#sendPaneEvent(q.paneId, q.channelId, { type: "FALLBACK_COMPLETE" }, { fn: "PaneJobQueue.#tickOne", line: 781 });
      } else {
        const health = stale ? "gone" : await this.#checkPaneHealth(q);
        if (stale || health === "gone") {
          for (const n of dl.noteIds) {
            const head = dl.notes?.[n] ?? DELIVERED_NOTE;
            await this.d.editNote(dl.noteChannels?.[n] ?? q.channelId, n, head).catch(() => {});
          }
          delete q.delivered;
          if (stale) {
            this.#sendPaneEvent(q.paneId, q.channelId, { type: "VERIFY_TIMEOUT_90S" }, { fn: "PaneJobQueue.#tickOne", line: 804 });
            this.#sendPaneEvent(q.paneId, q.channelId, { type: "FALLBACK_COMPLETE" }, { fn: "PaneJobQueue.#tickOne", line: 805 });
          } else {
            this.#sendPaneEvent(q.paneId, q.channelId, { type: "DELIVERY_VERIFIED" }, { fn: "PaneJobQueue.#tickOne", line: 807 });
          }
          this.#save();
          turboLog(
            {
              file: FILE,
              line: 793,
              fn: "PaneJobQueue.#tickOne",
              channelId: q.channelId,
              label: stale ? "jobqueue-delivery-stale" : "jobqueue-delivery-pane-gone",
            },
            "deliveryCleared",
            { paneId: q.paneId, stale, health },
            undefined,
            this.#hub,
          );
        }
      }
    }

    if (!q.items.length) {
      this.#waitReason.delete(q.paneId);
      this.#interrupts.delete(q.paneId);
      if (!q.delivered) {
        this.queues.delete(q.paneId);
        const actor = this.#paneActors.get(q.paneId);
        if (actor) {
          actor.stop();
          this.#paneActors.delete(q.paneId);
        }
      }
      this.#save();
      return;
    }

    // Card pane-queue-respects-pause (owner pick 2026-11-15): while work is paused, hold items queued before the pause
    // and bot notices (they would start the job again); deliver owner messages sent during the pause.
    const paused = this.d.paused?.(q.paneId) ?? false;
    // A message sent during an earlier pause is not live for a later one: the flag ends with its pause.
    if (!paused && q.items.some((x) => x.livePause)) {
      for (const it of q.items) delete it.livePause;
      this.#save();
    }

    const health = await this.#checkPaneHealth(q);
    if (health === "unknown") {
      // Transient herdr/network/CLI error: NEVER drop the queue or falsely runNormally while pane state is unknown!
      return;
    }
    const jobLive = health === "live";

    // A bot notice for an ended job only edits its note / posts the owner menu; it never starts a job.
    const ready = (it: QueuedItem) => !paused || Boolean(it.livePause) || (!jobLive && Boolean(it.bot));
    // For an ended job the run-now note replaces the held note at once, so no queued note in between.
    if (jobLive || paused) await this.#syncHeld(q, ready);

    if (!jobLive) {
      const items = q.items.filter(ready);
      if (!items.length) return;
      q.items = q.items.filter((x) => !items.includes(x));
      this.#save();
      this.#sendPaneEvent(q.paneId, q.channelId, { type: "ARCHIVE" }, { fn: "PaneJobQueue.#tickOne", line: 846 });
      this.#log(`jobqueue ${q.paneId}: job ended; ${items.length} message(s) run normally`);
      turboLog(
        {
          file: FILE,
          line: 850,
          fn: "PaneJobQueue.#tickOne",
          channelId: q.channelId,
          label: "jobqueue-job-ended",
        },
        "jobEnded",
        { paneId: q.paneId, count: items.length },
        undefined,
        this.#hub,
      );
      // A pause can start during the awaits below: owner items not sent during a pause go back to the queue then.
      const back: QueuedItem[] = [];
      for (const it of items) {
        // A bot notice is not an owner message: it is dropped, never run as a new owner turn.
        if (it.bot) {
          if (it.noteId) await this.d.editNote(it.channelId, it.noteId, BOT_ENDED_NOTE).catch(() => {});
          if (it.kind !== "picture") await this.d.botUndelivered?.(it).catch((e) => this.#log(`jobqueue bot notice: ${(e as Error).message}`));
          continue;
        }
        if (!it.livePause && (this.d.paused?.(q.paneId) ?? false)) {
          back.push(it);
          continue;
        }
        if (it.noteId) await this.d.editNote(it.channelId, it.noteId, "▶️ The job ended before delivery: running your message now.").catch(() => {});
        await this.d.runNormally(it).catch((e) => this.#log(`jobqueue run: ${(e as Error).message}`));
      }
      if (back.length) q.items = [...back, ...q.items];
      // add() may have queued new items during the awaits above.
      if (!q.delivered && !q.items.length && this.queues.get(q.paneId) === q) {
        this.#waitReason.delete(q.paneId);
        this.#promptFails.delete(q.paneId);
        this.#interrupts.delete(q.paneId);
        this.queues.delete(q.paneId);
        const actor = this.#paneActors.get(q.paneId);
        if (actor) {
          actor.stop();
          this.#paneActors.delete(q.paneId);
        }
      }
      this.#save();
      return;
    }

    const readyItems = q.items.filter(ready);
    if (q.delivered) {
      // Card job-channel-auto-steer: if a new owner follow-up arrived while a verified delivery is still running,
      // supersede the wait so the new follow-up can immediately pause, steer, and resume the active turn.
      const hasNewOwner = readyItems.some((it) => !it.bot);
      const prevVerified = q.delivered.verifiedAt !== undefined || this.d.fileSize(q.delivered.sessionFile) > q.delivered.size;
      if (!hasNewOwner || !prevVerified) return;
      const dl = q.delivered;
      for (const n of dl.noteIds) {
        const head = dl.notes?.[n] ?? DELIVERED_NOTE;
        const noteChannel = dl.noteChannels?.[n] ?? q.channelId;
        await this.d.editNote(noteChannel, n, head).catch(() => {});
      }
      this.#sendPaneEvent(q.paneId, q.channelId, { type: "DELIVERY_VERIFIED" }, { fn: "PaneJobQueue.#tickOne", line: 990 });
      delete q.delivered;
      this.#save();
    }
    if (!readyItems.length) return; // everything waits for resume: no pane checks needed
    // Owner 2026-11-21: explicit owner replies from Discord deliver to a focused pane once idle with an empty
    // editor box (two-way Discord <-> Herdr/Heeler); automated bot notices still wait until unfocused.
    const allowFocused = readyItems.some((it) => !it.bot);
    // Card zero-idle-pickup: an owner item may go to a pane that herdr has reported done/idle for STUCK_TURN_MS while
    // the session tail still reads "turn in progress" (#idle `stuckOk`). The clock starts when that state is first
    // seen, not when the item was queued: herdr can say idle for a moment inside a long turn (review finding).
    const hasOwner = readyItems.some((it) => !it.bot);
    const since = this.#stuckSince.get(q.paneId);
    const stuckMs = hasOwner && since !== undefined ? this.#now() - since.at : 0;
    const idle = await this.#idle(q.paneId, q.channelId, allowFocused, stuckMs >= STUCK_TURN_MS, since?.size ?? -1);
    if (idle.stuck || idle.forced) {
      // A growing session file restarts the clock: the turn is still writing.
      const size = !idle.ok && idle.size !== undefined ? idle.size : (since?.size ?? -1);
      if (since === undefined || since.size !== size) this.#stuckSince.set(q.paneId, { at: this.#now(), size });
    } else {
      this.#stuckSince.delete(q.paneId);
    }
    if (!idle.ok && idle.forced && stuckMs >= STUCK_ALERT_MS && !this.#stuckAlerted.has(q.paneId)) {
      this.#stuckAlerted.add(q.paneId);
      this.#log(`jobqueue ${q.paneId}: stuck owner item not delivered after ${Math.round(stuckMs / 60_000)} min (${idle.reason})`);
      await this.d.alert?.(`⚠️ Job queue: an owner message for pane ${q.paneId} (${channelMention(q.channelId)}) is stuck: herdr has said the agent is idle for ${Math.round(stuckMs / 60_000)} min, but the message still cannot be delivered (${idle.reason}).`)
        .catch((e) => this.#log(`jobqueue alert: ${(e as Error).message}`));
    }
    if (!idle.ok && !idle.stuck && !idle.forced) this.#stuckAlerted.delete(q.paneId);
    if (!idle.ok) {
      if (hasOwner && shouldAutoInterrupt(idle)) {
        const nowInt = this.#now();
        const prev = this.#interrupts.get(q.paneId);
        const canSend = !prev || (nowInt - prev.sentAt >= INTERRUPT_COOLDOWN_MS && prev.attempts < MAX_INTERRUPT_ATTEMPTS);
        if (canSend) {
          const screenCall = await this.#runHerdr(q.paneId, q.channelId, ["agent", "read", q.paneId, "--source", "visible", "--lines", "6", "--ansi"]);
          if (screenCall.ok && editorEmpty(screenCall.res.out).ok) {
            const attempts = (prev?.attempts ?? 0) + 1;
            this.#interrupts.set(q.paneId, { sentAt: nowInt, attempts });
            const esc = await this.d.herdr(["agent", "send-keys", q.paneId, "esc"]);
            this.#log(`jobqueue ${q.paneId}: auto-steer pause (Esc attempt ${attempts}/${MAX_INTERRUPT_ATTEMPTS}, code=${esc.code}, reason=${idle.reason})`);
            if (esc.code === 0) this.d.scheduleTick?.(1500);
          }
        }
      }
      if (this.#waitReason.get(q.paneId) !== idle.reason) {
        this.#waitReason.set(q.paneId, idle.reason);
        this.#log(`jobqueue ${q.paneId}: waiting (${idle.reason})`);
        turboLog(
          {
            file: FILE,
            line: 904,
            fn: "PaneJobQueue.#tickOne",
            channelId: q.channelId,
            label: "jobqueue-waiting",
          },
          "waiting",
          { paneId: q.paneId, reason: idle.reason, transient: Boolean(idle.transient), queuedCount: q.items.length },
          undefined,
          this.#hub,
        );
      }
      return;
    }
    this.#waitReason.delete(q.paneId);
    this.#stuckAlerted.delete(q.paneId);
    this.#stuckSince.delete(q.paneId);
    this.#interrupts.delete(q.paneId);
    if (idle.forced) this.#log(`jobqueue ${q.paneId}: safety net: herdr has reported idle for ${Math.round(stuckMs / 60_000)} min but the session reads "turn in progress"; delivering the owner item`);
    const items = q.items.filter(ready);
    if (!items.length) return;
    const size = this.d.fileSize(idle.sessionFile);
    // A pause that started during the checks above: decide again on the next tick.
    if (!paused && (this.d.paused?.(q.paneId) ?? false)) return;
    const priorFail = this.#promptFails.get(q.paneId);
    const nowPrompt = this.#now();
    if (priorFail && nowPrompt < priorFail.nextAt) return;
    const r = await this.d.herdr(["agent", "prompt", q.paneId, queuedPrompt(items)]);
    if (r.code !== 0) {
      const errOut = r.out.trim().slice(0, 160);
      const errStderr = (r.err ?? "").trim().slice(0, 240);
      const errDetail = herdrErrorText(r).slice(0, 240);
      const errSig = `${r.code}:${errDetail}`;
      const count = (priorFail?.count ?? 0) + 1;
      const backoffMs = Math.min(300_000, 30_000 * 2 ** Math.min(count - 1, 4));
      this.#promptFails.set(q.paneId, { count, nextAt: nowPrompt + backoffMs, lastErr: errSig });
      // Log on first failure or changed error signature only; avoid 15s ERROR spam loops.
      if (!priorFail || priorFail.lastErr !== errSig) {
        turboWarn(
          {
            file: FILE,
            line: 935,
            fn: "PaneJobQueue.#tickOne",
            channelId: q.channelId,
            label: "jobqueue-prompt-failed",
          },
          "promptFailed",
          { paneId: q.paneId, code: r.code, out: errOut, stderr: errStderr, attempt: count, backoffMs },
          undefined,
          this.#hub,
        );
        this.#log(`jobqueue ${q.paneId}: warn: herdr agent prompt returned code ${r.code}${errDetail ? `: ${errDetail}` : ""} (retry in ${Math.round(backoffMs / 1000)}s)`);
      }
      return;
    }
    this.#promptFails.delete(q.paneId);
    q.items = q.items.filter((x) => !items.includes(x));
    const noteIds = items.map((x) => x.noteId).filter((x): x is string => Boolean(x));
    const notes = Object.fromEntries(items.flatMap((x) => (x.noteId && x.note ? [[x.noteId, x.note]] : [])));
    const noteChannels = Object.fromEntries(items.flatMap((x) => (x.noteId ? [[x.noteId, x.channelId]] : [])));
    q.delivered = {
      noteIds,
      afterId: noteIds.at(-1) ?? items.at(-1)!.messageId,
      sessionFile: idle.sessionFile,
      size,
      at: this.#now(),
      items: items.map((x) => ({ ...x })),
      ...(Object.keys(notes).length ? { notes } : {}),
      ...(Object.keys(noteChannels).length ? { noteChannels } : {}),
    };
    this.#sendPaneEvent(
      q.paneId,
      q.channelId,
      { type: "DELIVER_PROMPT", promptId: q.delivered.afterId },
      { fn: "PaneJobQueue.#tickOne", line: 956 },
    );
    this.#sendPaneEvent(q.paneId, q.channelId, { type: "START_VERIFY" }, { fn: "PaneJobQueue.#tickOne", line: 961 });
    this.#save();
    const ownerItems = items.filter((x) => !x.bot);
    if (ownerItems.length) {
      this.d.onOwnerDelivered?.({
        paneId: q.paneId,
        channelId: q.channelId,
        messageIds: ownerItems.map((x) => x.messageId),
        afterId: q.delivered.afterId,
      });
    }
    this.#log(`jobqueue ${q.paneId}: delivered ${items.length} message(s)`);
    turboLog(
      {
        file: FILE,
        line: 966,
        fn: "PaneJobQueue.#tickOne",
        channelId: q.channelId,
        label: "jobqueue-delivered",
      },
      "delivered",
      { paneId: q.paneId, count: items.length, verifyMs: this.#deliveryVerifyMs, sessionSize: size },
      undefined,
      this.#hub,
    );
    for (const n of noteIds) {
      await this.d.editNote(noteChannels[n] ?? q.channelId, n, `${notes[n] ?? DELIVERED_NOTE} (waiting for its reply)`).catch(() => {});
    }
  }
}

/** Discord snowflake order: is id newer than afterId? (false for malformed ids) */
export function isAfter(id: string, afterId: string): boolean {
  try {
    return BigInt(id) > BigInt(afterId);
  } catch {
    return false;
  }
}
