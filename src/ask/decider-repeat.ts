/**
 * Sliding-window repeat tracker for auto-decided questions (escalates to owner after repeated picks).
 *
 * Extracted from `src/decider.ts`. Preserves `file: "src/decider.ts"` turboLog tags.
 */
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { atomicWriteJsonEffect, readJsonSafeEffect } from "../core/effect-runtime.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import type { AskQuestion } from "./ask.ts";
import { questionKey } from "./decider-format.ts";

const FILE = "src/decider.ts";

/** Default number of repeats in 24 h before auto-decide escalates to a real owner menu. */
export const DEFAULT_MAX_AUTO_REPEATS = 2;
/** Sliding repeat window for auto-decide repeat detection (24 h). */
export const AUTO_REPEAT_WINDOW_MS = 24 * 3_600_000;
/** Hard cap on tracked repeat keys to keep memory and disk bounded. */
export const AUTO_REPEAT_MAX_ENTRIES = 1000;

export interface AutoRepeatDecision {
  repeatCount: number;
  maxRepeats: number;
  repeated: boolean;
  escalate: boolean;
  reason: "first_seen" | "repeat_warned" | "auto_decide_repeat_loop";
  key: string;
}

interface TrackedRepeatEntry {
  count: number;
  firstAt: number;
  lastAt: number;
}

export interface AutoDecideRepeatTrackerOptions {
  /** Optional JSON file path for durable persistence across bot restarts. */
  file?: string;
  /** Repeat window in ms (default 24 h). */
  windowMs?: number;
  /** Maximum number of tracked keys kept in memory/disk (default 1000). */
  maxEntries?: number;
  /** Repeat threshold that triggers escalation to owner (default 2). */
  maxRepeats?: number;
  /** Optional TurboLogHub for telemetry. */
  hub?: TurboLogHub;
}

/**
 * Bounded tracker for auto-decide repeat loops keyed by `(channelId, cardKey, questionKey)`.
 * Breaks the live 24 h silent repeat loop ("repeat of an auto pick ...; no new turn") by
 * counting repeats and returning an explicit escalation decision once `repeatCount >= maxRepeats`.
 */
export class AutoDecideRepeatTracker {
  private readonly entries = new Map<string, TrackedRepeatEntry>();
  private readonly file: string | null;
  private readonly windowMs: number;
  private readonly maxEntries: number;
  private readonly defaultMaxRepeats: number;
  private readonly hub: TurboLogHub;

  constructor(opts: AutoDecideRepeatTrackerOptions = {}) {
    this.file = opts.file ?? null;
    this.windowMs = Math.max(1, opts.windowMs ?? AUTO_REPEAT_WINDOW_MS);
    this.maxEntries = Math.max(1, opts.maxEntries ?? AUTO_REPEAT_MAX_ENTRIES);
    this.defaultMaxRepeats = Math.max(1, opts.maxRepeats ?? DEFAULT_MAX_AUTO_REPEATS);
    this.hub = opts.hub ?? turboHub;
    if (this.file) this.load();
  }

  private load(): void {
    if (!this.file) return;
    const loadExit = Effect.runSyncExit(
      readJsonSafeEffect<Record<string, TrackedRepeatEntry>>(
        this.file,
        (raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("repeat tracker root must be an object");
          return raw as Record<string, TrackedRepeatEntry>;
        },
        { backupCorrupt: true, label: "decider:repeat-tracker", hub: this.hub },
      ),
    );
    if (Exit.isSuccess(loadExit)) {
      for (const [k, v] of Object.entries(loadExit.value)) {
        if (v && typeof v.count === "number" && typeof v.lastAt === "number") {
          this.entries.set(k, { count: v.count, firstAt: typeof v.firstAt === "number" ? v.firstAt : v.lastAt, lastAt: v.lastAt });
        }
      }
    } else {
      const err = Cause.squash(loadExit.cause) as { code?: string };
      if (err?.code !== "ENOENT") {
        turboError({ file: FILE, line: 196, fn: "AutoDecideRepeatTracker.load", label: "decider-repeat-load-failed" }, "error", err, undefined, this.hub);
      }
    }
  }

  private save(): void {
    if (!this.file) return;
    const writeExit = Effect.runSyncExit(
      atomicWriteJsonEffect(this.file, Object.fromEntries(this.entries.entries()), { mode: 0o600, pretty: false, hub: this.hub }),
    );
    if (Exit.isFailure(writeExit)) {
      turboError(
        { file: FILE, line: 207, fn: "AutoDecideRepeatTracker.save", label: "decider-repeat-save-failed" },
        "error",
        Cause.squash(writeExit.cause),
        undefined,
        this.hub,
      );
    }
  }

