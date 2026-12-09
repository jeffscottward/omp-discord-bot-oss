import { createActor, type ActorRefFrom } from "xstate";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { endEvent, jobTransition, type FinalJobState, type JobState } from "./jobstate.ts";
import { queueOrchestratorMachine } from "../machines/queue-orchestrator.machine.ts";

const FILE = "src/queue.ts";

export interface Job<R> {
  id: number;
  /** Session key (thread id / dm key). Jobs with the same key never run concurrently. */
  key: string;
  label: string;
  /** Numeric Discord channel or thread ID for clickable `<#channelId>` status links. */
  channelId?: string;
  /** First words of the owner's message, for the queue stack display. */
  preview?: string;
  /** Optional group with its own cap (JobQueue `groupLimits`), e.g. "stack" for FIRSTMATE router stacks. */
  group?: string;
  /**
   * Card pause-resume-emergency (owner 2026-11-07): a live owner message still starts while the maintenance pause
   * is on. The pause holds background and restored work only; a drain (bot restart) still holds every job.
   */
  bypassPause?: boolean;
  /**
   * Optional metadata registration callback invoked synchronously once the job gets its `id` and queue `position`,
   * BEFORE `onChange` fires. Prevents callers' `onChange` listeners from seeing missing `jobKeys` / metadata maps.
   */
  onRegistered?: (id: number, position: number) => void;
  run: () => Promise<R>;
  onStart?: () => void | Promise<void>;
  /** `state`: done, failed or stopped (src/jobstate.ts), the same value onSettled reports. */
  onDone: (result: R | undefined, error: unknown, state: FinalJobState) => void | Promise<void>;
  /** Optional cleanup hook invoked when a queued job is cancelled before starting. */
  onCancel?: () => void;
  enqueuedAt: number;
  startedAt?: number;
  /** Card sma-bot-lost-turns: the job's lifecycle state, moved only by jobTransition. */
  state: JobState;
}

export interface JobView {
  id: number;
  key: string;
  label: string;
  channelId?: string;
  preview?: string;
  since: number;
  state: JobState;
  /** Queued jobs only: true when the job may start during the maintenance pause. */
  bypassPause?: boolean;
}

export interface JobQueueOptions {
  startId?: number;
  now?: () => number;
  groupLimits?: Record<string, number>;
  paused?: () => boolean;
  /**
   * When true, coalesces and fires `onChange` on the microtask queue so synchronous metadata writes right after
   * `enqueue()` (such as `jobKeys.set(id, channelId)`) complete before `onChange` reads them.
   */
  deferOnChange?: boolean;
  /** Optional TurboLogHub instance for structured telemetry (defaults to global `turboHub`). */
  hub?: TurboLogHub;
}

type QueueActor = ActorRefFrom<typeof queueOrchestratorMachine>;

/**
 * FIFO queue: at most `max` concurrent jobs, at most one per key.
 * Slot-release barrier: a job holds its concurrency slot and per-key lock until `onDone` finishes (or throws),
 * so the next same-key job never starts before cleanup and Discord delivery complete.
 * Drain (plan P1): while a drain is active, no new job starts. Running jobs continue; queued jobs wait.
 * A drain has an end time, so a lost restart waiter cannot stop the queue for ever; kick() starts the
 * waiting jobs again after the drain ends.
 */
