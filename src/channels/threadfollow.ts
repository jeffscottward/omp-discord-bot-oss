/**
 * Card stack-thread-follow (owner 2026-11-04): "If there's an active job, there should be an active thread."
 * Discord's sidebar shows only threads the owner has joined. On each 📋 Master queue refresh the bot adds the owner
 * to every stack thread with work. Removing the owner is off (owner 2026-11-07: "Either keep me or don't").
 * The thread and its messages stay. Adding a member posts no message and pings nobody.
 *
 * Card ux-stable-threads-links (owner 2026-11-12, UX audit fix 9): a stack thread with a running, queued or blocked
 * job stays open. Before, the router archived it when its own chat jobs ended and the board reopened it ~25 s later
 * (63 flips 11-07..11-13 in the bot log), and Discord's 1-hour auto-archive hid it during quiet hours. Both looked like
 * "randomly adding and removing me". One predicate (`activeStacks`) now drives all three: the owner join, the router's
 * archive-when-empty and `planThreadKeep` (open + 1-week auto-archive while busy, 1-hour auto-archive when idle).
 */
import { stackKey } from "../core/chief.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ThreadAutoArchiveDuration } from "discord.js";

export const IDLE_LEAVE_MS = 30 * 60_000;

export type FollowState = {
  /** stack -> owner is a member (as last set or observed by us). */
  member: Record<string, boolean>;
  /** stack -> last time (ms) a running/queued job was seen. */
  lastActive: Record<string, number>;
  /** stack -> thread id that `member` refers to (a recreated thread resets membership). */
  thread?: Record<string, string>;
};
/** After a failed join, wait this long before the next try (no API call on every refresh). */
export const JOIN_RETRY_MS = 30 * 60_000;

export type FollowPlan = { add: string[]; remove: string[] };

/**
 * Pure decision. `active`: stacks with a running/queued job now. `known`: stacks that have a thread.
 * Add: active and not a member. Remove: a member, not active, and idle for IDLE_LEAVE_MS (or never seen active).
 */
/**
 * Discord posts a system line (type 1 add / type 2 remove) for every member change and has no silent add.
 * Leaving is OFF until the owner decides (card stack-thread-follow): each stack thread gets at most one add line.
 */
export const LEAVE_ENABLED = false;

export function planFollow(active: Set<string>, known: Set<string>, st: FollowState, now: number, leave = LEAVE_ENABLED): FollowPlan {
  const add: string[] = [];
  const remove: string[] = [];
  for (const s of [...known].sort()) {
    // Owner 2026-11-07 ("Either keep me or don't"): keep the owner in EVERY stack thread, active or not, and never
    // remove (LEAVE_ENABLED=false). Each thread gets at most one add, ever; no more add/remove system lines.
    if (!st.member[s] && (active.has(s) || !leave)) {
      add.push(s);
    } else if (!active.has(s) && leave && st.member[s] !== false) {
      // Unknown membership (undefined) counts as "maybe a member": one DELETE settles it.
      const last = st.lastActive[s];
      if (last === undefined || now - last >= IDLE_LEAVE_MS) remove.push(s);
    }
  }
  return { add, remove };
}

export type FollowApi = {
  /** Unarchive the thread if needed, then PUT thread-members/<owner>. */
  /** `active`: the stack has work. An idle thread is joined only if it is open (never unarchived for a join). Return false = deferred. */
  join: (threadId: string, active: boolean) => Promise<boolean | void>;
  /** DELETE thread-members/<owner>. */
  leave: (threadId: string) => Promise<void>;
};

/** Saved state survives bot restarts, so a restart does not reset the 30-min idle timer. */
export function loadFollow(file: string | undefined): FollowState {
  try {
    if (file && existsSync(file)) {
      const d = JSON.parse(readFileSync(file, "utf8")) as Partial<FollowState>;
      const byStack = <T>(m: Record<string, T> | undefined): Record<string, T> =>
        m && typeof m === "object" ? Object.fromEntries(Object.entries(m).map(([k, v]) => [stackKey(k), v])) : {};
      return { member: byStack(d.member), lastActive: byStack(d.lastActive), thread: byStack(d.thread) };
    }
  } catch {}
  return { member: {}, lastActive: {} };
}