  private prune(now: number): void {
    for (const [k, v] of this.entries) {
      if (now - v.lastAt > this.windowMs) this.entries.delete(k);
    }
    if (this.entries.size > this.maxEntries) {
      const ordered = [...this.entries.entries()].sort((a, b) => a[1].lastAt - b[1].lastAt);
      const dropCount = this.entries.size - this.maxEntries;
      for (let i = 0; i < dropCount; i++) this.entries.delete(ordered[i]![0]);
    }
  }

  private makeKey(channelId: string, question: string, cardKey?: string): string {
    return `${channelId}::${cardKey?.trim() || "*"}::${questionKey(question)}`;
  }

  /** Non-mutating check of the current repeat count for `(channelId, cardKey, question)`. */
  count(channelId: string, question: string, cardKey?: string, now = Date.now()): number {
    const key = this.makeKey(channelId, question, cardKey);
    const entry = this.entries.get(key);
    if (!entry || now - entry.lastAt > this.windowMs) return 0;
    return Math.max(0, entry.count - 1);
  }

  /** Non-mutating preview of the repeat decision for the next evaluation of `(channelId, cardKey, question)`. */
  peek(opts: {
    channelId: string;
    question: string;
    cardKey?: string;
    now?: number;
    maxRepeats?: number;
  }): AutoRepeatDecision {
    const now = opts.now ?? Date.now();
    const maxRepeats = Math.max(1, opts.maxRepeats ?? this.defaultMaxRepeats);
    const key = this.makeKey(opts.channelId, opts.question, opts.cardKey);
    const prev = this.entries.get(key);
    const activePrev = prev && now - prev.lastAt <= this.windowMs ? prev : undefined;
    const nextCount = activePrev ? activePrev.count + 1 : 1;
    const repeatCount = Math.max(0, nextCount - 1);
    const repeated = repeatCount >= 1;
    const escalate = repeatCount >= maxRepeats;
    const reason: AutoRepeatDecision["reason"] = escalate
      ? "auto_decide_repeat_loop"
      : repeated
        ? "repeat_warned"
        : "first_seen";
    return { repeatCount, maxRepeats, repeated, escalate, reason, key };
  }

  /** Record an auto-decide evaluation and decide whether to warn or escalate to the owner. */
  record(opts: {
    channelId: string;
    question: string;
    cardKey?: string;
    now?: number;
    maxRepeats?: number;
  }): AutoRepeatDecision {
    const now = opts.now ?? Date.now();
    const maxRepeats = Math.max(1, opts.maxRepeats ?? this.defaultMaxRepeats);
    this.prune(now);
    const key = this.makeKey(opts.channelId, opts.question, opts.cardKey);
    const prev = this.entries.get(key);
    const nextCount = prev ? prev.count + 1 : 1;
    this.entries.set(key, { count: nextCount, firstAt: prev?.firstAt ?? now, lastAt: now });
    this.prune(now);
    this.save();

    const repeatCount = Math.max(0, nextCount - 1);
    const repeated = repeatCount >= 1;
    const escalate = repeatCount >= maxRepeats;
    const reason: AutoRepeatDecision["reason"] = escalate
      ? "auto_decide_repeat_loop"
      : repeated
        ? "repeat_warned"
        : "first_seen";

    if (escalate) {
      turboWarn(
        { file: FILE, line: 263, fn: "AutoDecideRepeatTracker.record", channelId: opts.channelId, cardId: opts.cardKey, label: "auto-decide-repeat-escalate" },
        "repeatEscalate",
        { key, repeatCount, maxRepeats, reason },
        `auto-decide repeat loop (${repeatCount}/${maxRepeats}); escalating to owner`,
        this.hub,
      );
      turboState(
        {
          file: FILE,
          line: 271,
          fn: "AutoDecideRepeatTracker.record",
          machineId: "askApproval",
          actorId: `decider:${opts.channelId}`,
          channelId: opts.channelId,
          cardId: opts.cardKey,
          prevState: "repeatWarned",
          nextState: "awaitingOwner",
          eventType: "WARNED_ESCALATE_OWNER",
          stateContext: { repeatCount, maxRepeats, reason },
        },
        this.hub,
      );
    } else if (repeated) {
      turboWarn(
        { file: FILE, line: 287, fn: "AutoDecideRepeatTracker.record", channelId: opts.channelId, cardId: opts.cardKey, label: "auto-decide-repeat-detected" },
        "repeatDetected",
        { key, repeatCount, maxRepeats, reason },
        `auto-decide repeat detected (${repeatCount}/${maxRepeats})`,
        this.hub,
      );
      turboState(
        {
          file: FILE,
          line: 295,
          fn: "AutoDecideRepeatTracker.record",
          machineId: "askApproval",
          actorId: `decider:${opts.channelId}`,
          channelId: opts.channelId,
          cardId: opts.cardKey,
          prevState: "evaluating",
          nextState: "repeatWarned",
          eventType: "AUTO_DECIDE_REPEAT_WARN",
          stateContext: { repeatCount, maxRepeats, reason },
        },
        this.hub,
      );
    }

    return { repeatCount, maxRepeats, repeated, escalate, reason, key };
  }