export class JobQueue<R> {
  private nextId: number;
  private readonly pending: Job<R>[] = [];
  private readonly running = new Map<number, Job<R>>();
  /** Jobs whose run ended but whose `onDone` barrier is still executing; they still hold their slot and key lock. */
  private readonly finishingJobs = new Map<number, Job<R>>();
  /** Canonical jobId -> key index updated before `onChange` fires so metadata lookups never miss a newly enqueued job. */
  private readonly jobKeysIndex = new Map<number, string>();
  /** Per-key XState v5 queueOrchestrator actors tracking `idle -> running -> finalizingOnDone -> idle`. */
  private readonly keyActors = new Map<string, QueueActor>();
  private drainUntil = 0;
  private drainSince = 0;
  private changeScheduled = false;
  /** Called after the waiting list changes (enqueue, cancel, start), e.g. to save it to disk. */
  onChange?: () => void;
  /** Called when a started job's run ended (before onDone), e.g. to close its thread and free its stack. */
  onSettled?: (job: JobView & { state: FinalJobState }, result: R | undefined, error: unknown) => void;
  /**
   * Called after onDone has run (or thrown), e.g. for the 📋 Master queue's finished rows: onDone decides whether a
   * failed run retries by itself, and such an attempt must not be written as a finished job.
   */
  onFinished?: (job: JobView & { state: FinalJobState }) => void;
  private readonly now: () => number;
  /** Max running jobs per group (jobs without a group, or with an unlisted group, only count against `max`). */
  groupLimits: Record<string, number>;
  /** Maintenance pause (src/maintpause.ts): while true only `bypassPause` jobs start; kick() starts the rest after it ends. */
  private readonly paused: () => boolean;
  private readonly deferOnChange: boolean;
  private readonly hub: TurboLogHub;

  constructor(private readonly max: number, opts: JobQueueOptions = {}) {
    this.nextId = Math.max(1, Math.floor(opts.startId ?? 1));
    this.now = opts.now ?? Date.now;
    this.groupLimits = opts.groupLimits ?? {};
    this.paused = opts.paused ?? (() => false);
    this.deferOnChange = opts.deferOnChange ?? false;
    this.hub = opts.hub ?? turboHub;
  }

  /** Number of active slots currently occupied (running + awaiting `onDone`). */
  activeSlots(): number {
    return this.running.size + this.finishingJobs.size;
  }

  /** Canonical key lookup for any active, finishing, or queued job id. */
  keyOf(id: number): string | undefined {
    return this.jobKeysIndex.get(id);
  }

  /** The id the next job gets (persisted so ids are not used again after a restart). */
  peekNextId(): number {
    return this.nextId;
  }

  private getOrCreateActor(key: string): QueueActor {
    let actor = this.keyActors.get(key);
    if (!actor) {
      const isDraining = this.draining();
      actor = createActor(queueOrchestratorMachine, { id: `queue:${key}`, input: {} });
      actor.start();
      if (isDraining) {
        actor.send({
          type: "DRAIN_START",
          ttlMs: Math.max(0, this.drainUntil - this.now()),
          expiresAt: this.drainUntil,
        });
      }
      this.keyActors.set(key, actor);
    }
    return actor;
  }

  private sendKeyEvent(
    key: string,
    event: Parameters<QueueActor["send"]>[0],
    meta: { fn: string; line: number; jobId?: number },
  ): void {
    const actor = this.getOrCreateActor(key);
    const prev = JSON.stringify(actor.getSnapshot().value);
    actor.send(event);
    const snap = actor.getSnapshot();
    const next = JSON.stringify(snap.value);
    turboState(
      {
        file: FILE,
        line: meta.line,
        fn: meta.fn,
        machineId: "queueOrchestrator",
        actorId: `queue:${key}`,
        prevState: prev,
        nextState: next,
        eventType: event.type,
        channelId: key,
        ...(meta.jobId !== undefined ? { jobId: String(meta.jobId) } : {}),
        stateContext: {
          running: this.running.size,
          finishing: this.finishingJobs.size,
          queued: this.pending.length,
          pendingOnDoneKey: snap.context.pendingOnDoneKey,
        },
      },
      this.hub,
    );
  }

  private cleanupActorIfIdle(key: string): void {
    const busy =
      [...this.running.values()].some((j) => j.key === key) ||
      [...this.finishingJobs.values()].some((j) => j.key === key) ||
      this.pending.some((j) => j.key === key);
    if (busy) return;
    const actor = this.keyActors.get(key);
    if (actor) {
      actor.stop();
      this.keyActors.delete(key);
    }
  }

