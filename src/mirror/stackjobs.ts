/**
 * Card ux-audit-c-20261214 (UX audit Group C "Things not cleared"):
 * Track fallback `/stack-job` messages (stack thread + FIRSTMATE alert) that carry a live `❌ Stop`
 * button (`ps:<machine>:<paneId>`), so `buttonJanitor` strips those buttons once the pane exits.
 *
 * Modeled on `src/security/secretforms.ts`: atomic 0600 JSON list, zero Discord dependencies.
 */
import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";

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
 * - Otherwise: true iff `liveRigPanes.has(job.paneId)`.
 */
export function isStackJobLive(
  job: StackJobRecord,
  liveRigPanes: ReadonlySet<string> | null,
  now = Date.now(),
): boolean {
  if (now - job.createdAt < STACK_JOB_GRACE_MS) return true;
  if (job.machine !== "rig") return true;
  if (liveRigPanes === null) return true;
  return liveRigPanes.has(job.paneId);
}
