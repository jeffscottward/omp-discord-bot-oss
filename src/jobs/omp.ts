import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { CACHE_DIR, MC_DIR, HOST_LABEL, IDLE_TIMEOUT_MS, OMP_BIN, QUEUE_DIR, RUN_TIMEOUT_MS, SCRATCH_DIR, SESSIONS_DIR, STATE_DIR, trusted } from "../config.ts";
import { startEgressProxy } from "../security/egress.ts";
import { startHostExec, type RunContext } from "../security/hostexec.ts";
import { discover, discoverAsync, OMP_RW_DIRS, runEnv, sandboxCommand, serviceRepos, SMTP_PORT, type Discovery, type SandboxSpec } from "../security/sandbox.ts";
import { RunHeartbeat } from "./heartbeat.ts";
import { startIbkrMonitorProxy, startTcpTunnel } from "../security/tunnels.ts";
import type { Entry } from "../../gate/queue.ts";
import { waitSessionFree } from "./ompsession.ts";
import {
  canonicalIsolatedTag,
  canonicalRunModel,
  isResumeAllowedForModel,
  needsIsolationOverlay,
  parseModelSpec,
  readOmpDefaultConfig,
  shouldEmitThinkingFlag,
  type CanonicalRunModelResult,
} from "../core/model-resolver.ts";
import {
  ANTIGRAVITY_REPLAY_LIMIT_RE,
  fileByteSize,
  hasAntigravityReplayLimitSession,
  hasPoisonedAntigravityTosSession,
  isAntigravityProviderOrModel,
  isAntigravityStandaloneTosNotice,
  newestSessionFile,
  observeTurnFromOffset,
  readLastSessionModel,
  rollbackPoisonedTurn,
  type FallbackEvent,
  type RollbackPoisonedTurnOptions,
  type RollbackPoisonedTurnResult,
} from "../core/session-store.ts";
import { turboError, turboLog, turboWarn } from "../core/turbo-log.ts";
import { ANTHROPIC_FALLBACK_MODEL } from "../providers/model-priority.ts";
import { checkAnthropicQuotaAvailable } from "../providers/usage.ts";

/** Target fallback model when an Antigravity account hits a disabled-account / ToS error (owner 2026-12-02). */
export const ANTIGRAVITY_DISABLED_FALLBACK_MODEL = ANTHROPIC_FALLBACK_MODEL;
/** Matches Antigravity account-disabled / Terms-of-Service errors. */
export const ANTIGRAVITY_DISABLED_RE = /disabled in this account|temporarily disabled|violation of terms of service/i;
/** Default combined context + prompt byte ceiling before antigravity-cli/* falls back to Opus (0 = disabled by default; matches scripts/mc_e2big.py). */
export const E2BIG_CONTEXT_MAX_BYTES_DEFAULT = 0;
/** Matches Linux posix_spawn E2BIG crashes when launching Antigravity CLI (`agy`), in either order. */
export const ANTIGRAVITY_E2BIG_RE =
  /(?:\bE2BIG\b[\s\S]*(?:posix_spawn|argument list too long|antigravity-cli|\bagy\b)|(?:posix_spawn|argument list too long|antigravity-cli|\bagy\b)[\s\S]*\bE2BIG\b)/i;
export { ANTIGRAVITY_REPLAY_LIMIT_RE };

const E2BIG_PROVIDERS_MAX_AGE_MS = 60 * 60_000;
const E2BIG_PROVIDERS_FUTURE_SKEW_MS = 5 * 60_000;
const E2BIG_QUOTA_CACHE_TTL_MS = 60_000;
let cachedAnthropicQuota: { ok: boolean; at: number } | null = null;

/** Test helper: clears the short-TTL live Anthropic quota cache. */
export function resetAnthropicQuotaCacheForTest(): void {
  cachedAnthropicQuota = null;
}

/** Max combined context + prompt bytes before antigravity-cli/* falls back to Opus (<= 0 disables guard). */
export function e2bigContextThreshold(env: Record<string, string | undefined> = process.env): number {
  const raw = (env.MC_SPAWN_E2BIG_CONTEXT_MAX_BYTES ?? "").trim();
  if (!raw) return E2BIG_CONTEXT_MAX_BYTES_DEFAULT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || String(parsed) !== raw.replace(/^\+/, "")) return E2BIG_CONTEXT_MAX_BYTES_DEFAULT;
  return parsed;
}

/**
 * Total byte size of OMP-loaded global (`~/.omp/agent/{AGENTS,CLAUDE,GEMINI}.md`) and ancestor context files
 * (`{AGENTS,CLAUDE,GEMINI}.md` from `cwd` up to `/`, plus project-only `.omp/AGENTS.md` and `.claude/CLAUDE.md`
 * strictly outside `$HOME` itself so host `~/.claude/CLAUDE.md` is never double-counted). Deduplicated by realpath.
 * Never throws.
 */
