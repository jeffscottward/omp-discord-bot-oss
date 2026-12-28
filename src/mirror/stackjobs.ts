/**
 * Card ux-audit-c-20261214 (UX audit Group C "Things not cleared"):
 * Track fallback `/stack-job` messages (stack thread + Chief alert) that carry a live `❌ Stop`
 * button (`ps:<machine>:<paneId>`), so `buttonJanitor` strips those buttons once the pane exits.
 *
 * Modeled on `src/security/secretforms.ts`: atomic 0600 JSON list, zero Discord dependencies.
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { paneHasLiveOmp } from "./mirror-parsers.ts";

export interface StackJobRecord {
  channelId: string;
  messageId: string;
  machine: "rig" | "mac";
  paneId: string;
  createdAt: number;
}

/** Keep only the newest tracked `/stack-job` messages (2 messages per fallback job = 100 jobs). */
export const STACK_JOBS_CAP = 200;

/** Grace period after posting so a newly spawned pane can register in Herdr before cleanup checks it. */
export const STACK_JOB_GRACE_MS = 2 * 60_000;

/** Read tracked `/stack-job` messages. Missing or invalid JSON returns an empty list. */
export function readStackJobs(file: string): StackJobRecord[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(v)) return [];
    return v.filter(
      (x): x is StackJobRecord =>
        !!x &&
        typeof x === "object" &&
        typeof (x as StackJobRecord).channelId === "string" &&
        typeof (x as StackJobRecord).messageId === "string" &&
        ((x as StackJobRecord).machine === "rig" || (x as StackJobRecord).machine === "mac") &&
        typeof (x as StackJobRecord).paneId === "string" &&
        typeof (x as StackJobRecord).createdAt === "number" &&
        Number.isFinite((x as StackJobRecord).createdAt),
    );
  } catch {
    return [];
  }
}

/** Atomic 0600 write (tmp + rename) capped at STACK_JOBS_CAP entries. Logs errors, never throws. */
export function saveStackJobs(file: string, list: readonly StackJobRecord[], log: (msg: string) => void = () => {}): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(list.slice(-STACK_JOBS_CAP)), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    log(`stack-jobs state: ${(e as Error).message}`);
  }
}

/** Append one or more `/stack-job` messages, deduplicated by messageId. */
export function addStackJobs(file: string, entries: readonly StackJobRecord[], log?: (msg: string) => void): void {
  if (!entries.length) return;
  const cur = readStackJobs(file);
  const seen = new Set(cur.map((x) => x.messageId));
  const next = [...cur];
  for (const e of entries) {
    if (!e.messageId || seen.has(e.messageId)) continue;
    seen.add(e.messageId);
    next.push(e);
  }
  saveStackJobs(file, next, log);
}

/**
 * Whether a tracked `/stack-job` message's Stop button should stay live.
 * - Within `STACK_JOB_GRACE_MS` of `createdAt`: stays live (pane may still be registering).
 * - Non-rig (`mac`) panes: fail-safe true (rig `herdrSnapshot()` does not list unmirrored Mac panes).
 * - `liveRigPanes === null` (Herdr unreachable): fail-safe true.
 * - Pane open, but `endedPanes` (see `EndedPanes`) confirms that no job process runs in it: false.
 * - Otherwise: true iff `liveRigPanes.has(job.paneId)`.
 */
export function isStackJobLive(
  job: StackJobRecord,
  liveRigPanes: ReadonlySet<string> | null,
  now = Date.now(),
  endedPanes: ReadonlySet<string> = new Set(),
): boolean {
  if (now - job.createdAt < STACK_JOB_GRACE_MS) return true;
  if (job.machine !== "rig") return true;
  if (liveRigPanes === null) return true;
  return liveRigPanes.has(job.paneId) && !endedPanes.has(job.paneId);
}

/** An open pane counts as ended only after every check for this long found no job process (a worker may restart). */
export const ENDED_CONFIRM_MS = 60_000;
/** Checks run every 15 s. After a longer gap than this the earlier checks prove nothing, and the wait starts over. */
export const ENDED_MAX_GAP_MS = 2 * 60_000;

/** Card stack-job-channel-update: open panes whose job process is gone, confirmed over ENDED_CONFIRM_MS. */
export class EndedPanes {
  #since = new Map<string, number>();
  #last = 0;

  /** Record one check: `ended` holds the panes without a job process. A pane not in `ended` starts over. */
  record(ended: ReadonlySet<string>, now = Date.now()): void {
    if (now - this.#last > ENDED_MAX_GAP_MS) this.#since.clear();
    this.#last = now;
    for (const p of this.#since.keys()) if (!ended.has(p)) this.#since.delete(p);
    for (const p of ended) if (!this.#since.has(p)) this.#since.set(p, now);
  }

  /** Panes whose first and last checks are at least ENDED_CONFIRM_MS apart; none when the last check is too old. */
  confirmed(now = Date.now()): ReadonlySet<string> {
    if (now - this.#last > ENDED_MAX_GAP_MS) return new Set();
    return new Set([...this.#since].filter(([, t]) => this.#last - t >= ENDED_CONFIRM_MS).map(([p]) => p));
  }
}

const PANE_ID = /^[A-Za-z0-9:_-]+$/;
const PROBE_SEP = "\n@@\n";

/** Shell script for `endedInProbe`: process info of each pane (3 s limit each, so one hung pane does not use up the 15 s limit of `sh` for all), then one process list. "" when no id is usable. */
export function paneProbeScript(paneIds: readonly string[], herdr = "herdr"): string {
  const ids = paneIds.filter((p) => PANE_ID.test(p));
  if (!ids.length) return "";
  return `${ids.map((p) => `timeout -k 1 3 ${herdr} pane process-info --pane '${p}'; printf '\\n@@\\n'`).join("; ")}; ps -eo pid=,ppid=,comm=,args=`;
}

/**
 * Panes in the output of `paneProbeScript` that hold an open shell but no OMP, mc-boat-worker or mc-mac-worker process.
 * Anything unreadable (Herdr error, no shell pid, a process list without that shell) is not ended.
 */
export function endedInProbe(out: string): Set<string> {
  const parts = out.split(PROBE_SEP);
  const ps = parts.pop() ?? "";
  const pids = new Set(ps.split("\n").map((l) => Number(l.trim().split(/\s+/, 1)[0])));
  const ended = new Set<string>();
  for (const raw of parts) {
    let info: { pane_id?: string; shell_pid?: number } | undefined;
    try {
      info = (JSON.parse(raw) as { result?: { process_info?: typeof info } }).result?.process_info;
    } catch {
      continue;
    }
    if (!info?.pane_id || !info.shell_pid || !pids.has(info.shell_pid)) continue;
    if (!paneHasLiveOmp(raw, ps)) ended.add(info.pane_id);
  }
  return ended;
}

/**
 * Card stack-job-channel-update: a notice without its "It has no Discord channel…" line (mc_spawn_workspace.py). That
 * line promises more tries and explains the Stop button: both are over once the job has a channel or ended.
 */
export function withoutWaitLine(content: string): string {
  return content.replace(/^It has no Discord channel\b.*\n?/m, "").trimEnd();
}
