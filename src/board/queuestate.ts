/**
 * Plan P1: the job queue survives a bot restart. Each owner job is saved as the Discord message that
 * asked for it (channel id + message id) plus the text to run. At start the bridge fetches each message
 * again and queues it in the same order. File: <state dir>/queue.json, mode 0600, atomic write (tmp + rename).
 * Card sma-bot-lost-turns (2026-11-03): RUNNING jobs are saved too (typed turns, ask-answer turns, voice turns),
 * with `running: true`. After a restart a running job runs again ONCE with a visible note; a job whose run
 * already ended is no longer in the file, so it never runs again.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { JobState } from "../jobs/jobstate.ts";

export { SavedMap } from "./savedmap.ts";

export interface SavedJob {
  /** Job id before the restart (only for logs and order). */
  id: number;
  channelId: string;
  messageId: string;
  authorId: string;
  /** The text the run uses (voice already transcribed). */
  text: string;
  fromVoice?: boolean;
  attachments?: { name: string; url: string }[];
  /** The "⏳ Queued." note with the old Cancel button; deleted after the restart. */
  noteId?: string;
  enqueuedAt: number;
  /** The job was RUNNING (not waiting) when the state was saved. */
  running?: boolean;
  /** How many restarts this job has already been run again after. */
  restarts?: number;
  /**
   * Card autogrind-dup-of-bot-run: which tracker cards the run works on. kit/bin/mc_botruns.py reads these fields,
   * so mc-spawn, mc-autogrind, mc-autoclear and mc-stallheal count the run as the live job of its cards.
   */
  /** The run's OMP_GATE_RUN; `mc` writes it as `by: run:<id>`. */
  runId?: string;
  /** Cards that the owner message answers. */
  cards?: string[];
  /** The rig job pane whose mirrored channel the run works in. */
  pane?: string;
  /** When the run started (epoch ms). */
  startedAt?: number;
  /** When the owner turn arrived (OwnerTurnState). */
  since?: number;
  /** All runs of the owner turn (OwnerTurnState): a start that one of them asked for is not held by the next one. */
  runIds?: string[];
  /** The job is the automatic retry of a failed run: it counts for its cards also while it waits. */
  retry?: boolean;
  /** Only in QueueState.retries: when the failed run starts again by itself. */
  until?: number;
}

/**
 * One owner turn: the cards its message answers, the time it arrived, and the runs it started. `since` tells whether a
 * job that mc-spawn started for a card came after the turn. A retry, a time-limit continue, ▶️ Resume, a restored job and
 * a message that waited for a job pane are the same turn again, so they carry it (`HandleTurnInput.turn`).
 */
export interface OwnerTurnState {
  cards: string[];
  since: number;
  runIds: string[];
}
type TurnParts = { cards?: readonly (string | undefined)[]; since?: number; runIds?: readonly string[] };

/**
 * The latest owner turn per message (newest 500 messages). Only the first turn of a message finds its cards: the answer
 * has moved them on by then. So a later turn on the message (🔙 Undo, ↩️ Reverse) keeps the cards.
 */
export class TurnCards {
  private readonly byMessage = new Map<string, OwnerTurnState>();
  constructor(private readonly max = 500) {}

  /**
   * The turn of a run on this message. `turn`: the run goes on with that turn, also when the message had another turn
   * since. `sameTurn`: it goes on with what is known about the message (a copy got its cards before its run). Else it is a
   * new turn: it keeps the cards, but not the earlier turn's runs and time.
   */
  begin(messageId: string, o: { turn?: TurnParts; sameTurn?: boolean; cards?: TurnParts["cards"] }, now = Date.now()): OwnerTurnState {
    const known = this.byMessage.get(messageId);
    return this.extend(messageId, o.turn ?? (o.sameTurn ? known : { cards: known?.cards }), { cards: o.cards }, now);
  }

  /** `turn` with more cards or runs; from now on the latest turn of the message. */
  extend(messageId: string, turn: TurnParts | undefined, more: TurnParts, now = Date.now()): OwnerTurnState {
    const next: OwnerTurnState = {
      cards: [...new Set([...(turn?.cards ?? []), ...(more.cards ?? [])].filter((c): c is string => typeof c === "string" && c !== ""))],
      since: Math.min(turn?.since ?? now, more.since ?? now),
      runIds: [...new Set([...(turn?.runIds ?? []), ...(more.runIds ?? [])])],
    };
    this.byMessage.delete(messageId);
    this.byMessage.set(messageId, next);
    while (this.byMessage.size > this.max) this.byMessage.delete(this.byMessage.keys().next().value!);
    return next;
  }

