/**
 * Canonical pause-all & IBKR yield job-selection runtime helpers.
 *
 * Fixes two proven production bugs from src/main.ts:
 *   1. `j.key.startsWith(CHIEF_CHANNEL_ID)` was ALWAYS false for Chief jobs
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
  reason: "chief-protected";
}

export interface HardPauseSelection {
  targets: HardPauseTarget[];
  skipped: HardPauseSkipped[];
}

export interface SelectHardPauseOptions {
  chiefChannelId: string;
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
  reason: "chief-protected" | "trading-protected";
}

export interface YieldSelection {
  yieldable: YieldableJobTarget[];
  skipped: YieldSkippedJob[];
  chiefActive: boolean;
}

export interface SelectYieldableOptions {
  chiefChannelId: string;
  jobKeys?: ReadonlyMap<number, string>;
  isTradingJob?: (job: PauseJobLike, stopChannelId: string) => boolean;
  dryRun?: boolean;
  hub?: TurboLogHub;
}

/**
 * Returns `true` when `queueKey` belongs to the Chief channel — matching the bare
 * `chiefChannelId`, `mirror-${chiefChannelId}`, and `voice-${chiefChannelId}`
 * (plus optional `:suffix` scoped keys) without false prefix matches against longer IDs.
 */
export function isChiefJobKey(queueKey: string, chiefChannelId: string): boolean {
  const mc = chiefChannelId.trim();
  const key = queueKey.trim();
  if (!mc || !key) return false;
  if (key === mc || key === `mirror-${mc}` || key === `voice-${mc}`) return true;
  return (
    key.startsWith(`${mc}:`) ||
    key.startsWith(`mirror-${mc}:`) ||
    key.startsWith(`voice-${mc}:`)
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

function isChiefJob(
  job: PauseJobLike,
  stopChannelId: string,
  chiefChannelId: string,
): boolean {
  const mc = chiefChannelId.trim();
  if (!mc) return false;
  if (isChiefJobKey(job.key, mc)) return true;
  if (stopChannelId === mc) return true;
  if (job.channelId && job.channelId === mc) return true;
  return false;
}

/**
 * Checks whether any running or queued job belongs to Chief (used by the IBKR yield
 * idle-resume timer so active Chief turns prevent premature yield resume).
 */
export function hasChiefActiveJobs(
  jobs: readonly PauseJobLike[],
  chiefChannelId: string,
  jobKeys: ReadonlyMap<number, string> = new Map(),
  hub: TurboLogHub = turboHub,
): boolean {
  const mc = chiefChannelId.trim();
  if (!mc) {
    turboWarn(
      { file: FILE, fn: "hasChiefActiveJobs", label: "pause-yield:no-chief-id" },
      "chiefActive",
      { active: false, jobCount: jobs.length, reason: "chiefChannelId empty" },
      "pause-yield:no-chief-id",
      hub,
    );
    return false;
  }

  for (const job of jobs) {
    const stopChannelId = resolveStopChannelId(job.id, job.key, jobKeys);
    if (isChiefJob(job, stopChannelId, mc)) {
      turboLog(
        {
          file: FILE,
          fn: "hasChiefActiveJobs",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "pause-yield:chief-busy",
        },
        "chiefActive",
        { active: true, jobId: job.id, queueRef: job.key, stopChannelId },
        "pause-yield:chief-busy",
        hub,
      );
      return true;
    }
  }

  return false;
}

/**
 * Selects running bot jobs to stop during `hardPause()`, protecting Chief's own
 * jobs (whether keyed as `<mc>`, `mirror-<mc>`, or `voice-<mc>`) and resolving every
 * selected target's true channel ID for `stopRun()`.
 */
export function selectHardPauseTargets(
  runningJobs: readonly PauseJobLike[],
  opts: SelectHardPauseOptions,
): HardPauseSelection {
  const hub = opts.hub ?? turboHub;
  const jobKeys = opts.jobKeys ?? new Map<number, string>();
  const mc = opts.chiefChannelId.trim();
  const reason = opts.reason ? redactString(opts.reason) : undefined;

  if (!mc) {
    turboWarn(
      { file: FILE, fn: "selectHardPauseTargets", label: "hard-pause:no-chief-id" },
      "hardPauseConfig",
      { chiefChannelId: "", runningCount: runningJobs.length, reason },
      "hard-pause:no-chief-id",
      hub,
    );
  }

  const targets: HardPauseTarget[] = [];
  const skipped: HardPauseSkipped[] = [];

  for (const job of runningJobs) {
    const stopChannelId = resolveStopChannelId(job.id, job.key, jobKeys);
    const label = redactString(job.label ?? job.preview ?? "");

    if (isChiefJob(job, stopChannelId, mc)) {
      skipped.push({
        jobId: job.id,
        queueKey: job.key,
        stopChannelId,
        reason: "chief-protected",
      });
      turboLog(
        {
          file: FILE,
          fn: "selectHardPauseTargets",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "hard-pause:skip-chief",
        },
        "hardPauseDecision",
        {
          decision: "skip",
          reason: "chief-protected",
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
        },
        "hard-pause:skip-chief",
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
      channelId: mc || undefined,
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
 * Selects non-Chief, non-trading jobs that should yield to an owner IBKR priority
 * request, while reporting whether Chief itself currently has active work.
 */
export function selectYieldableJobs(
  jobs: readonly PauseJobLike[],
  opts: SelectYieldableOptions,
): YieldSelection {
  const hub = opts.hub ?? turboHub;
  const jobKeys = opts.jobKeys ?? new Map<number, string>();
  const mc = opts.chiefChannelId.trim();
  const dryRun = Boolean(opts.dryRun);

  if (!mc) {
    turboWarn(
      { file: FILE, fn: "selectYieldableJobs", label: "ibkr-yield:no-chief-id" },
      "yieldConfig",
      { chiefChannelId: "", jobCount: jobs.length, dryRun },
      "ibkr-yield:no-chief-id",
      hub,
    );
  }

  const yieldable: YieldableJobTarget[] = [];
  const skipped: YieldSkippedJob[] = [];
  let chiefActive = false;

  for (const job of jobs) {
    const stopChannelId = resolveStopChannelId(job.id, job.key, jobKeys);
    const label = redactString(job.label ?? job.preview ?? "");

    if (isChiefJob(job, stopChannelId, mc)) {
      chiefActive = true;
      skipped.push({
        jobId: job.id,
        queueKey: job.key,
        stopChannelId,
        reason: "chief-protected",
      });
      turboLog(
        {
          file: FILE,
          fn: "selectYieldableJobs",
          jobId: String(job.id),
          channelId: stopChannelId,
          label: "ibkr-yield:skip-chief",
        },
        "yieldDecision",
        {
          decision: "skip",
          reason: "chief-protected",
          dryRun,
          jobId: job.id,
          queueRef: job.key,
          stopChannelId,
        },
        "ibkr-yield:skip-chief",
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
      channelId: mc || undefined,
      label: "ibkr-yield:summary",
    },
    "yieldSelection",
    {
      dryRun,
      totalJobs: jobs.length,
      yieldableCount: yieldable.length,
      skippedCount: skipped.length,
      chiefActive,
      yieldableJobIds: yieldable.map((j) => j.jobId),
      skippedReasons: skipped.map((s) => ({ jobId: s.jobId, reason: s.reason })),
    },
    "ibkr-yield:summary",
    hub,
  );

  return { yieldable, skipped, chiefActive };
}