  /** Clear tracked repeat count for a specific key or all keys in a channel. */
  reset(channelId: string, question?: string, cardKey?: string): void {
    if (question !== undefined) {
      this.entries.delete(this.makeKey(channelId, question, cardKey));
    } else {
      const prefix = `${channelId}::`;
      for (const k of this.entries.keys()) {
        if (k.startsWith(prefix)) this.entries.delete(k);
      }
    }
    this.save();
  }

  size(): number {
    return this.entries.size;
  }
}

/** Shared bounded in-memory repeat tracker for callers that do not supply a dedicated persisted instance. */
export const defaultAutoRepeatTracker = new AutoDecideRepeatTracker();

/**
 * Evaluates a repeat auto-pick using either a tracker or an explicit prior repeat count.
 * Returns `{ escalate: true, reason: "auto_decide_repeat_loop", repeatCount }` once the repeat threshold is reached.
 */
export function evaluateAutoPickRepeat(opts: {
  channelId: string;
  question: string;
  cardKey?: string;
  priorCount?: number;
  tracker?: AutoDecideRepeatTracker;
  maxRepeats?: number;
  now?: number;
  hub?: TurboLogHub;
}): AutoRepeatDecision {
  if (opts.tracker) {
    return opts.tracker.record({
      channelId: opts.channelId,
      question: opts.question,
      cardKey: opts.cardKey,
      now: opts.now,
      maxRepeats: opts.maxRepeats,
    });
  }
  const hub = opts.hub ?? turboHub;
  const maxRepeats = Math.max(1, opts.maxRepeats ?? DEFAULT_MAX_AUTO_REPEATS);
  const repeatCount = Math.max(0, Math.floor(opts.priorCount ?? 0));
  const repeated = repeatCount >= 1;
  const escalate = repeatCount >= maxRepeats;
  const reason: AutoRepeatDecision["reason"] = escalate
    ? "auto_decide_repeat_loop"
    : repeated
      ? "repeat_warned"
      : "first_seen";
  const key = `${opts.channelId}::${opts.cardKey?.trim() || "*"}::${questionKey(opts.question)}`;

  if (escalate) {
    turboWarn(
      { file: FILE, line: 368, fn: "evaluateAutoPickRepeat", channelId: opts.channelId, cardId: opts.cardKey, label: "auto-decide-repeat-escalate" },
      "repeatEscalate",
      { key, repeatCount, maxRepeats, reason },
      `auto-decide repeat loop (${repeatCount}/${maxRepeats}); escalating to owner`,
      hub,
    );
    turboState(
      {
        file: FILE,
        line: 376,
        fn: "evaluateAutoPickRepeat",
        machineId: "askApproval",
        actorId: `decider:${opts.channelId}`,
        channelId: opts.channelId,
        cardId: opts.cardKey,
        prevState: "repeatWarned",
        nextState: "awaitingOwner",
        eventType: "AUTO_DECIDE_ESCALATE",
        stateContext: { repeatCount, maxRepeats, reason },
      },
      hub,
    );
  } else if (repeated) {
    turboWarn(
      { file: FILE, line: 392, fn: "evaluateAutoPickRepeat", channelId: opts.channelId, cardId: opts.cardKey, label: "auto-decide-repeat-detected" },
      "repeatDetected",
      { key, repeatCount, maxRepeats, reason },
      undefined,
      hub,
    );
  }
  return { repeatCount, maxRepeats, repeated, escalate, reason, key };
}