  /** Add cards to the latest turn of a message, before a run starts on it. */
  add(messageId: string, more: TurnParts, now = Date.now()): OwnerTurnState {
    return this.extend(messageId, this.byMessage.get(messageId), more, now);
  }

  /** The latest turn of a message. */
  latest(messageId: string): OwnerTurnState | undefined {
    return this.byMessage.get(messageId);
  }
}

/**
 * ↩️ Wrong stack: the turn that the moved message goes on with, for a job that was stopped, failed or still waits. The
 * job can then not start again in the old stack: its ▶️ Resume and its retry (timer and button) are taken away. A
 * waiting retry or restored job stays one, so it counts for its cards while it waits. A finished message has none of
 * them: it starts a new turn.
 */
export function takeMovedRun<R extends { turn?: OwnerTurnState; retryOf?: number }>(
  jobId: number | undefined,
  d: { stopped: Map<string, { turn?: OwnerTurnState }>; retries: Map<string, R>; saved: Pick<SavedQueue, "get"> },
): { run: { turn?: Partial<OwnerTurnState>; retryOf?: number; retry?: boolean; restarts?: number }; failed?: R } {
  if (jobId === undefined) return { run: {} };
  const key = String(jobId);
  const stopped = d.stopped.get(key);
  const retry = d.retries.get(key);
  d.stopped.delete(key);
  d.retries.delete(key);
  const waiting = d.saved.get(jobId);
  return { run: { turn: stopped?.turn ?? retry?.turn ?? waiting, retryOf: retry?.retryOf, retry: waiting?.retry, restarts: waiting?.restarts }, failed: retry };
}

/** A retry that did not start this long after its time does not come (same value in kit/bin/mc_botruns.py). */
const RETRY_LATE_MS = 5 * 60_000;

export const RERUN_NOTE = "🔁 The bot restarted while this was running. Running it again.";
export const DROP_NOTE = "⚠️ A bot restart cut this off twice, so it was not run again. Please send it again.";

/** What restoreQueue does with one saved job. `note`: posted as a reply to the job's message. */
export type RestorePlan = { action: "queue"; restarts: number; note?: string } | { action: "drop"; note: string };

/**
 * A waiting job is always queued again. A running job is queued again after ONE restart; if it was already
 * re-run once (the turn itself may restart the bot), it is dropped with a note, so a restart loop cannot happen.
 */
export function restorePlan(j: Pick<SavedJob, "running" | "restarts">): RestorePlan {
  if (!j.running) return { action: "queue", restarts: j.restarts ?? 0 };
  const n = (j.restarts ?? 0) + 1;
  return n > 1 ? { action: "drop", note: DROP_NOTE } : { action: "queue", restarts: n, note: RERUN_NOTE };
}

/**
 * The owner jobs to keep across a restart: one record per owner job in the queue. The queue's own job states say
 * which records are waiting and which are running. A record whose run ended stays (as running) until settle(),
 * which the bridge calls after the reply has posted: a restart before that runs the turn again, a restart after
 * that never runs a finished turn again (make-operations-idempotent).
 */
export class SavedQueue {
  private readonly jobs = new Map<number, SavedJob>();
  /** Saved jobs from before the restart that are not queued again yet (they stay in the file until then). */
  private pending: SavedJob[];
  /** Failed runs that start again by themselves (retryAt). */
  private retries: SavedJob[] = [];
  /** Set by freeze(): the state at the bot's stop, returned by every later state() call. */
  private frozen?: QueueState;

  constructor(loaded: SavedJob[]) {
    this.pending = loaded.slice();
  }

  /**
   * Record a job the queue holds (waiting or already running). `retryOf`: the failed job that this one runs again; only
   * then its retryAt() record ends. Another turn on the same message (↩️ Reverse in the cool-down) leaves the record.
   */
  add(job: SavedJob, retryOf?: number): void {
    const others = this.retries.filter((r) => r.id !== retryOf);
    if (others.length < this.retries.length) job.retry = true;
    this.retries = others;
    this.jobs.set(job.id, job);
  }