  private notifyChange(reason: string, jobId?: number): void {
    if (!this.onChange) return;
    if (!this.deferOnChange) {
      try {
        this.onChange();
      } catch (e) {
        turboError(
          {
            file: FILE,
            line: 179,
            fn: "JobQueue.notifyChange",
            label: "queue-onChange-error",
            ...(jobId !== undefined ? { jobId: String(jobId) } : {}),
          },
          "error",
          e,
          `onChange failed (${reason})`,
          this.hub,
        );
      }
      return;
    }
    if (this.changeScheduled) return;
    this.changeScheduled = true;
    queueMicrotask(() => {
      this.changeScheduled = false;
      try {
        this.onChange?.();
      } catch (e) {
        turboError(
          {
            file: FILE,
            line: 201,
            fn: "JobQueue.notifyChange",
            label: "queue-onChange-error",
            ...(jobId !== undefined ? { jobId: String(jobId) } : {}),
          },
          "error",
          e,
          `deferred onChange failed (${reason})`,
          this.hub,
        );
      }
    });
  }

  /** Start or extend a drain for `ttlMs`. ttlMs <= 0 ends the drain at once. */
  drain(ttlMs: number): { draining: boolean; since: number; until: number } {
    const now = this.now();
    if (ttlMs <= 0) {
      this.drainUntil = 0;
      this.drainSince = 0;
      for (const key of this.keyActors.keys()) {
        this.sendKeyEvent(key, { type: "DRAIN_CLEAR" }, { fn: "JobQueue.drain", line: 224 });
      }
      this.pump();
    } else {
      if (!this.draining()) this.drainSince = now;
      this.drainUntil = now + ttlMs;
      for (const key of this.keyActors.keys()) {
        this.sendKeyEvent(
          key,
          { type: "DRAIN_START", ttlMs, expiresAt: this.drainUntil },
          { fn: "JobQueue.drain", line: 231 },
        );
      }
    }
    return { draining: this.draining(), since: this.drainSince, until: this.drainUntil };
  }

  private syncDrainExpiry(fn: string, line: number): void {
    if (this.drainUntil > 0 && this.drainUntil <= this.now()) {
      this.drainUntil = 0;
      this.drainSince = 0;
      for (const key of this.keyActors.keys()) {
        this.sendKeyEvent(key, { type: "DRAIN_EXPIRED" }, { fn, line });
      }
    }
  }

  draining(): boolean {
    this.syncDrainExpiry("JobQueue.draining", 255);
    return this.drainUntil > this.now();
  }

  drainInfo(): { draining: boolean; since: number; until: number } {
    const on = this.draining();
    return { draining: on, since: on ? this.drainSince : 0, until: on ? this.drainUntil : 0 };
  }

  /** Start waiting jobs if possible (call from a timer: a drain can end without an event). */
  kick(): void {
    this.pump();
  }