export class ThreadFollow {
  readonly st: FollowState;
  private busy = false;
  private readonly retryAt = new Map<string, number>();
  private readonly deferAt = new Map<string, number>();
  private saved = "";
  constructor(private api: FollowApi, private log: (s: string) => void = () => {}, private file?: string) {
    this.st = loadFollow(file);
    this.saved = JSON.stringify(this.st);
  }
  private save(): void {
    const t = JSON.stringify(this.st);
    if (!this.file || t === this.saved) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, t);
      renameSync(`${this.file}.tmp`, this.file);
      this.saved = t;
    } catch (e) {
      this.log(`thread follow save: ${(e as Error).message}`);
    }
  }

  /** Apply one tick. `threads`: stack -> thread id. At most one API call per stack per change (cached). */
  async tick(active: Set<string>, threads: Record<string, string>, now: number): Promise<FollowPlan> {
    for (const s of active) this.st.lastActive[s] = now;
    if (this.busy) return { add: [], remove: [] };
    this.busy = true;
    try {
      const known = new Set(Object.keys(threads).filter((s) => threads[s]));
      // After a restart, an idle stack waits IDLE_LEAVE_MS from first sight before the owner leaves it.
      for (const s of known) this.st.lastActive[s] ??= now;
      this.st.thread ??= {};
      for (const s of known) if (this.st.thread[s] !== threads[s]) { delete this.st.member[s]; this.st.thread[s] = threads[s]!; }
      const plan = planFollow(active, known, this.st, now);
      for (const s of plan.add) {
        if ((this.retryAt.get(s) ?? 0) > now) continue;
        if (!active.has(s) && (this.deferAt.get(s) ?? 0) > now) continue;
        try {
          const ok = await this.api.join(threads[s]!, active.has(s));
          if (ok !== false) this.st.member[s] = true; // false: archived idle thread, added when the stack next has work
          else if (!active.has(s)) this.deferAt.set(s, now + JOIN_RETRY_MS); // do not re-fetch it every tick
        } catch (e) {
          this.retryAt.set(s, now + JOIN_RETRY_MS);
          this.log(`thread follow join ${s}: ${(e as Error).message}`);
        }
      }
      for (const s of plan.remove) {
        try {
          await this.api.leave(threads[s]!);
        } catch (e) {
          this.log(`thread follow leave ${s}: ${(e as Error).message}`);
        }
        this.st.member[s] = false; // also after an error (e.g. thread gone): do not retry each tick
      }
      return plan;
    } finally {
      this.save();
      this.busy = false;
    }
  }
}

/**
 * Board row states that mean "this stack has a job": running or queued, blocked (`blocked`, and `check` = a blocked
 * card whose blocker cleared, waiting for a check), or `paused` by ⏸️ Pause all (▶️ Resume all continues it; without
 * it, Pause all archived every stack thread and Resume reopened them all). Failed, finished and service rows hold no
 * thread open (owner 2026-10-23: stack threads are transient).
 */
export const BUSY_STATES: Readonly<Record<string, true>> = { running: true, queued: true, blocked: true, check: true, paused: true };

/**
 * Stacks with a running, queued or blocked CARD job on the board (`card:` rows). The router's own chat jobs (`job:`
 * rows) are not counted: StackRouter tracks those itself, and counting them flipped the auto-archive per chat message.
 */
export function activeStacks(rows: { key: string; stack?: string; state: string }[]): Set<string> {
  return new Set(rows.filter((r) => r.stack && r.key.startsWith("card:") && Object.hasOwn(BUSY_STATES, r.state)).map((r) => r.stack!));
}

/** Auto-archive (minutes) of a stack thread: a busy stack's thread never auto-archives during a quiet hour. */
export const BUSY_ARCHIVE_MIN = ThreadAutoArchiveDuration.OneWeek;
export const IDLE_ARCHIVE_MIN = ThreadAutoArchiveDuration.OneHour;
export const archiveMinutes = (busy: boolean): ThreadAutoArchiveDuration => (busy ? BUSY_ARCHIVE_MIN : IDLE_ARCHIVE_MIN);

/** A thread as the bot's channel cache shows it; undefined = not cached (archived before the bot started, or gone). */
export type ThreadView = { archived: boolean | null; autoArchiveDuration: number | null } | undefined;

export type KeepPlan = {
  /** Busy stacks whose thread is missing, archived or on the 1-hour auto-archive: StackRouter.thread() opens it. */
  open: string[];
  /** Idle stacks whose open thread still has the 1-week auto-archive: back to 1 hour (Discord archives it after a quiet hour). */
  relax: string[];
};

/**
 * Pure and level-triggered: a restart or a missed transition settles on the next board refresh. `threads`: stack ->
 * thread id. Nothing is planned while the cache already shows the wanted state, so a steady board makes no API call.
 */
export function planThreadKeep(busy: Set<string>, threads: Record<string, string>, view: (id: string) => ThreadView): KeepPlan {
  const open: string[] = [];
  const relax: string[] = [];
  for (const s of [...new Set([...busy, ...Object.keys(threads)])].sort()) {
    const id = threads[s];
    const v = id ? view(id) : undefined;
    if (busy.has(s)) {
      if (!v || v.archived || v.autoArchiveDuration !== BUSY_ARCHIVE_MIN) open.push(s);
    } else if (v && !v.archived && v.autoArchiveDuration === BUSY_ARCHIVE_MIN) relax.push(s);
  }
  return { open, relax };
}