export function measureContextBytes(cwd: string, home: string = homedir()): number {
  const seen = new Set<string>();
  let total = 0;
  let homeReal = "";
  try {
    homeReal = realpathSync(resolve(home));
  } catch {
    homeReal = resolve(home);
  }
  const add = (p: string): void => {
    try {
      const st = statSync(p);
      if (!st.isFile()) return;
      const rp = realpathSync(p);
      if (seen.has(rp)) return;
      seen.add(rp);
      total += statSync(rp).size;
    } catch {
      // ignore missing/unreadable files
    }
  };

  const agentDir = join(home, ".omp", "agent");
  for (const fname of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    add(join(agentDir, fname));
  }
  if (cwd) {
    let cur = resolve(cwd);
    for (;;) {
      for (const fname of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
        add(join(cur, fname));
      }
      let curReal = cur;
      try {
        curReal = realpathSync(cur);
      } catch {}
      if (homeReal && curReal !== homeReal) {
        add(join(cur, ".omp", "AGENTS.md"));
        add(join(cur, ".claude", "CLAUDE.md"));
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return total;
}

/**
 * Fast, zero-subprocess local Anthropic quota check from `providers.json` (mirrors scripts/mc_outcomes.py).
 * Returns `true` / `false` when the cache is fresh (<= 60 min), else `null`.
 */
export function readFastLocalAnthropicQuota(providersPath: string, nowMs: number = Date.now()): boolean | null {
  try {
    const raw = readFileSync(providersPath, "utf8");
    const doc = JSON.parse(raw) as {
      generatedAt?: unknown;
      providers?: Array<{
        id?: unknown;
        state?: unknown;
        rows?: Array<{ account?: unknown; name?: unknown; window?: unknown; status?: unknown; pct?: unknown }>;
      }>;
    };
    if (!doc || typeof doc !== "object") return null;
    const gen = doc.generatedAt;
    if (typeof gen !== "number" || !Number.isFinite(gen)) return null;
    const ageMs = nowMs - gen;
    if (ageMs < -E2BIG_PROVIDERS_FUTURE_SKEW_MS || ageMs > E2BIG_PROVIDERS_MAX_AGE_MS) return null;
    const provs = Array.isArray(doc.providers) ? doc.providers : [];
    const ant = provs.find((p) => p && typeof p.id === "string" && p.id.trim().toLowerCase() === "anthropic");
    if (!ant) return null;
    const rows = (Array.isArray(ant.rows) ? ant.rows : []).filter(
      (r) => r && typeof r === "object" && !String(r.name ?? "").toLowerCase().includes("fable"),
    );
    if (rows.length === 0) {
      const st = String(ant.state ?? "").trim().toLowerCase();
      if (st === "ok" || st === "warn") return true;
      if (st === "full") return false;
      return null;
    }
    const instances: typeof rows[] = [];
    let curKey: string | null = null;
    let curSeen = new Set<string>();
    for (const r of rows) {
      const key = `${String(r.account ?? "")}\0${String(r.name ?? "")}`;
      const win = String(r.window ?? "");
      if (instances.length === 0 || key !== curKey || curSeen.has(win)) {
        instances.push([r]);
        curKey = key;
        curSeen = new Set([win]);
      } else {
        instances[instances.length - 1]!.push(r);
        curSeen.add(win);
      }
    }
    for (const inst of instances) {
      if (
        inst.every((r) => {
          const st = String(r.status ?? "").trim().toLowerCase();
          return (st === "ok" || st === "warning") && typeof r.pct === "number" && Number.isFinite(r.pct) && r.pct < 100;
        })
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return null;
  }
}

/** True when `text` contains an Antigravity `E2BIG` posix_spawn error AND `model` is Antigravity (fail-closed). */
export function isAntigravityE2BigError(text: string | null | undefined, model: string | null | undefined): boolean {
  if (!text || !text.trim()) return false;
  if (!isAntigravityModel(model)) return false;
  return ANTIGRAVITY_E2BIG_RE.test(text);
}

/**
 * Returns the matched E2BIG error string when a completed turn crashed on an Antigravity model with
 * `E2BIG: argument list too long` before executing any tool calls (safe to roll back and retry once on Opus), else null.
 */
export function detectAntigravityE2BigFailure(
  res: RunResult,
  lastErrorMessage?: string,
  lastErrorModel?: string,
): string | null {
  if (res.cancelled || res.timedOut) return null;
  if ((res.toolCalls ?? 0) > 0) return null;
  const candidateModel = lastErrorModel ?? res.observedModel ?? res.model ?? res.requestedModel;
  if (!isAntigravityModel(candidateModel)) return null;
  const stdoutTrimmed = res.stdout.trim();
  if (res.ok && !(lastErrorMessage && !stdoutTrimmed)) return null;

  const candidates: (string | undefined)[] = [lastErrorMessage];
  if (!res.ok) {
    candidates.push(res.stderrTail);
    if (!lastErrorMessage && !res.stderrTail.trim()) candidates.push(res.stdout);
  }
  for (const text of candidates) {
    if (text && ANTIGRAVITY_E2BIG_RE.test(text)) return text.trim();
  }
  return null;
}

export interface AntigravityReplayLimitFailure {
  error: string;
  bytes?: number;
  limit?: number;
}

/**
 * Returns parsed replay-limit details when a failed turn hit Antigravity CLI's conversation replay
 * byte limit before running tools, else null.
 */
export function detectAntigravityReplayLimitFailure(
  res: RunResult,
  lastErrorMessage?: string,
  lastErrorModel?: string,
): AntigravityReplayLimitFailure | null {
  if (res.ok || res.cancelled || res.timedOut) return null;
  if ((res.toolCalls ?? 0) > 0) return null;
  const candidateModel = lastErrorModel ?? res.observedModel ?? res.model ?? res.requestedModel;
  if (candidateModel && !isAntigravityModel(candidateModel)) return null;

  const candidates: (string | undefined)[] = [lastErrorMessage, res.stderrTail, res.stdout];
  for (const text of candidates) {
    if (!text) continue;
    const match = ANTIGRAVITY_REPLAY_LIMIT_RE.exec(text);
    if (!match) continue;
    const bytes = Number(match[1]);
    const limit = Number(match[2]);
    return {
      error: text.trim(),
      ...(Number.isFinite(bytes) ? { bytes } : {}),
      ...(Number.isFinite(limit) ? { limit } : {}),
    };
  }
  return null;
}

/** Deterministic 2-line handoff header prepended when a session rotates due to Antigravity CLI's replay byte limit. */
export function replayLimitRotationNotice(key: string, info: { bytes?: number; limit?: number }): string {
  const limitText = info.limit ? `${info.limit}-byte` : "150000-byte";
  const bytesText = info.bytes ? ` (${info.bytes} bytes)` : "";
  const stackMatch = /^stack-([a-z0-9-]+)$/i.exec(key);
  const stateRef = stackMatch
    ? `Read ~/.local/state/mc-stacks/${stackMatch[1]}.md and run \`mc board --stack ${stackMatch[1]}\` before acting.`
    : /^(?:firstmate|chief)(?:-[a-z0-9-]+)?$/i.test(key)
      ? "Check current card and queue state with `mc` before acting."
      : "Prior session log is kept in session history.";
  return `[Session auto-rotated: previous ${key} session exceeded Antigravity CLI's ${limitText} conversation replay limit${bytesText}; prior log kept in session history.\n${stateRef}]\n\n`;
}

/** True when `model` refers to an Antigravity provider or model spec. */
export function isAntigravityModel(model?: string | null): boolean {
  if (!model || typeof model !== "string") return false;
  const clean = (parseModelSpec(model)?.model ?? model).trim().toLowerCase();
  return isAntigravityProviderOrModel(undefined, clean);
}

/**
 * True when `text` contains an Antigravity account-disabled / Terms-of-Service error AND `model`
 * is an Antigravity model/provider (fail-closed: missing or non-Antigravity model always returns false).
 */
export function isAntigravityDisabledError(text: string | null | undefined, model: string | null | undefined): boolean {
  if (!text || !text.trim()) return false;
  if (!isAntigravityModel(model)) return false;
  return ANTIGRAVITY_DISABLED_RE.test(text);
}

/**
 * Returns the matched Antigravity disabled-account/ToS error string if a completed turn failed
 * on an Antigravity model with a disabled-account/ToS error (including exit-0 standalone ToS banners), else null.
 */
export function detectAntigravityDisabledFailure(
  res: RunResult,
  lastErrorMessage?: string,
  lastErrorModel?: string,
  lastStandaloneTosMessage?: string,
  lastStandaloneTosModel?: string,
): string | null {
  if (res.cancelled || res.timedOut) return null;
  const candidateModel =
    lastErrorModel ?? lastStandaloneTosModel ?? res.observedModel ?? res.model ?? res.requestedModel;
  if (!isAntigravityModel(candidateModel)) return null;

  const noToolCalls = (res.toolCalls ?? 0) === 0;
  const stdoutTrimmed = res.stdout.trim();
  const stdoutStandaloneTos = noToolCalls && isAntigravityStandaloneTosNotice(stdoutTrimmed);
  const sessionStandaloneTos =
    noToolCalls &&
    Boolean(lastStandaloneTosMessage) &&
    (!stdoutTrimmed || isAntigravityStandaloneTosNotice(stdoutTrimmed));

  // A successful run with real output and no unresolved trailing error or standalone ToS banner does not need fallback.
  if (res.ok && !(lastErrorMessage && !stdoutTrimmed) && !stdoutStandaloneTos && !sessionStandaloneTos) {
    return null;
  }

  if (stdoutStandaloneTos) return stdoutTrimmed;
  if (sessionStandaloneTos && lastStandaloneTosMessage) return lastStandaloneTosMessage.trim();

  const candidates: (string | undefined)[] = [lastErrorMessage, lastStandaloneTosMessage];
  if (!res.ok) {
    candidates.push(res.stderrTail);
    // Only fall back to scanning stdout when neither session error nor stderr reported a failure message.
    if (!lastErrorMessage && !res.stderrTail.trim()) candidates.push(res.stdout);
  }
  for (const text of candidates) {
    if (text && ANTIGRAVITY_DISABLED_RE.test(text)) return text.trim();
  }
  return null;
}

export interface RunOmpAttemptOutcome {
  result: RunResult;
  lastErrorMessage?: string;
  lastErrorModel?: string;
  lastStandaloneTosMessage?: string;
  lastStandaloneTosModel?: string;
  sessionEndSize?: number;
  effectiveFresh?: boolean;
}

export interface RunOmpDeps {
  checkAnthropicQuota?: (targetModel: string, signal?: AbortSignal) => Promise<boolean>;
  runAttempt?: (key: string, cwd: string, prompt: string, target: RunTarget) => Promise<RunOmpAttemptOutcome>;
  rollbackSession?: (opts: RollbackPoisonedTurnOptions) => RollbackPoisonedTurnResult;
  /** Override home dir for deterministic E2BIG context measurement in tests. */
  homeDir?: string;
  /** Override env vars for deterministic E2BIG threshold / providers path in tests. */
  env?: Record<string, string | undefined>;
  /** Override providers.json path for fast local Anthropic quota checks in tests. */
  providersJsonPath?: string;
  /** Override raw OMP default model for deterministic preflight resolution in tests. */
  defaultModel?: string;
}

export interface RunResult {
  ok: boolean;
  timedOut: boolean;
  /** Owner 2026-10-19: stopped because the session log did not change for IDLE_TIMEOUT_MS (timedOut is also true). */
  idle?: boolean;
  /** Stopped by the owner (❌ button). */
  cancelled?: boolean;
  code: number | null;
  stdout: string;
  stderrTail: string;
  durationMs: number;
  /** Tool calls the main session made in this run (UX item 7: only runs without any retry by themselves). */
  toolCalls?: number;
  /** Effective model observed for this turn (or requested model if none observed). */
  model?: string;
  /** Effective thinking level observed for this turn (or requested thinking level). */
  thinking?: string;
  /** Raw turn-observed model from JSONL bytes >= startOffset (undefined if no model entry in this turn). */
  observedModel?: string;
  /** Raw turn-observed thinking level from JSONL bytes >= startOffset. */
  observedThinking?: string;
  /** Requested model resolved before spawn (before any mid-turn fallback). */
  requestedModel?: string;
  /** Mid-turn fallback/model-switch events observed in this turn's JSONL segment. */
  fallbackEvents?: FallbackEvent[];
  /** Byte offset in sessionFile where this turn began (0 for newly created session files). */
  startOffset?: number;
  sessionFile?: string;
  /** Run start (ms), to find this run's answers in the session log. */
  startedAt?: number;
  /** Set when an Antigravity disabled-account/ToS error triggered an automatic retry on Anthropic. */
  antigravityDisabledFallback?: { from: string; to: string; error: string };
  /** Set when an Antigravity E2BIG pre-flight guard or runtime crash triggered a switch to Anthropic Opus. */
  antigravityE2BigFallback?: {
    from: string;
    to: string;
    phase: "preflight" | "runtime";
    contextBytes?: number;
    promptBytes?: number;
    thresholdBytes?: number;
    error?: string;
  };
  /** Set when an Antigravity CLI replay-limit error triggered an automatic fresh-session rotation. */
  antigravityReplayLimitRotated?: { bytes?: number; limit?: number; prevFile?: string };
}

/** Session keys come from Discord snowflakes ("123…" or "dm-123…"). */
export function sessionDir(key: string): string {
  if (!/^[a-z0-9-]+$/i.test(key)) throw new Error("bad session key");
  return join(SESSIONS_DIR, key);
}

export function hasSession(key: string): boolean {
  const dir = sessionDir(key);
  return existsSync(dir) && readdirSync(dir).some((f) => f.endsWith(".jsonl"));
}

/** Archive the session directory so the next run starts fresh. */
export function resetSession(key: string): void {
  const dir = sessionDir(key);
  if (existsSync(dir)) renameSync(dir, `${dir}.old-${Date.now()}-${randomBytes(3).toString("hex")}`);
}

/** Qwen-only overlay for unrestricted/* models: all roles Qwen, no advisor, no auto thinking (see the file). */
export const QWEN_OVERLAY = resolve(import.meta.dir, "../..", "config", "qwen-trusted-overlay.yml");

/** Session key for a turn: unrestricted/* (Qwen) gets `<key>-qwen`, so Claude and Qwen never share a session file. */
export function qwenSessionKey(key: string, model: string | null | undefined): string {
  const tag = isolatedTag(model);
  return tag ? `${key}-${tag}` : key;
}
/**
 * Owner 2026-10-20: isolated providers run in their own session (`unrestricted/*` -> "qwen", `venice/*` -> "venice", ...).
 * Pooled providers (`anthropic/*`, `antigravity-cli/*`) return `null`.
 */
export function isolatedTag(model: string | null | undefined): string | null {
  return canonicalIsolatedTag(model);
}
/** Overlay for an isolated non-Claude model (venice/*, nous/*, …): every role is that model, advisor off, no auto thinking (written to STATE_DIR). */
export function veniceOverlay(model: string): string {
  const dir = join(STATE_DIR, "overlays");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${model.replace(/[^A-Za-z0-9.-]+/g, "_")}.yml`);
  const roles = ["default", "smol", "slow", "plan", "commit", "title", "judge", "advisor"].map((r) => `  ${r}: ${model}`).join("\n");
  // retry.fallbackChains.judge (typesafe/jev-latest, a decisions-only API) must not apply: when Venice failed (e.g. 402 no
  // credit), OMP switched the turn to it and showed "Unhandled API in mapOptionsForApi: typesafe" instead of the real error.
  writeFileSync(file, `# Written by omp-discord-bot src/omp.ts (owner 2026-10-20): Venice turns never use Claude.\ndefaultThinkingLevel: "off"\nadvisor:\n  enabled: false\nretry:\n  fallbackChains:\n    judge: []\nmodelRoles:\n${roles}\n`);
  return file;
}

/** modelRoles.default from ~/.omp/agent/config.yml (clean model id without `:thinking` suffix). */
export function defaultModel(file = join(homedir(), ".omp", "agent", "config.yml")): string | undefined {
  return readOmpDefaultConfig(file).model;
}

/**
 * The model a run gets: the per-channel /models override, else the configured pooled default.
 * Delegates to `canonicalRunModel` so `antigravity-cli/*` defaults (e.g. `gemini-4-neon:xhigh`) resolve cleanly
 * without clobbering strictly isolated stored sessions.
 */
export function runModel(override: string | null | undefined, configured: string | undefined, stored?: string): string | undefined {
  return canonicalRunModel(override, configured, stored).model;
}

/** Last model named in a session file ("provider/model", or as written by model_change); undefined when none/unreadable. */
export function storedModel(file: string): string | undefined {
  return readLastSessionModel(file);
}

function extractThinkingArg(extraArgs?: readonly string[]): string | undefined {
  if (!extraArgs?.length) return undefined;
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i]!;
    if (a === "--thinking" && typeof extraArgs[i + 1] === "string" && extraArgs[i + 1]) return extraArgs[i + 1];
    if (a.startsWith("--thinking=") && a.length > "--thinking=".length) return a.slice("--thinking=".length);
  }
  return undefined;
}

function usesIsolationOverlay(model?: string): boolean {
  if (!model) return false;
  const cleanModel = parseModelSpec(model)?.model ?? model;
  return cleanModel.startsWith("unrestricted/") || needsIsolationOverlay(cleanModel);
}

function stripThinkingArgs(extraArgs: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < extraArgs.length; i++) {
    const a = extraArgs[i]!;
    if (a === "--thinking") {
      if (i + 1 < extraArgs.length && !extraArgs[i + 1]!.startsWith("-")) i++;
      continue;
    }
    if (a.startsWith("--thinking=")) continue;
    out.push(a);
  }
  return out;
}
/** --model plus the isolation overlay for Qwen/Venice (also used by session-command RPC processes). */
export function modelArgs(model?: string, extraArgs: readonly string[] = [], thinkingOverride?: string): string[] {
  if (!model) return [];
  const parsed = parseModelSpec(model);
  const cleanModel = parsed?.model ?? model;
  // Owner 2026-10-19: Qwen never shares a turn with Claude (advisor/judge/subagents), so no Qwen transcript reaches Anthropic.
  if (cleanModel.startsWith("unrestricted/")) return ["--model", cleanModel, "--config", QWEN_OVERLAY, "--thinking", "off"];
  // Isolated non-pooled providers needing an overlay (venice/*, nous/*, google/*, ...): every role on the picked model,
  // advisor off, thinking off. Pooled providers (anthropic/*, antigravity-cli/*) and codex/openrouter/local NEVER get veniceOverlay.
  if (needsIsolationOverlay(cleanModel)) return ["--model", cleanModel, "--config", veniceOverlay(cleanModel), "--thinking", "off"];
  const args = ["--model", cleanModel];
  const effectiveThinking = thinkingOverride ?? parsed?.thinking;
  if (shouldEmitThinkingFlag(effectiveThinking, extraArgs)) {
    args.push("--thinking", effectiveThinking!);
  }
  return args;
}

/**
 * Local small-context models (owner 2026-11-30, e.g. inkling/inkling-2-mini on the rig GPU) cannot hold OMP's
 * ~62k-token coding prompt (AGENTS.md + 20 tools + skills); a full turn overflows their ~16-32k window and takes
 * minutes to prefill. For these, run the light path: no tools/skills/rules/context files, a short system prompt and
 * no session. This turns them into usable fast chat replies in Discord; they are chat-only there, never coding agents.
 */
export function isSmallContextModel(model: string | null | undefined): boolean {
  return !!model && model.startsWith("inkling/");
}
const SMALL_CTX_SYSTEM = "You are a concise, helpful assistant replying in a Discord chat. Answer directly and briefly.";
export function ompArgs(key: string, prompt: string, cont: boolean, resumeFile?: string, model?: string, extraArgs: string[] = [], fresh = false, thinking?: string): string[] {
  if (isSmallContextModel(model)) {
    // Light path: same flags the bot's cold "light" front uses (src/fastroute.ts lightArgs) so the turn fits.
    const modelFlags = modelArgs(model, [], thinking ?? "off");
    const args = ["-p", "--no-session", "--max-time", `${Math.ceil(RUN_TIMEOUT_MS / 60_000)}m`, ...modelFlags];
    if (!modelFlags.includes("--thinking")) args.push("--thinking", "off");
    args.push("--no-tools", "--no-skills", "--no-rules", "--no-context-files",
      "--no-extensions", "--no-lsp", "--no-title", "--system-prompt", SMALL_CTX_SYSTEM, prompt);
    return args;
  }
  const args = ["-p", "--session-dir", sessionDir(key), "--max-time", `${Math.ceil(RUN_TIMEOUT_MS / 60_000)}m`];
  const usesOverlay = usesIsolationOverlay(model);
  const effectiveExtraArgs = usesOverlay ? stripThinkingArgs(extraArgs) : extraArgs;
  args.push(...modelArgs(model, effectiveExtraArgs, thinking), ...effectiveExtraArgs);
  if (resumeFile) args.push("--resume", resumeFile);
  else if (cont && !fresh) args.push("--continue");
  args.push(prompt);
  return args;
}

const REPO_DIR = resolve(import.meta.dir, "../..");
let approvalListener: (e: Entry) => void = () => {};
/** The bridge's approval manager registers here; every run's `omp-approve` request is announced. */
export function onApprovalRequest(fn: (e: Entry) => void): void {
  approvalListener = fn;
}

let discoveryCache: { at: number; d: Discovery } | null = null;
let discoveryRefresh: Promise<void> | null = null;
/** Refresh the discovery cache off the main thread (no audio stalls). */
export function refreshDiscovery(home = homedir()): Promise<void> {
  discoveryRefresh ??= discoverAsync(home)
    .then((d) => void (discoveryCache = { at: Date.now(), d }))
    .catch(() => {})
    .finally(() => void (discoveryRefresh = null));
  return discoveryRefresh;
}
function cachedDiscovery(home: string): Discovery {
  if (!discoveryCache) discoveryCache = { at: Date.now(), d: discover(home) }; // first run only, if not primed
  else if (Date.now() - discoveryCache.at > 60_000) void refreshDiscovery(home); // stale: serve old, refresh in background
  return discoveryCache.d;
}

export interface RunTarget {
  /** Discord channel/thread where approval requests from this run are posted. */
  channelId: string;
  /** Mirrored pane session file to continue. */
  resumeFile?: string;
  /** Run id chosen by the caller (OMP_GATE_RUN); `mc` records it as `by: run:<id>` for the dashboard's ?by= filter. */
  runId?: string;
  /** Per-channel /models override (`provider/model`). */
  model?: string;
  /** /mode flags for this channel (src/ompsession.ts modeArgs). */
  extraArgs?: string[];
  /** /new: start a new session file in the session folder (no --continue). */
  fresh?: boolean;
}

/** Remove per-run socket dirs left by bridge/test processes that are gone. */
function cleanStaleRunDirs(root: string): void {
  try {
    for (const f of readdirSync(root)) {
      const pid = Number(f.split("-")[0]);
      if (Number.isFinite(pid) && !existsSync(`/proc/${pid}`)) rmSync(join(root, f), { recursive: true, force: true });
    }
  } catch {}
}

/**
 * Spawn a command inside the capability sandbox with this run's bridge sockets (egress proxy,
 * ibkr-monitor, SMTP tunnel, host-exec broker). Sockets are closed when the process exits.
 */
export function spawnSandboxed(key: string, cwd: string, cmd: string[], target: RunTarget): ChildProcess {
  const home = homedir();
  const runId = target.runId && /^[0-9a-f]{6,32}$/.test(target.runId) ? target.runId : randomBytes(6).toString("hex");
  const runsRoot = join(STATE_DIR, "run");
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  cleanStaleRunDirs(runsRoot);
  const sockDir = join(runsRoot, `${process.pid}-${runId}`);
  mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  chmodSync(sockDir, 0o700);
  const scratchDir = join(SCRATCH_DIR, key);
  for (const d of [scratchDir, CACHE_DIR, sessionDir(key), join(home, "discord-scratch")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  for (const d of OMP_RW_DIRS) mkdirSync(join(home, d), { recursive: true });
  const discovery = cachedDiscovery(home);
  const protectedTrees = serviceRepos(discovery.trees, home);
  const isUnder = (p: string, root: string) => p === root || p.startsWith(root + sep);
  const writableTrees = discovery.trees.filter((t) => !protectedTrees.some((p) => isUnder(t, p)));
  const ctx: RunContext = {
    runId,
    sessionKey: key,
    channelId: target.channelId,
    home,
    scratchDir,
    writableTrees,
    trees: discovery.trees,
    queueDir: QUEUE_DIR,
    onApprovalRequest: (e) => approvalListener(e),
  };
  if (trusted()) return spawnTrusted(key, cwd, cmd, { ...ctx, trusted: true }, sockDir, home);
  const servers = [
    startEgressProxy(join(sockDir, "egress.sock")),
    startTcpTunnel(join(sockDir, "smtp.sock"), "smtp.gmail.com", SMTP_PORT),
    startHostExec(join(sockDir, "hostexec.sock"), ctx),
  ];
  const ibkr = startIbkrMonitorProxy(join(sockDir, "ibkr.sock"));
  const spec: SandboxSpec = {
    home,
    cwd,
    sessionDir: sessionDir(key),
    sockDir,
    bunBin: process.execPath,
    repoDir: REPO_DIR,
    scratchDir,
    cacheDir: CACHE_DIR,
    discovery,
    protectedTrees,
    paneSession: target.resumeFile ? { file: target.resumeFile, artifacts: target.resumeFile.replace(/\.jsonl$/, "") } : undefined,
  };
  const { file, args } = sandboxCommand(spec, cmd);
  const child = spawn(file, args, {
    cwd,
    env: runEnv(process.env, { home, repoDir: REPO_DIR, gate: { OMP_GATE_SESSION: key, OMP_GATE_RUN: runId } }),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  child.on("close", () => {
    for (const s of servers) s.close();
    ibkr.stop(true);
    rmSync(sockDir, { recursive: true, force: true });
  });
  return child;
}

/**
 * Trusted mode: the run is a normal process of the user (no bwrap, no proxy, real git/gh/ssh/sudo).
 * Only the host-exec socket stays, so `omp-approve` (the Discord Approve button) still works.
 */
function spawnTrusted(key: string, cwd: string, cmd: string[], ctx: RunContext, sockDir: string, home: string): ChildProcess {
  const sock = join(sockDir, "hostexec.sock");
  const server = startHostExec(sock, ctx);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !/^DISCORD/.test(k)) env[k] = v;
  Object.assign(env, {
    HOME: home,
    PATH: [join(REPO_DIR, "gate", "bin-trusted"), process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"].join(":"),
    TERM: "dumb",
    OMP_DISCORD_BRIDGE: "1",
    OMP_DISCORD_SANDBOX: "off",
    OMP_GATE_BUN: process.execPath,
    OMP_GATE_HOME: join(REPO_DIR, "gate"),
    OMP_GATE_SOCKET: sock,
    OMP_GATE_SESSION: key,
    OMP_GATE_RUN: ctx.runId,
    GIT_TERMINAL_PROMPT: "0",
  });
  const child = spawn(cmd[0]!, cmd.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  child.on("close", () => {
    server.close();
    rmSync(sockDir, { recursive: true, force: true });
  });
  return child;
}

/**
 * Run `omp -p` for one message inside the capability sandbox. Session per Discord thread/channel
 * via --session-dir; follow-ups use --continue. Own process group so a timeout kills the whole tree.
 */
/** Running agent processes by Discord channel/thread id (one run per channel at a time), so the owner can stop one (❌ button). */
const active = new Map<string, () => void>();
const stopped = new Set<string>();
/** Heartbeat state of the running agent per channel/thread (src/heartbeat.ts; the Working message shows it). */
const heartbeats = new Map<string, RunHeartbeat>();

export function runHeartbeat(channelId: string): RunHeartbeat | undefined {
  return heartbeats.get(channelId);
}

/** Stop the run for `key` (SIGTERM, then SIGKILL). True if something was running. */
export function stopRun(channelId: string): boolean {
  const kill = active.get(channelId);
  if (!kill) return false;
  stopped.add(channelId);
  kill();
  return true;
}

/**
 * Wait for any session command lock (/compact, /branch) while keeping ❌ Stop cancellation active.
 * Returns false when cancelled during the wait.
 */
export async function waitSessionFreeOrCancel(key: string, channelId: string): Promise<boolean> {
  const hadActive = active.has(channelId);
  if (!hadActive) {
    active.set(channelId, () => {
      stopped.add(channelId);
    });
  }
  try {
    await waitSessionFree(key);
    return !stopped.delete(channelId);
  } finally {
    if (!hadActive) active.delete(channelId);
  }
}

/**
 * Resolves the post-run session file without falling back to a stale pre-existing file
 * on fresh/non-continued turns that exited or aborted before creating a new session log.
 */
export function resolvePostRunSessionFile(opts: {
  resumeFile?: string;
  cont: boolean;
  fresh?: boolean;
  preExistingNewest?: string;
  postNewest?: string;
}): string | undefined {
  if (opts.resumeFile) return opts.resumeFile;
  if (!opts.cont || opts.fresh) {
    return opts.postNewest && opts.postNewest !== opts.preExistingNewest ? opts.postNewest : undefined;
  }
  return opts.postNewest;
}

async function runOmpAttempt(key: string, cwd: string, prompt: string, target: RunTarget): Promise<RunOmpAttemptOutcome> {
  // /qwen, Venice: see isolatedTag. Pooled providers (anthropic/*, antigravity-cli/*) and isolated models never share a session file.
  const tag = isolatedTag(target.model);
  const dir = sessionDir(key);
  if (tag && (!key.endsWith(`-${tag}`) || !isResumeAllowedForModel(target.model, target.resumeFile, dir, key))) {
    throw new Error(`${tag} turns run only in their own -${tag} session`);
  }
  const waitStarted = Date.now();
  // Register a pre-spawn stopper so ❌ cancels cleanly while waiting on a session command lock.
  const hadActive = active.has(target.channelId);
  if (!hadActive) {
    active.set(target.channelId, () => {
      stopped.add(target.channelId);
    });
  }
  let cont: boolean;
  let effectiveFresh = Boolean(target.fresh);
  let effectivePrompt = prompt;
  let started: number;
  let preExistingNewest: string | undefined;
  let preSessionFile: string | undefined;
  let startOffset: number;
  let stored: string | undefined;
  let resolved: CanonicalRunModelResult;
  let model: string | undefined;
  let requestedThinking: string | undefined;
  let hb: RunHeartbeat;
  let child: ChildProcess;
  let killTree: (sig: NodeJS.Signals) => void;
  try {
    // A Discord session command (/compact, /branch ...) may hold this session: start after it (src/ompsession.ts).
    await waitSessionFree(key);
    if (stopped.delete(target.channelId)) {
      if (!hadActive) active.delete(target.channelId);
      turboLog({ file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "run-cancelled-before-spawn" }, "cancel", {
        key,
        waitMs: Date.now() - waitStarted,
      });
      return {
        result: {
          ok: false,
          timedOut: false,
          idle: false,
          cancelled: true,
          code: null,
          stdout: "",
          stderrTail: "",
          durationMs: Date.now() - waitStarted,
          startedAt: waitStarted,
        },
      };
    }
    cont = hasSession(key);
    started = Date.now();
    // Snapshot pre-run newest session file unconditionally before spawning so failed fresh turns
    // never observe a stale pre-existing session file from offset 0.
    preExistingNewest = newestSessionFile(dir) ?? undefined;
    preSessionFile = target.resumeFile ?? (cont && !target.fresh ? preExistingNewest : undefined);
    if (cont && !effectiveFresh && !target.resumeFile && preSessionFile && hasPoisonedAntigravityTosSession(preSessionFile)) {
      turboWarn(
        { file: "src/omp.ts", fn: "runOmpAttempt", channelId: target.channelId, runId: target.runId, label: "omp-poisoned-tos-session-reset" },
        "resetPoisonedSession",
        { key, sessionFile: preSessionFile },
      );
      resetSession(key);
      cont = false;
      preExistingNewest = undefined;
      preSessionFile = undefined;
    }
    stored = target.resumeFile ? storedModel(target.resumeFile) : undefined;
    const cfg = readOmpDefaultConfig();
    resolved = canonicalRunModel(target.model, cfg.rawDefault, stored);
    model = resolved.model;
    if (
      cont &&
      !effectiveFresh &&
      !target.resumeFile &&
      preSessionFile &&
      isAntigravityModel(model) &&
      hasAntigravityReplayLimitSession(preSessionFile)
    ) {
      turboWarn(
        { file: "src/omp.ts", fn: "runOmpAttempt", channelId: target.channelId, runId: target.runId, label: "omp-replay-limit-session-rotate" },
        "rotateReplayLimitSession",
        { key, sessionFile: preSessionFile, model },
      );
      effectiveFresh = true;
      preSessionFile = undefined;
      if (!effectivePrompt.startsWith("[Session auto-rotated:")) {
        effectivePrompt = `${replayLimitRotationNotice(key, {})}${effectivePrompt}`;
      }
    }
    startOffset = preSessionFile ? fileByteSize(preSessionFile) : 0;
    const usesOverlay = Boolean(model && (model.startsWith("unrestricted/") || needsIsolationOverlay(model)));
    requestedThinking = usesOverlay
      ? "off"
      : (extractThinkingArg(target.extraArgs) ??
        resolved.thinking ??
        (resolved.source === "config-default" ? cfg.defaultThinkingLevel : undefined));
    const ignoreFile = !cont || effectiveFresh ? preExistingNewest : undefined;
    // Created before spawn so it records the session file sizes this run starts from.
    hb = new RunHeartbeat(started, dir, target.resumeFile, model ?? stored, requestedThinking, ignoreFile, HOST_LABEL);
    turboLog({ file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-spawn" }, "spawn", {
      key,
      model,
      requestedThinking,
      stored,
      source: resolved.source,
      startOffset,
      cont,
      fresh: effectiveFresh,
      hasResumeFile: Boolean(target.resumeFile),
    });
    child = spawnSandboxed(key, cwd, [OMP_BIN, ...ompArgs(key, effectivePrompt, cont, target.resumeFile, model, target.extraArgs, effectiveFresh, resolved.thinking)], target);
    killTree = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {}
    };
    if (child.pid) {
      hb.pid = child.pid;
      heartbeats.set(target.channelId, hb);
    }
    active.set(target.channelId, () => {
      killTree("SIGTERM");
      setTimeout(() => killTree("SIGKILL"), 5_000).unref();
    });
  } catch (err) {
    if (!hadActive) active.delete(target.channelId);
    stopped.delete(target.channelId);
    heartbeats.delete(target.channelId);
    throw err;
  }
  const { promise, resolve: done } = Promise.withResolvers<RunOmpAttemptOutcome>();
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let finished = false;
  child.stdout!.on("data", (d: Buffer) => {
    if (stdout.length < 2_000_000) stdout += d.toString();
  });
  child.stderr!.on("data", (d: Buffer) => {
    stderr = (stderr + d.toString()).slice(-4000);
  });
  // Hard backstop in case --max-time does not end the process.
  const timer = setTimeout(() => {
    timedOut = true;
    killTree("SIGTERM");
    setTimeout(() => killTree("SIGKILL"), 10_000).unref();
  }, RUN_TIMEOUT_MS + 30_000);
  // Owner 2026-10-19: stop the run when its session log has not changed for IDLE_TIMEOUT_MS.
  // Small-context local models run with --no-session (no log to poll, src/omp.ts light path below),
  // so their activity never advances; the --max-time backstop above still ends them. Skip the idle
  // kill for them so a slow local turn is not cut off mid-reply (card inkling-local-model review).
  const idleApplies = !isSmallContextModel(model);
  let idle = false;
  const idleTimer = setInterval(() => {
    if (!idleApplies) return;
    let last = started;
    try {
      last = hb.activity();
    } catch {}
    if (Date.now() - last < IDLE_TIMEOUT_MS) return;
    idle = true;
    timedOut = true;
    clearInterval(idleTimer);
    killTree("SIGTERM");
    setTimeout(() => killTree("SIGKILL"), 10_000).unref();
  }, 15_000);
  const finish = (code: number | null) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    clearInterval(idleTimer);
    active.delete(target.channelId);
    heartbeats.delete(target.channelId);
    const cancelled = stopped.delete(target.channelId);
    const durationMs = Date.now() - started;
    // --max-time ends the session itself; a run that hit the limit counts as a timeout.
    if (durationMs >= RUN_TIMEOUT_MS) timedOut = true;
    let toolCalls: number | undefined;
    try {
      hb.activity(); // reads the last log lines
      toolCalls = hb.toolCalls;
    } catch {}
    const sessionFile = resolvePostRunSessionFile({
      resumeFile: target.resumeFile,
      cont,
      fresh: effectiveFresh,
      preExistingNewest,
      postNewest: newestSessionFile(dir) ?? undefined,
    });
    const effectiveStartOffset = sessionFile && sessionFile === preSessionFile ? startOffset : 0;
    const obs = sessionFile
      ? observeTurnFromOffset(sessionFile, effectiveStartOffset, {
          model: model ?? stored,
          thinking: requestedThinking,
        })
      : undefined;
    const effectiveModel = obs?.effectiveModel ?? model ?? stored;
    const effectiveThinking = obs?.effectiveThinking ?? requestedThinking;
    const fallbackEvents = obs?.fallbackEvents ?? [];
    const ok = code === 0 && !timedOut && !cancelled;
    if (fallbackEvents.length > 0) {
      turboWarn({ file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-model-fallback" }, "fallbackEvents", {
        key,
        requestedModel: resolved.model,
        observedModel: obs?.observedModel,
        fallbackEvents,
      });
    }
    turboLog({ file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-finish" }, "finish", {
      key,
      ok,
      code,
      timedOut,
      idle: idle && !cancelled,
      cancelled,
      durationMs,
      requestedModel: resolved.model,
      observedModel: obs?.observedModel,
      effectiveModel,
      observedThinking: obs?.observedThinking,
      effectiveThinking,
      startOffset: effectiveStartOffset,
      toolCalls,
      fallbackCount: fallbackEvents.length,
    });
    const sessionEndSize = sessionFile ? fileByteSize(sessionFile) : undefined;
    done({
      result: {
        ok,
        timedOut,
        idle: idle && !cancelled,
        cancelled,
        code,
        stdout: stdout.trim(),
        stderrTail: stderr.trim(),
        durationMs,
        model: effectiveModel,
        thinking: effectiveThinking,
        observedModel: obs?.observedModel,
        observedThinking: obs?.observedThinking,
        requestedModel: resolved.model,
        fallbackEvents,
        startOffset: effectiveStartOffset,
        toolCalls: toolCalls ?? obs?.toolCalls,
        sessionFile,
        startedAt: started,
      },
      lastErrorMessage: obs?.lastErrorMessage,
      lastErrorModel: obs?.lastErrorModel,
      lastStandaloneTosMessage: obs?.lastStandaloneTosMessage,
      lastStandaloneTosModel: obs?.lastStandaloneTosModel,
      sessionEndSize,
      effectiveFresh,
    });
  };
  child.on("error", (e) => {
    turboError({ file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-spawn-error" }, "spawnError", e);
    stderr += `\nspawn error: ${e.message}`;
    finish(null);
  });
  child.on("close", (code) => finish(code));
  return promise;
}

export async function runOmp(key: string, cwd: string, prompt: string, target: RunTarget, deps?: RunOmpDeps): Promise<RunResult> {
  const attempt = deps?.runAttempt ?? runOmpAttempt;
  const rollback = deps?.rollbackSession ?? rollbackPoisonedTurn;
  const effEnv = deps?.env ?? process.env;
  const checkQuota =
    deps?.checkAnthropicQuota ??
    ((targetModel: string, signal?: AbortSignal) => checkAnthropicQuotaAvailable(OMP_BIN, targetModel, signal));

  let activePrompt = prompt;
  let activeTarget = target;
  let accumulatedDurationMs = 0;
  let replayLimitRotated: RunResult["antigravityReplayLimitRotated"];
  let preflightFallback: RunResult["antigravityE2BigFallback"];
  let preflightEvent: FallbackEvent | undefined;
  let preflightQuotaDenied = false;

  // Card fix-agy-e2big-0005-live: pre-flight E2BIG guard before spawning omp on Antigravity.
  if (!isolatedTag(target.model) && !isSmallContextModel(target.model)) {
    const stored = target.resumeFile ? storedModel(target.resumeFile) : undefined;
    const cfgRawDefault = deps?.defaultModel !== undefined ? deps.defaultModel : readOmpDefaultConfig().rawDefault;
    const preResolved = canonicalRunModel(target.model, cfgRawDefault, stored);
    const effModel = preResolved.model;
    const threshold = e2bigContextThreshold(effEnv);
    if (effModel && isAntigravityModel(effModel) && !isSmallContextModel(effModel) && threshold > 0) {
      const ctxBytes = measureContextBytes(cwd, deps?.homeDir);
      const promptBytes = Buffer.byteLength(prompt, "utf8");
      const totalBytes = ctxBytes + promptBytes;
      if (totalBytes >= threshold) {
        const preStart = Date.now();
        let quotaOk: boolean | null = null;
        if (!deps?.checkAnthropicQuota) {
          const provPath = deps?.providersJsonPath ?? effEnv.MC_PROVIDERS_JSON ?? join(MC_DIR, "providers.json");
          quotaOk = readFastLocalAnthropicQuota(provPath);
          if (quotaOk === null && cachedAnthropicQuota && Date.now() - cachedAnthropicQuota.at < E2BIG_QUOTA_CACHE_TTL_MS) {
            quotaOk = cachedAnthropicQuota.ok;
          }
        }
        if (quotaOk === null) {
          const quotaAbort = new AbortController();
          const hadActive = active.has(target.channelId);
          if (!hadActive) {
            active.set(target.channelId, () => {
              stopped.add(target.channelId);
              quotaAbort.abort();
            });
          }
          try {
            quotaOk = await checkQuota(ANTIGRAVITY_DISABLED_FALLBACK_MODEL, quotaAbort.signal);
            if (!deps?.checkAnthropicQuota && !quotaAbort.signal.aborted) {
              cachedAnthropicQuota = { ok: quotaOk, at: Date.now() };
            }
          } catch {
            quotaOk = false;
          } finally {
            if (!hadActive) active.delete(target.channelId);
          }
          if (stopped.delete(target.channelId) || quotaAbort.signal.aborted) {
            return {
              ok: false,
              timedOut: false,
              idle: false,
              cancelled: true,
              code: null,
              stdout: "",
              stderrTail: "",
              durationMs: Date.now() - preStart,
              startedAt: preStart,
            };
          }
        }
        if (quotaOk) {
          activeTarget = { ...activeTarget, model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL };
          preflightFallback = {
            from: effModel,
            to: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            phase: "preflight",
            contextBytes: ctxBytes,
            promptBytes,
            thresholdBytes: threshold,
          };
          preflightEvent = {
            from: effModel,
            to: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            reason: "model-switch",
            at: Date.now(),
          };
          turboWarn(
            { file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-antigravity-e2big-preflight-fallback" },
            "e2bigPreflightSwitch",
            { key, fromModel: effModel, toModel: ANTIGRAVITY_DISABLED_FALLBACK_MODEL, ctxBytes, promptBytes, totalBytes, threshold },
          );
        } else {
          preflightQuotaDenied = true;
          turboWarn(
            { file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-antigravity-e2big-preflight-skipped" },
            "e2bigPreflightSkipped",
            { key, fromModel: effModel, ctxBytes, promptBytes, totalBytes, threshold },
          );
        }
      }
    }
  }

  let activeOutcome = await attempt(key, cwd, activePrompt, activeTarget);

  const replayLimit = detectAntigravityReplayLimitFailure(
    activeOutcome.result,
    activeOutcome.lastErrorMessage,
    activeOutcome.lastErrorModel,
  );
  if (replayLimit) {
    const rollbackStatus = rollback({
      sessionFile: activeOutcome.result.sessionFile,
      sessionDir: sessionDir(key),
      startOffset: activeOutcome.result.startOffset,
      expectedSize: activeOutcome.sessionEndSize,
      resumeFile: target.resumeFile,
    });
    if (rollbackStatus !== "skipped") {
      turboWarn(
        { file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-replay-limit-turn-rolled-back" },
        "rollback",
        { key, status: rollbackStatus, sessionFile: activeOutcome.result.sessionFile, startOffset: activeOutcome.result.startOffset },
      );
    }
    const survivingSessionFile = rollbackStatus === "unlinked" ? undefined : activeOutcome.result.sessionFile;

    if (target.fresh || target.resumeFile || activeOutcome.effectiveFresh) {
      const mergedStderr =
        activeOutcome.result.stderrTail && !ANTIGRAVITY_REPLAY_LIMIT_RE.test(activeOutcome.result.stderrTail)
          ? `${activeOutcome.result.stderrTail}\n${replayLimit.error}`
          : activeOutcome.result.stderrTail || replayLimit.error;
      return {
        ...activeOutcome.result,
        stderrTail: mergedStderr,
        sessionFile: survivingSessionFile,
      };
    }

    const prevFile = survivingSessionFile;
    replayLimitRotated = {
      ...(replayLimit.bytes !== undefined ? { bytes: replayLimit.bytes } : {}),
      ...(replayLimit.limit !== undefined ? { limit: replayLimit.limit } : {}),
      ...(prevFile ? { prevFile } : {}),
    };
    activePrompt = prompt.startsWith("[Session auto-rotated:")
      ? prompt
      : `${replayLimitRotationNotice(key, replayLimit)}${prompt}`;
    activeTarget = { ...target, fresh: true, resumeFile: undefined };
    turboWarn(
      { file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-antigravity-replay-limit-rotate" },
      "replayLimitRotate",
      { key, bytes: replayLimit.bytes, limit: replayLimit.limit, prevFile },
    );
    accumulatedDurationMs += activeOutcome.result.durationMs;
    activeOutcome = await attempt(key, cwd, activePrompt, activeTarget);
    const retryReplayLimit = detectAntigravityReplayLimitFailure(
      activeOutcome.result,
      activeOutcome.lastErrorMessage,
      activeOutcome.lastErrorModel,
    );
    if (retryReplayLimit) {
      const mergedStderr =
        activeOutcome.result.stderrTail && !ANTIGRAVITY_REPLAY_LIMIT_RE.test(activeOutcome.result.stderrTail)
          ? `${activeOutcome.result.stderrTail}\n${retryReplayLimit.error}`
          : activeOutcome.result.stderrTail || retryReplayLimit.error;
      activeOutcome = {
        ...activeOutcome,
        result: { ...activeOutcome.result, stderrTail: mergedStderr },
      };
    }
  }
  const attachMeta = (res: RunResult): RunResult => {
    const mergedEvents = preflightEvent
      ? [preflightEvent, ...(res.fallbackEvents ?? [])]
      : res.fallbackEvents;
    return {
      ...res,
      durationMs: accumulatedDurationMs + res.durationMs,
      ...(mergedEvents ? { fallbackEvents: mergedEvents } : {}),
      ...(replayLimitRotated ? { antigravityReplayLimitRotated: replayLimitRotated } : {}),
      ...(preflightFallback && !res.antigravityE2BigFallback ? { antigravityE2BigFallback: preflightFallback } : {}),
    };
  };

  const first = activeOutcome;
  const disabledErr = detectAntigravityDisabledFailure(
    first.result,
    first.lastErrorMessage,
    first.lastErrorModel,
    first.lastStandaloneTosMessage,
    first.lastStandaloneTosModel,
  );
  const e2bigErr = disabledErr
    ? null
    : detectAntigravityE2BigFailure(first.result, first.lastErrorMessage, first.lastErrorModel);
  const fallbackErr = disabledErr ?? e2bigErr;
  const fallbackKind: "disabled" | "e2big" = disabledErr ? "disabled" : "e2big";
  if (!fallbackErr) return attachMeta(first.result);

  const fromModel =
    first.lastErrorModel ??
    first.lastStandaloneTosModel ??
    first.result.observedModel ??
    first.result.model ??
    first.result.requestedModel ??
    "antigravity-cli";

  // Always roll back the poisoned turn before quota check/retry so even an unretried turn leaves history clean.
  const rollbackStatus = rollback({
    sessionFile: first.result.sessionFile,
    sessionDir: sessionDir(key),
    startOffset: first.result.startOffset,
    expectedSize: first.sessionEndSize,
    resumeFile: activeTarget.resumeFile,
  });
  if (rollbackStatus !== "skipped") {
    turboWarn(
      {
        file: "src/omp.ts",
        fn: "runOmp",
        channelId: target.channelId,
        runId: target.runId,
        label: fallbackKind === "e2big" ? "omp-poisoned-e2big-turn-rolled-back" : "omp-poisoned-tos-turn-rolled-back",
      },
      "rollback",
      { key, status: rollbackStatus, sessionFile: first.result.sessionFile, startOffset: first.result.startOffset },
    );
  }
  const survivingSessionFile = rollbackStatus === "unlinked" ? undefined : first.result.sessionFile;

  let quotaOk = false;
  if (fallbackKind === "e2big" && preflightQuotaDenied) {
    quotaOk = false;
  } else {
    // Keep ❌ Stop active during the quota check so a user cancel aborts both the subprocess and the fallback retry.
    const quotaAbort = new AbortController();
    const hadActive = active.has(target.channelId);
    if (!hadActive) {
      active.set(target.channelId, () => {
        stopped.add(target.channelId);
        quotaAbort.abort();
      });
    }
    try {
      quotaOk = await checkQuota(ANTIGRAVITY_DISABLED_FALLBACK_MODEL, quotaAbort.signal);
      if (!deps?.checkAnthropicQuota && !quotaAbort.signal.aborted) {
        cachedAnthropicQuota = { ok: quotaOk, at: Date.now() };
      }
    } catch {
      quotaOk = false;
    } finally {
      if (!hadActive) active.delete(target.channelId);
    }
    if (stopped.delete(target.channelId) || quotaAbort.signal.aborted) {
      return attachMeta({ ...first.result, ok: false, cancelled: true, sessionFile: survivingSessionFile });
    }
  }

  if (!quotaOk) {
    const matchRe = fallbackKind === "e2big" ? ANTIGRAVITY_E2BIG_RE : ANTIGRAVITY_DISABLED_RE;
    turboWarn(
      {
        file: "src/omp.ts",
        fn: "runOmp",
        channelId: target.channelId,
        runId: target.runId,
        label: fallbackKind === "e2big" ? "omp-antigravity-e2big-no-quota" : "omp-antigravity-disabled-no-quota",
      },
      "fallbackSkipped",
      { key, fromModel, toModel: ANTIGRAVITY_DISABLED_FALLBACK_MODEL, error: fallbackErr.slice(0, 200) },
    );
    const mergedStderr =
      first.result.stderrTail && !matchRe.test(first.result.stderrTail)
        ? `${first.result.stderrTail}\n${fallbackErr}`
        : first.result.stderrTail || fallbackErr;
    return attachMeta({
      ...first.result,
      ok: false,
      stdout: "",
      stderrTail: mergedStderr,
      sessionFile: survivingSessionFile,
    });
  }

  let retryTarget: RunTarget = { ...activeTarget, model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL };
  if (
    fallbackKind === "disabled" &&
    rollbackStatus === "skipped" &&
    survivingSessionFile &&
    hasPoisonedAntigravityTosSession(survivingSessionFile)
  ) {
    turboWarn(
      { file: "src/omp.ts", fn: "runOmp", channelId: target.channelId, runId: target.runId, label: "omp-poisoned-tos-rollback-skipped-fresh-retry" },
      "freshRetry",
      { key, sessionFile: survivingSessionFile },
    );
    retryTarget = { ...retryTarget, fresh: true, resumeFile: undefined };
  }

  turboWarn(
    {
      file: "src/omp.ts",
      fn: "runOmp",
      channelId: target.channelId,
      runId: target.runId,
      label: fallbackKind === "e2big" ? "omp-antigravity-e2big-fallback" : "omp-antigravity-disabled-fallback",
    },
    "fallbackSwitch",
    { key, fromModel, toModel: ANTIGRAVITY_DISABLED_FALLBACK_MODEL, error: fallbackErr.slice(0, 200) },
  );
  const fallbackAt = Date.now();
  const second = await attempt(key, cwd, activePrompt, retryTarget);
  const fallbackEvent: FallbackEvent = {
    from: fromModel,
    to: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
    reason: "error-fallback",
    at: fallbackAt,
  };
  return attachMeta({
    ...second.result,
    durationMs: first.result.durationMs + second.result.durationMs,
    fallbackEvents: [...(first.result.fallbackEvents ?? []), fallbackEvent, ...(second.result.fallbackEvents ?? [])],
    ...(fallbackKind === "e2big"
      ? {
          antigravityE2BigFallback: {
            from: fromModel,
            to: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            phase: "runtime" as const,
            error: fallbackErr.slice(0, 200),
          },
        }
      : {
          antigravityDisabledFallback: {
            from: fromModel,
            to: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            error: fallbackErr.slice(0, 200),
          },
        }),
  });
}
