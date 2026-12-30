/**
 * Canonical runtime guard for the 24h auto-decider repeat loop.
 *
 * Fixes the live production 24h `auto-decide` repeat loop (e.g.
 * `unit-firstmate-index-path` / `unit-firstmate-dbsync-path`, `"Done, try again"`):
 *   - Previously, repeating an auto-pick posted "🤖 already auto-decided" without
 *     recording an entry in `decisions.jsonl` or advancing the repeat / burst counter,
 *     and without populating `sink.decided`, causing an unbounded 24h spin loop.
 *   - Now `evaluateAutoRepeat()` enforces:
 *       1. Burst limit reached (`burstCount >= burstLimit`) -> `"escalate_owner"`.
 *       2. First occurrence (`!sameChoiceWithin24h`) -> `"proceed"`.
 *       3. First repeat (`priorAutoCount === 1`) -> `"warn_once_and_record"` (caller
 *          MUST record in `decisions.jsonl` so repeat + burst counters advance, AND
 *          populate `sink.decided`).
 *       4. Second+ repeat (`priorAutoCount >= 2`) -> `"escalate_owner"` (breaks the
 *          24h loop cleanly by posting a real owner menu).
 */
import { turboHub, turboLog, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";

export { recordTrial } from "../ask/routing-trial.ts"; // main.ts is at its import limit

const FILE = "src/runtime/auto-decider-runtime.ts";

export const DEFAULT_AUTO_BURST_LIMIT = 12;
export const AUTO_REPEAT_WINDOW_MS = 24 * 3600_000;
export const AUTO_BURST_WINDOW_MS = 3600_000;

export type AutoRepeatAction = "proceed" | "warn_once_and_record" | "escalate_owner";

export interface EvaluateAutoRepeatOptions {
  priorAutoCount: number;
  sameChoiceWithin24h: boolean;
  burstCount: number;
  burstLimit?: number;
  channelId?: string;
  cardId?: string;
  questionKey?: string;
  choice?: string;
  hub?: TurboLogHub;
}

export interface AutoRepeatEvaluation {
  action: AutoRepeatAction;
  reason: string;
}

export interface AutoDecisionRecordLike {
  readonly at: number;
  readonly kind: string;
  readonly channelId: string;
  readonly card?: string;
  readonly key?: string;
  readonly choice?: string;
  readonly reversedAt?: number;
}

export interface PriorAutoDecisionCounts {
  priorAutoCount: number;
  sameChoiceWithin24h: boolean;
  burstCount: number;
  latestMatch?: AutoDecisionRecordLike;
}

/**
 * Evaluates whether an auto-decided question should proceed normally, warn once (while
 * still recording the decision + populating `sink.decided`), or escalate to a real owner
 * menu to break a 24h repeat loop or hourly burst.
 */
export function evaluateAutoRepeat(opts: EvaluateAutoRepeatOptions): AutoRepeatEvaluation {
  const hub = opts.hub ?? turboHub;
  const burstLimit = opts.burstLimit ?? DEFAULT_AUTO_BURST_LIMIT;
  const meta = {
    file: FILE,
    fn: "evaluateAutoRepeat",
    channelId: opts.channelId,
    cardId: opts.cardId,
  };

  if (opts.burstCount >= burstLimit) {
    const result: AutoRepeatEvaluation = {
      action: "escalate_owner",
      reason: "auto-decide burst limit reached",
    };
    turboWarn(
      { ...meta, label: "auto-decide:escalate-burst" },
      "autoRepeatEval",
      {
        ...result,
        burstCount: opts.burstCount,
        burstLimit,
        priorAutoCount: opts.priorAutoCount,
        sameChoiceWithin24h: opts.sameChoiceWithin24h,
        questionRef: opts.questionKey,
      },
      "auto-decide:escalate-burst",
      hub,
    );
    return result;
  }

  if (!opts.sameChoiceWithin24h) {
    const result: AutoRepeatEvaluation = {
      action: "proceed",
      reason: "no identical auto-decision within 24h",
    };
    turboLog(
      { ...meta, label: "auto-decide:proceed" },
      "autoRepeatEval",
      {
        ...result,
        burstCount: opts.burstCount,
        burstLimit,
        priorAutoCount: opts.priorAutoCount,
        sameChoiceWithin24h: opts.sameChoiceWithin24h,
        questionRef: opts.questionKey,
      },
      "auto-decide:proceed",
      hub,
    );
    return result;
  }

  if (opts.priorAutoCount === 1) {
    const result: AutoRepeatEvaluation = {
      action: "warn_once_and_record",
      reason: "first identical auto-decision repeat within 24h; warn once and record decision",
    };
    turboWarn(
      { ...meta, label: "auto-decide:warn-once-and-record" },
      "autoRepeatEval",
      {
        ...result,
        burstCount: opts.burstCount,
        burstLimit,
        priorAutoCount: opts.priorAutoCount,
        sameChoiceWithin24h: opts.sameChoiceWithin24h,
        questionRef: opts.questionKey,
        choice: opts.choice,
      },
      "auto-decide:warn-once-and-record",
      hub,
    );
    return result;
  }

  if (opts.priorAutoCount >= 2) {
    const result: AutoRepeatEvaluation = {
      action: "escalate_owner",
      reason: `repeated identical auto-decision within 24h (priorAutoCount=${opts.priorAutoCount}); breaking repeat loop`,
    };
    turboWarn(
      { ...meta, label: "auto-decide:escalate-repeat-loop" },
      "autoRepeatEval",
      {
        ...result,
        burstCount: opts.burstCount,
        burstLimit,
        priorAutoCount: opts.priorAutoCount,
        sameChoiceWithin24h: opts.sameChoiceWithin24h,
        questionRef: opts.questionKey,
        choice: opts.choice,
      },
      "auto-decide:escalate-repeat-loop",
      hub,
    );
    return result;
  }

  // Defensive branch: sameChoiceWithin24h=true with priorAutoCount <= 0.
  const result: AutoRepeatEvaluation = {
    action: "proceed",
    reason: "no prior auto-decision count recorded",
  };
  turboWarn(
    { ...meta, label: "auto-decide:proceed-zero-prior" },
    "autoRepeatEval",
    {
      ...result,
      burstCount: opts.burstCount,
      burstLimit,
      priorAutoCount: opts.priorAutoCount,
      sameChoiceWithin24h: opts.sameChoiceWithin24h,
      questionRef: opts.questionKey,
    },
    "auto-decide:proceed-zero-prior",
    hub,
  );
  return result;
}

/**
 * Counts prior non-reversed auto-decisions matching a question key (scoped to `cardId`
 * when present, else `channelId`) within the 24h repeat window and computes the hourly
 * channel burst count, counting both initial `pick` entries and recorded `repeat-warn`
 * entries so repeat loops always advance and escalate deterministically.
 */
export function countPriorAutoDecisions(
  entries: readonly AutoDecisionRecordLike[],
  opts: {
    now: number;
    channelId: string;
    cardId?: string;
    questionKey: string;
    choice?: string;
    repeatWindowMs?: number;
    burstWindowMs?: number;
  },
): PriorAutoDecisionCounts {
  const repeatWindowMs = opts.repeatWindowMs ?? AUTO_REPEAT_WINDOW_MS;
  const burstWindowMs = opts.burstWindowMs ?? AUTO_BURST_WINDOW_MS;

  let burstCount = 0;
  let priorAutoCount = 0;
  let sameChoiceWithin24h = false;
  let latestMatch: AutoDecisionRecordLike | undefined;

  for (const entry of entries) {
    if (entry.kind === "owner" || entry.reversedAt) continue;
    const ageMs = opts.now - entry.at;
    if (ageMs < 0) continue;

    if (entry.channelId === opts.channelId && ageMs < burstWindowMs) {
      burstCount++;
    }

    if (ageMs >= repeatWindowMs) continue;
    if (entry.kind !== "pick" && entry.kind !== "repeat-warn") continue;
    if (entry.key !== opts.questionKey) continue;

    const sameScope = opts.cardId
      ? entry.card === opts.cardId
      : entry.channelId === opts.channelId;
    if (!sameScope) continue;

    const matchesChoice = opts.choice === undefined || entry.choice === opts.choice;
    if (matchesChoice) {
      priorAutoCount++;
      sameChoiceWithin24h = true;
      if (!latestMatch || entry.at >= latestMatch.at) {
        latestMatch = entry;
      }
    }
  }

  return {
    priorAutoCount,
    sameChoiceWithin24h,
    burstCount,
    ...(latestMatch ? { latestMatch } : {}),
  };
}