  get(id: number): SavedJob | undefined {
    return this.jobs.get(id);
  }

  /** The job's reply has posted (or it was stopped): forget it. True when it was recorded. */
  settle(id: number): boolean {
    return this.jobs.delete(id);
  }

  /**
   * settle() for a run that failed or hit its time limit and starts again by itself at `until`: until then its cards keep
   * a live job (card autogrind-dup-of-bot-run). A restart does not restore it: the retry timer is gone.
   */
  retryAt(id: number, until: number): boolean {
    const rec = this.jobs.get(id);
    if (!rec) return false;
    this.jobs.delete(id);
    this.retries = [...this.retries, { ...rec, until }]; // a new array: freeze() keeps the old one
    return true;
  }

  /** Saved jobs from before the restart that are still to restore, oldest first. */
  toRestore(): SavedJob[] {
    return this.pending.slice();
  }

  /** One saved job was queued again or dropped: it leaves the file at the next save. */
  restored(j: SavedJob): void {
    this.pending = this.pending.filter((x) => x !== j);
  }

  /**
   * The file content now. `live`: the queue's jobs. A record whose job left the queue: if it ran, its reply is still
   * being posted (kept as running until settle()); if it never ran, it was cancelled (dropped).
   */
  state(nextId: number, live: { id: number; state: JobState }[], now = Date.now()): QueueState {
    if (this.frozen) return this.frozen;
    const states = new Map(live.map((j) => [j.id, j.state]));
    const jobs: SavedJob[] = [];
    for (const [id, rec] of this.jobs) {
      const s = states.get(id);
      if (s === "running") {
        rec.running = true;
        rec.startedAt ??= now;
      }
      if (s === "queued") jobs.push({ ...rec, running: undefined });
      else if (rec.running) jobs.push(rec);
      else this.jobs.delete(id);
    }
    this.retries = this.retries.filter((r) => (r.until ?? 0) + RETRY_LATE_MS > now);
    return { nextId, jobs: [...this.pending, ...jobs], ...(this.retries.length ? { retries: this.retries } : {}) };
  }

  /**
   * SIGTERM/SIGINT: keep the state at the stop. systemd also stops the running omp children, so their runs end as
   * failures while the bot shuts down; those ends must not erase the records (they run again after the start).
   */
  freeze(nextId: number, live: { id: number; state: JobState }[]): QueueState {
    this.frozen = this.state(nextId, live);
    return this.frozen;
  }
}

export interface QueueState {
  /** Next job id, so a Cancel button from before the restart never matches a new job. */
  nextId: number;
  jobs: SavedJob[];
  /** Failed runs that wait for their automatic retry: only for mc_botruns.py, never restored. */
  retries?: SavedJob[];
}

export const queueFile = (dir: string) => join(dir, "queue.json");

function isJob(x: unknown): x is SavedJob {
  if (!x || typeof x !== "object") return false;
  const j = x as Record<string, unknown>;
  return (
    typeof j.id === "number" &&
    typeof j.channelId === "string" && /^\d+$/.test(j.channelId) &&
    typeof j.messageId === "string" && /^\d+$/.test(j.messageId) &&
    typeof j.authorId === "string" &&
    typeof j.text === "string" &&
    typeof j.enqueuedAt === "number"
  );
}

/** Read the saved queue. A missing or bad file gives an empty queue (never throws). */
export function loadQueueState(dir: string): QueueState {
  try {
    const raw = JSON.parse(readFileSync(queueFile(dir), "utf8")) as { nextId?: unknown; jobs?: unknown };
    const jobs = Array.isArray(raw.jobs) ? raw.jobs.filter(isJob) : [];
    jobs.sort((a, b) => a.enqueuedAt - b.enqueuedAt || a.id - b.id);
    const nextId = typeof raw.nextId === "number" && raw.nextId > 0 ? Math.floor(raw.nextId) : 1;
    return { nextId, jobs };
  } catch {
    return { nextId: 1, jobs: [] };
  }
}

/** Write atomically with mode 0600. Returns false (and logs) on failure. */
export function saveQueueState(dir: string, state: QueueState): boolean {
  const file = queueFile(dir);
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    return true;
  } catch (e) {
    console.error(`queue.json save failed: ${(e as Error).message}`);
    return false;
  }
}
