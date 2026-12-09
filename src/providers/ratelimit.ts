/**
 * Card autocontinue-fable-429 (owner 2026-11-15): a 429 / rate-limit stop is a wait, never a failure.
 * The automatic continue reads the provider's retry-after (or reset time) and runs again only then.
 * Pure: the clock is a parameter.
 */

/** Wait used when a 429 names no retry-after and no reset time. */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 30 * 60_000;
/** Never schedule a continue further out than this; a weekly limit gets re-checked then. */
export const MAX_RATE_LIMIT_WAIT_MS = 12 * 60 * 60_000;

/** Thrown by a run that hit a rate limit; the job ends "stopped" (src/jobstate.ts endEvent), never "failed". */
export class RateLimited extends Error {
  constructor(readonly until: number) {
    super(`rate limit until ${new Date(until).toISOString()}`);
  }
}

/**
 * When to try again, or null when the text is not a rate-limit error. Narrower than failcause.ts classifyFailure,
 * which also counts 529 "overloaded" as rate-limit: an overload keeps the short transient continue.
 */
export function rateLimitUntil(text: string, now: number): number | null {
  if (!/\b429\b|rate[_ ]limit|usage limit|too many requests/i.test(text)) return null;
  let wait = DEFAULT_RATE_LIMIT_WAIT_MS;
  const secs = /retry[-_ ]after([-_]ms)?["']?\s*[:=]?\s*["']?(\d+(?:\.\d+)?)[ \t]*(ms|s|sec|seconds|m|min|minutes|h|hours)?\b/i.exec(text);
  const reset = /reset(?:s|_at)?(?:\s+at)?["']?\s*[:=]?\s*["']?(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d)?)/i.exec(text);
  if (secs) {
    const unit = (secs[3] ?? (secs[1] ? "ms" : "s")).toLowerCase(); // omp writes "retry-after-ms=<n>"
    const mult = unit === "ms" ? 1 : unit.startsWith("m") ? 60_000 : unit.startsWith("h") ? 3_600_000 : 1000;
    wait = Number(secs[2]) * mult;
  } else if (reset) {
    const t = Date.parse(reset[1]!);
    if (Number.isFinite(t)) wait = t - now;
  }
  return now + Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(60_000, wait));
}

/** "waiting: rate limit until HH:MM" (America/New_York, the owner's clock). */
export function rateLimitLine(until: number): string {
  const hhmm = new Date(until).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/New_York" });
  return `waiting: rate limit until ${hhmm}`;
}