  enqueue(spec: Omit<Job<R>, "id" | "enqueuedAt" | "state">): { id: number; position: number } {
    const job: Job<R> = { ...spec, id: this.nextId++, enqueuedAt: this.now(), state: "queued" };
    this.jobKeysIndex.set(job.id, job.key);
    this.pending.push(job);
    this.sendKeyEvent(
      job.key,
      { type: "ENQUEUE", key: job.key, channelId: job.key, bypassPause: job.bypassPause },
      { fn: "JobQueue.enqueue", line: 263, jobId: job.id },
    );
    turboLog(
      {
        file: FILE,
        line: 268,
        fn: "JobQueue.enqueue",
        jobId: String(job.id),
        channelId: job.key,
        label: "queue-enqueue",
      },
      "enqueue",
      {
        jobId: job.id,
        key: job.key,
        label: job.label,
        running: this.running.size,
        finishing: this.finishingJobs.size,
        queued: this.pending.length,
      },
      `enqueue job ${job.id}`,
      this.hub,
    );

    const started = this.pump(false);
    const idx = this.pending.indexOf(job);
    const position = idx === -1 ? 0 : idx + 1;

    if (spec.onRegistered) {
      try {
        spec.onRegistered(job.id, position);
      } catch (e) {
        turboError(
          {
            file: FILE,
            line: 294,
            fn: "JobQueue.enqueue",
            jobId: String(job.id),
            channelId: job.key,
            label: "queue-onRegistered-error",
          },
          "error",
          e,
          `job ${job.id} onRegistered failed`,
          this.hub,
        );
      }
      // Metadata is registered first; emit one onChange notification after queue placement and registration.
      this.notifyChange("enqueue", job.id);
    } else {
      // Preserve synchronous start + enqueue change notifications when callers do not use onRegistered/deferOnChange.
      if (started) this.notifyChange("start", job.id);
      this.notifyChange("enqueue", job.id);
    }

    return { id: job.id, position };
  }

  /** Remove a job that has not started yet. True if it was waiting. */
  cancel(id: number): boolean {
    const i = this.pending.findIndex((j) => j.id === id);
    if (i === -1) return false;
    const [removed] = this.pending.splice(i, 1); // the job is "stopped" (jobTransition cancel); StackRouter.sync reports it
    this.jobKeysIndex.delete(id);
    if (removed) {
      const hasActiveSameKey =
        [...this.running.values()].some((j) => j.key === removed.key) ||
        [...this.finishingJobs.values()].some((j) => j.key === removed.key);
      if (!hasActiveSameKey) {
        this.sendKeyEvent(removed.key, { type: "JOB_CANCELLED", key: removed.key }, { fn: "JobQueue.cancel", line: 363, jobId: id });
      }
      turboLog(
        {
          file: FILE,
          line: 327,
          fn: "JobQueue.cancel",
          jobId: String(id),
          channelId: removed.key,
          label: "queue-cancel",
        },
        "cancel",
        {
          jobId: id,
          key: removed.key,
          running: this.running.size,
          finishing: this.finishingJobs.size,
          queued: this.pending.length,
        },
        `cancel job ${id}`,
        this.hub,
      );
      if (removed.onCancel) {
        try {
          removed.onCancel();
        } catch (err) {
          turboError(
            {
              file: FILE,
              line: 363,
              fn: "JobQueue.cancel",
              jobId: String(id),
              channelId: removed.key,
              label: "queue-onCancel-error",
            },
            "error",
            err,
            `job ${id} onCancel failed`,
            this.hub,
          );
        }
      }
      this.cleanupActorIfIdle(removed.key);
    }
    this.notifyChange("cancel", id);
    return true;
  }

  status(): { running: JobView[]; queued: JobView[]; max: number; finishing: number } {
    return {
      max: this.max,
      finishing: this.finishingJobs.size,
      running: [...this.running.values()].map((j) => ({
        id: j.id,
        key: j.key,
        label: j.label,
        ...(j.channelId ? { channelId: j.channelId } : {}),
        preview: j.preview,
        since: j.startedAt!,
        state: j.state,
      })),
      queued: this.pending.map((j) => ({
        id: j.id,
        key: j.key,
        label: j.label,
        ...(j.channelId ? { channelId: j.channelId } : {}),
        preview: j.preview,
        since: j.enqueuedAt,
        state: j.state,
        ...(j.bypassPause ? { bypassPause: true } : {}),
      })),
    };
  }

