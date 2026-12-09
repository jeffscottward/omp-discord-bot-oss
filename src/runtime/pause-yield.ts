/**
 * Canonical pause-all & IBKR yield job-selection runtime helpers.
 *
 * Fixes two proven production bugs from src/main.ts:
 *   1. `j.key.startsWith(FIRSTMATE_CHANNEL_ID)` was ALWAYS false for FIRSTMATE jobs
 *      because mirror/voice queue keys are prefixed (`mirror-<id>`, `voice-<id>`).
 *   2. `hardPause()` passed `j.key` (`mirror-<id>`) directly to `stopRun()`, which is
 *      keyed by Discord channel/thread ID (`jobKeys.get(job.id)` / `target.id`).
 */
import { redactString } from "../core/redact.ts";
import { turboHub, turboLog, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";

const FILE = "src/runtime/pause-yield.ts";
const QUEUE_KEY_PREFIX_RE = /^(?:mirror|voice|dm)-/;

export interface PauseJobLike {
  readonly id: number;
  readonly key: string;
  readonly label?: string;
  readonly preview?: string;
  readonly channelId?: string;
  readonly isTrading?: boolean;
}

export interface HardPauseTarget {
  jobId: number;
  queueKey: string;
  stopChannelId: string;
  label: string;
}

export interface HardPauseSkipped {
  jobId: number;
  queueKey: string;
  stopChannelId: string;
  reason: "firstmate-protected";
}

export interface HardPauseSelection {
  targets: HardPauseTarget[];
  skipped: HardPauseSkipped[];
}

export interface SelectHardPauseOptions {
  firstmateChannelId: string;
  jobKeys?: ReadonlyMap<number, string>;
  reason?: string;
  hub?: TurboLogHub;
}

export interface YieldableJobTarget {
  jobId: number;
  queueKey: string;
  stopChannelId: string;
  label: string;
}

export interface YieldSkippedJob {
  jobId: number;
  queueKey: string;
  stopChannelId: string;
  reason: "firstmate-protected" | "trading-protected";
}

export interface YieldSelection {
  yieldable: YieldableJobTarget[];
  skipped: YieldSkippedJob[];
  firstmateActive: boolean;
}

export interface SelectYieldableOptions {
  firstmateChannelId: string;
  jobKeys?: ReadonlyMap<number, string>;
  isTradingJob?: (job: PauseJobLike, stopChannelId: string) => boolean;
  dryRun?: boolean;
  hub?: TurboLogHub;
}

/**
 * Returns `true` when `queueKey` belongs to the FIRSTMATE channel — matching the bare
 * `firstmateChannelId`, `mirror-${firstmateChannelId}`, and `voice-${firstmateChannelId}`
 * (plus optional `:suffix` scoped keys) without false prefix matches against longer IDs.
 */
export function isFirstmateJobKey(queueKey: string, firstmateChannelId: string): boolean {
  const fm = firstmateChannelId.trim();
  const key = queueKey.trim();
  if (!fm || !key) return false;
  if (key === fm || key === `mirror-${fm}` || key === `voice-${fm}`) return true;
  return (
    key.startsWith(`${fm}:`) ||
    key.startsWith(`mirror-${fm}:`) ||
    key.startsWith(`voice-${fm}:`)
  );
}

/**
 * Resolves the Discord channel/thread ID expected by `stopRun()`.
 * Prefers `jobKeys.get(jobId)` and falls back to stripping `mirror-` / `voice-` / `dm-`
 * prefixes and any trailing `:suffix` from `queueKey`.
 */
export function resolveStopChannelId(
  jobId: number,
  queueKey: string,
  jobKeys: ReadonlyMap<number, string>,
): string {
  const mapped = jobKeys.get(jobId);
  if (mapped !== undefined && mapped.length > 0) {
    return mapped;
  }
  return queueKey.replace(QUEUE_KEY_PREFIX_RE, "").split(":")[0] ?? "";
}

function isFirstmateJob(
  job: PauseJobLike,
  stopChannelId: string,
  firstmateChannelId: string,
): boolean {
  const fm = firstmateChannelId.trim();
  if (!fm) return false;
  if (isFirstmateJobKey(job.key, fm)) return true;
  if (stopChannelId === fm) return true;
  if (job.channelId && job.channelId === fm) return true;
  return false;
}

/**
 * Checks whether any running or queued job belongs to FIRSTMATE (used by the IBKR yield
 * idle-resume timer so active FIRSTMATE turns prevent premature yield resume).
 */
export function hasFirstmateActiveJobs(
  jobs: readonly PauseJobLike[],
  firstmateChannelId: string,
  jobKeys: ReadonlyMap<number, string> = new Map(),
  hub: TurboLogHub = turboHub,
): boolean {
  const fm = firstmateChannelId.trim();
  if (!fm) {
    turboWarn(
      { file: FILE, fn: "hasFirstmateActiveJobs", label: "pause-yield:no-firstmate-id" },
      "firstmateActive",
      { active: false, jobCount: jobs.length, reason: "firstmateChannelId empty" },
      "pause-yield:no-firstmate-id",
      hub,
    );
    return false;
  }

  for (const job of jobs) {
    const stopChannelId = resolveStopChannelId(job.id, job.key, jobKeys);
    if (isFirstmateJob(job, stopChannelId, fm)) {
      turboLog(
        {
          file: FILE,
          fn: "hasFirstmateActiveJobs",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "pause-yield:firstmate-busy",
        },
        "firstmateActive",
        { active: true, jobId: job.id, queueRef: job.key, stopChannelId },
        "pause-yield:firstmate-busy",
        hub,
      );
      return true;
    }
  }

  return false;
}

/**
 * Selects running bot jobs to stop during `hardPause()`, protecting FIRSTMATE's own
 * jobs (whether keyed as `<fm>`, `mirror-<fm>`, or `voice-<fm>`) and resolving every
 * selected target's true channel ID for `stopRun()`.
 */
export function selectHardPauseTargets(
  runningJobs: readonly PauseJobLike[],
  opts: SelectHardPauseOptions,
): HardPauseSelection {
  const hub = opts.hub ?? turboHub;
  const jobKeys = opts.jobKeys ?? new Map<number, string>();
  const fm = opts.firstmateChannelId.trim();
  const reason = opts.reason ? redactString(opts.reason) : undefined;

  if (!fm) {
    turboWarn(
      { file: FILE, fn: "selectHardPauseTargets", label: "hard-pause:no-firstmate-id" },
      "hardPauseConfig",
      { firstmateChannelId: "", runningCount: runningJobs.length, reason },
      "hard-pause:no-firstmate-id",
      hub,
    );
  }

  const targets: HardPauseTarget[] = [];
  const skipped: HardPauseSkipped[] = [];

  for (const job of runningJobs) {
    const stopChannelId = resolveStopChannelId(job.id, job.key, jobKeys);
    const label = redactString(job.label ?? job.preview ?? "");

    if (isFirstmateJob(job, stopChannelId, fm)) {
      skipped.push({
        jobId: job.id,
        queueKey: job.key,
        stopChannelId,
        reason: "firstmate-protected",
      });
      turboLog(
        {
          file: FILE,
          fn: "selectHardPauseTargets",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "hard-pause:skip-firstmate",
        },
        "hardPauseDecision",
        {
          decision: "skip",
          reason: "firstmate-protected",
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
        },
        "hard-pause:skip-firstmate",
        hub,
      );
      continue;
    }

    const mappedFromJobKeys = jobKeys.has(job.id) && (jobKeys.get(job.id)?.length ?? 0) > 0;
    targets.push({
      jobId: job.id,
      queueKey: job.key,
      stopChannelId,
      label,
    });

    if (!mappedFromJobKeys && stopChannelId !== job.key) {
      turboWarn(
        {
          file: FILE,
          fn: "selectHardPauseTargets",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "hard-pause:select-fallback-strip",
        },
        "hardPauseDecision",
        {
          decision: "stop",
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
          fallbackStripped: true,
        },
        "hard-pause:select-fallback-strip",
        hub,
      );
    } else {
      turboLog(
        {
          file: FILE,
          fn: "selectHardPauseTargets",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "hard-pause:select-target",
        },
        "hardPauseDecision",
        {
          decision: "stop",
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
          mappedFromJobKeys,
        },
        "hard-pause:select-target",
        hub,
      );
    }
  }

  turboLog(
    {
      file: FILE,
      fn: "selectHardPauseTargets",
      channelId: fm || undefined,
      label: "hard-pause:summary",
    },
    "hardPauseSelection",
    {
      reason,
      totalRunning: runningJobs.length,
      selectedCount: targets.length,
      skippedCount: skipped.length,
      selectedJobIds: targets.map((t) => t.jobId),
      skippedJobIds: skipped.map((s) => s.jobId),
    },
    "hard-pause:summary",
    hub,
  );

  return { targets, skipped };
}

/**
 * Selects non-FIRSTMATE, non-trading jobs that should yield to an owner IBKR priority
 * request, while reporting whether FIRSTMATE itself currently has active work.
 */
export function selectYieldableJobs(
  jobs: readonly PauseJobLike[],
  opts: SelectYieldableOptions,
): YieldSelection {
  const hub = opts.hub ?? turboHub;
  const jobKeys = opts.jobKeys ?? new Map<number, string>();
  const fm = opts.firstmateChannelId.trim();
  const dryRun = Boolean(opts.dryRun);

  if (!fm) {
    turboWarn(
      { file: FILE, fn: "selectYieldableJobs", label: "ibkr-yield:no-firstmate-id" },
      "yieldConfig",
      { firstmateChannelId: "", jobCount: jobs.length, dryRun },
      "ibkr-yield:no-firstmate-id",
      hub,
    );
  }

  const yieldable: YieldableJobTarget[] = [];
  const skipped: YieldSkippedJob[] = [];
  let firstmateActive = false;

  for (const job of jobs) {
    const stopChannelId = resolveStopChannelId(job.id, job.key, jobKeys);
    const label = redactString(job.label ?? job.preview ?? "");

    if (isFirstmateJob(job, stopChannelId, fm)) {
      firstmateActive = true;
      skipped.push({
        jobId: job.id,
        queueKey: job.key,
        stopChannelId,
        reason: "firstmate-protected",
      });
      turboLog(
        {
          file: FILE,
          fn: "selectYieldableJobs",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "ibkr-yield:skip-firstmate",
        },
        "yieldDecision",
        {
          decision: "skip",
          reason: "firstmate-protected",
          dryRun,
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
        },
        "ibkr-yield:skip-firstmate",
        hub,
      );
      continue;
    }

    const trading = job.isTrading === true || Boolean(opts.isTradingJob?.(job, stopChannelId));
    if (trading) {
      skipped.push({
        jobId: job.id,
        queueKey: job.key,
        stopChannelId,
        reason: "trading-protected",
      });
      turboLog(
        {
          file: FILE,
          fn: "selectYieldableJobs",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "ibkr-yield:skip-trading",
        },
        "yieldDecision",
        {
          decision: "skip",
          reason: "trading-protected",
          dryRun,
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
        },
        "ibkr-yield:skip-trading",
        hub,
      );
      continue;
    }

    yieldable.push({
      jobId: job.id,
      queueKey: job.key,
      stopChannelId,
      label,
    });
    turboLog(
      {
        file: FILE,
        fn: "selectYieldableJobs",
        jobId: String(job.id),
        channelId: stopChannelId,
        label: "ibkr-yield:select-yieldable",
      },
      "yieldDecision",
      {
        decision: "yield",
        dryRun,
        jobId: job.id,
        queueRef: job.key,
        stopChannelId,
      },
      "ibkr-yield:select-yieldable",
      hub,
    );
  }

  turboLog(
    {
      file: FILE,
      fn: "selectYieldableJobs",
      channelId: fm || undefined,
      label: "ibkr-yield:summary",
    },
    "yieldSelection",
    {
      dryRun,
      totalJobs: jobs.length,
      yieldableCount: yieldable.length,
      skippedCount: skipped.length,
      firstmateActive,
      yieldableJobIds: yieldable.map((j) => j.jobId),
      skippedReasons: skipped.map((s) => ({ jobId: s.jobId, reason: s.reason })),
    },
    "ibkr-yield:summary",
    hub,
  );

  return { yieldable, skipped, firstmateActive };
}
