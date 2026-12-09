/**
 * Automatic context-threshold rotation for stateless router sessions (card x-0xg4tsby-system-improvements).
 *
 * Long-lived router sessions (`firstmate`, `stack-*`, and their isolated provider variants) persist durable
 * state on disk (`~/.local/state/fm-stacks/<stack>.md` and `items.json` via `fm`). Waiting for OMP's default
 * 85% compaction threshold on a 1M window (850K tokens) causes 94%+ cache-read re-reads on routine routing
 * turns. Starting a fresh JSONL file in the same session folder once context crosses `OMP_AUTO_ROTATE_MAX_TOKENS`
 * (default 180,000) keeps previous JSONL history intact for `/sessions` and `/resume` while cutting per-turn
 * token re-reads by ~65-75%.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { newestSessionFile, readSessionContextStats } from "../core/session-store.ts";
import { tokens } from "./ctxmeter.ts";

export const DEFAULT_AUTO_ROTATE_MAX_TOKENS = 180_000;
const ROUTER_KEY_RE = /^(?:firstmate(?:-[a-z0-9-]+)?|stack-[a-z0-9-]+)$/i;
const CONTINUATION_RE = /^continue\b/i;

export interface RotationPlanInput {
  key: string;
  sessionDir: string;
  maxTokens: number;
  explicitFresh: boolean;
  resumeFile?: string;
  skipAutoRotate?: boolean;
  stackName?: string;
  stackMemoryPath?: string;
}

export type RotationPlan =
  | { rotate: false; reason: string }
  | {
      rotate: true;
      prevFile: string;
      prevUsed: number;
      prevModel?: string;
      maxTokens: number;
      notice: string;
    };

export interface RotationEvent {
  at: string;
  key: string;
  prevUsed: number;
  maxTokens: number;
  prevModel?: string;
}

/** Parse OMP_AUTO_ROTATE_MAX_TOKENS. Unset/invalid -> default 180,000; <= 0 disables auto-rotation. */
export function autoRotateThreshold(env: Record<string, string | undefined> = process.env): number {
  const raw = env.OMP_AUTO_ROTATE_MAX_TOKENS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_AUTO_ROTATE_MAX_TOKENS;
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_AUTO_ROTATE_MAX_TOKENS;
  if (n <= 0) return 0;
  return Math.max(1, Math.floor(n));
}

/** True only for stateless router sessions (`firstmate`, `firstmate-<tag>`, `stack-<name>`, `stack-<name>-<tag>`). */
export function isAutoRotateKey(key: string): boolean {
  return ROUTER_KEY_RE.test(key);
}

/** True when the turn prompt is an auto-retry or explicit continuation that requires the prior session context. */
export function isContinuationText(text: string): boolean {
  return CONTINUATION_RE.test(text.trim());
}

/** Build the deterministic 2-line handoff header prepended to the first turn of a rotated session. */
export function rotationNotice(opts: { key: string; prevUsed: number; maxTokens: number; stackName?: string; stackMemoryPath?: string }): string {
  const stateRef = opts.stackName
    ? `Read ${opts.stackMemoryPath ?? `~/.local/state/fm-stacks/${opts.stackName}.md`} and run \`fm board --stack ${opts.stackName}\` before acting.`
    : "Check current card and queue state with `fm` before acting.";
  return `[Session auto-rotated: previous ${opts.key} session reached ${tokens(opts.prevUsed)} tokens (limit ${tokens(opts.maxTokens)}); prior log kept in session history.\n${stateRef}]\n\n`;
}

/** Decide whether the next turn on `opts.key` should open a fresh session file in `opts.sessionDir`. */
export function planSessionRotation(opts: RotationPlanInput): RotationPlan {
  if (opts.maxTokens <= 0) return { rotate: false, reason: "disabled" };
  if (!isAutoRotateKey(opts.key)) return { rotate: false, reason: "not-router-key" };
  if (opts.explicitFresh) return { rotate: false, reason: "already-fresh" };
  if (opts.skipAutoRotate) return { rotate: false, reason: "continuation-or-restored" };
  if (opts.resumeFile) return { rotate: false, reason: "pinned-resume" };

  const prevFile = newestSessionFile(opts.sessionDir);
  if (!prevFile) return { rotate: false, reason: "no-prior-session" };

  const stats = readSessionContextStats(prevFile);
  if (!stats) return { rotate: false, reason: "no-usage-stats" };
  if (stats.used < opts.maxTokens) return { rotate: false, reason: "below-threshold" };

  return {
    rotate: true,
    prevFile,
    prevUsed: stats.used,
    ...(stats.model ? { prevModel: stats.model } : {}),
    maxTokens: opts.maxTokens,
    notice: rotationNotice({
      key: opts.key,
      prevUsed: stats.used,
      maxTokens: opts.maxTokens,
      stackName: opts.stackName,
      stackMemoryPath: opts.stackMemoryPath,
    }),
  };
}

/** Append one nonsecret rotation telemetry record to `session-rotations.jsonl`. Never throws. */
export function recordSessionRotation(stateDir: string, event: Omit<RotationEvent, "at"> & { at?: string }): boolean {
  try {
    mkdirSync(stateDir, { recursive: true });
    const row: RotationEvent = {
      at: event.at ?? new Date().toISOString(),
      key: event.key,
      prevUsed: event.prevUsed,
      maxTokens: event.maxTokens,
      ...(event.prevModel ? { prevModel: event.prevModel } : {}),
    };
    appendFileSync(join(stateDir, "session-rotations.jsonl"), `${JSON.stringify(row)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}