  private pump(emitChange = true): boolean {
    if (this.draining()) {
      if (this.pending.length > 0) {
        const first = this.pending[0]!;
        turboLog(
          {
            file: FILE,
            line: 377,
            fn: "JobQueue.pump",
            jobId: String(first.id),
            channelId: first.key,
            label: "queue-slot-wait",
          },
          "slotWait",
          {
            jobId: first.id,
            key: first.key,
            reason: "draining",
            running: this.running.size,
            finishing: this.finishingJobs.size,
            queued: this.pending.length,
          },
          "pump waiting: draining",
          this.hub,
        );
      }
      return false;
    }
    const paused = this.paused();
    let started = false;
    let startedCount = 0;

    // Active slots include both actively running jobs AND jobs still inside their onDone barrier.
    while (this.running.size + this.finishingJobs.size < this.max) {
      const busy = new Set([
        ...[...this.running.values()].map((j) => j.key),
        ...[...this.finishingJobs.values()].map((j) => j.key),
      ]);
      const inGroup = new Map<string, number>();
      for (const j of this.running.values()) {
        if (j.group) inGroup.set(j.group, (inGroup.get(j.group) ?? 0) + 1);
      }
      for (const j of this.finishingJobs.values()) {
        if (j.group) inGroup.set(j.group, (inGroup.get(j.group) ?? 0) + 1);
      }
      const full = (g?: string) => g !== undefined && this.groupLimits[g] !== undefined && (inGroup.get(g) ?? 0) >= this.groupLimits[g]!;
      const idx = this.pending.findIndex((j) => (!paused || j.bypassPause) && !busy.has(j.key) && !full(j.group));
      if (idx === -1) break;
      const [job] = this.pending.splice(idx, 1);
      this.start(job!);
      started = true;
      startedCount++;
    }

    if (this.pending.length > 0) {
      const waiting = this.pending[0]!;
      const active = this.running.size + this.finishingJobs.size;
      const keyFinalizing = [...this.finishingJobs.values()].some((j) => j.key === waiting.key);
      const keyRunning = [...this.running.values()].some((j) => j.key === waiting.key);
      const reason =
        active >= this.max
          ? this.finishingJobs.size > 0
            ? "max-slots-awaiting-onDone"
            : "max-slots"
          : keyFinalizing
            ? "same-key-awaiting-onDone"
            : keyRunning
              ? "same-key-running"
              : paused && !waiting.bypassPause
                ? "maintenance-paused"
                : "group-limit";
      turboLog(
        {
          file: FILE,
          line: 438,
          fn: "JobQueue.pump",
          jobId: String(waiting.id),
          channelId: waiting.key,
          label: "queue-slot-wait",
        },
        "slotWait",
        {
          jobId: waiting.id,
          key: waiting.key,
          reason,
          running: this.running.size,
          finishing: this.finishingJobs.size,
          queued: this.pending.length,
        },
        `slot wait (${reason})`,
        this.hub,
      );
    }

    if (started) {
      turboLog(
        {
          file: FILE,
          line: 459,
          fn: "JobQueue.pump",
          label: "queue-pump",
        },
        "pump",
        {
          startedCount,
          running: this.running.size,
          finishing: this.finishingJobs.size,
          queued: this.pending.length,
        },
        `pump started ${startedCount} job(s)`,
        this.hub,
      );
      if (emitChange) this.notifyChange("pump");
    }
    return started;
  }

  private start(job: Job<R>): void {
    job.startedAt = this.now();
    job.state = jobTransition(job.state, { type: "start" });
    this.running.set(job.id, job);
    this.sendKeyEvent(
      job.key,
      { type: "START_NEXT", key: job.key, channelId: job.key, bypassPause: job.bypassPause },
      { fn: "JobQueue.start", line: 486, jobId: job.id },
    );
    turboLog(
      {
        file: FILE,
        line: 491,
        fn: "JobQueue.start",
        jobId: String(job.id),
        channelId: job.key,
        label: "queue-start",
      },
      "start",
      {
        jobId: job.id,
        key: job.key,
        label: job.label,
        running: this.running.size,
        finishing: this.finishingJobs.size,
        queued: this.pending.length,
      },
      `start job ${job.id}`,
      this.hub,
    );

    void (async () => {
      let result: R | undefined;
      let error: unknown;
      // Let enqueue() return first: callers' onStart/onDone use the id it returns
      // (a job that starts at once would otherwise read it before it exists).
      await Promise.resolve();
      try {
        await job.onStart?.();
        result = await job.run();
      } catch (e) {
        error = e;
      }

      // Move from running -> finishingJobs: status().running reflects only active runs,
      // while finishingJobs keeps the concurrency slot AND per-key lock held until onDone completes!
      this.running.delete(job.id);
      this.finishingJobs.set(job.id, job);
      job.state = jobTransition(job.state, endEvent(result, error));
      const final = job.state as FinalJobState;
      this.sendKeyEvent(
        job.key,
        { type: "JOB_RUN_FINISHED", key: job.key },
        { fn: "JobQueue.start", line: 531, jobId: job.id },
      );

      try {
        this.onSettled?.(
          { id: job.id, key: job.key, label: job.label, preview: job.preview, since: job.startedAt!, state: final },
          result,
          error,
        );
      } catch (e) {
        turboWarn(
          {
            file: FILE,
            line: 544,
            fn: "JobQueue.start",
            jobId: String(job.id),
            channelId: job.key,
            label: "queue-onSettled-error",
          },
          "error",
          e,
          `job ${job.id} onSettled failed`,
          this.hub,
        );
        console.error(`job ${job.id} onSettled failed: ${(e as Error).message}`);
      }

      // Await onDone BEFORE releasing the slot/key lock and pumping the next same-key job.
      // Wrapped in try/catch/finally so an onDone throw can NEVER leak a slot or wedge a key.
      let onDoneFailed = false;
      try {
        await job.onDone(result, error, final);
      } catch (e) {
        onDoneFailed = true;
        turboError(
          {
            file: FILE,
            line: 568,
            fn: "JobQueue.start",
            jobId: String(job.id),
            channelId: job.key,
            label: "queue-onDone-error",
          },
          "error",
          e,
          `job ${job.id} onDone failed`,
          this.hub,
        );
        console.error(`job ${job.id} onDone failed: ${(e as Error).message}`);
      } finally {
        this.finishingJobs.delete(job.id);
        this.jobKeysIndex.delete(job.id);
      }

      this.sendKeyEvent(
        job.key,
        { type: "ON_DONE_COMPLETE", key: job.key },
        { fn: "JobQueue.start", line: 589, jobId: job.id },
      );
      turboLog(
        {
          file: FILE,
          line: 594,
          fn: "JobQueue.start",
          jobId: String(job.id),
          channelId: job.key,
          label: "queue-done",
        },
        "done",
        {
          jobId: job.id,
          key: job.key,
          state: final,
          onDoneFailed,
          running: this.running.size,
          finishing: this.finishingJobs.size,
          queued: this.pending.length,
        },
        `job ${job.id} done (${final})`,
        this.hub,
      );

      try {
        this.onFinished?.({
          id: job.id,
          key: job.key,
          label: job.label,
          preview: job.preview,
          since: job.startedAt!,
          state: final,
        });
      } catch (e) {
        turboWarn(
          {
            file: FILE,
            line: 622,
            fn: "JobQueue.start",
            jobId: String(job.id),
            channelId: job.key,
            label: "queue-onFinished-error",
          },
          "error",
          e,
          `job ${job.id} onFinished failed`,
          this.hub,
        );
        console.error(`job ${job.id} onFinished failed: ${(e as Error).message}`);
      }

      // Slot and per-key lock are now released; pump any waiting job (including same-key followers).
      this.pump();
      this.cleanupActorIfIdle(job.key);
    })();
  }
}

/** Board/master-queue preview of a job: its first 6 words (max 60 chars), or "attachment" for a message without text. */
export function jobPreview(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  const words = t ? t.split(" ") : [];
  return words.length ? `${words.slice(0, 6).join(" ").slice(0, 60)}${words.length > 6 ? "…" : ""}` : "attachment";
}
