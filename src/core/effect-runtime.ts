/**
 * Typed Effect v4 runtime utilities for the OMP Discord bot.
 *
 * Narrow approved scope (P1-1 architecture boundary — do not mix Effect into ordinary Discord handlers):
 * - Atomic JSON persistence (`atomicWriteJsonEffect`: unique temp file + fsync + rename, zero .tmp races)
 * - Safe JSON reads (`readJsonSafeEffect`: loud turboError + `.corrupt-<ts>` backup, never silently wipes)
 * - Detached process-group cleanup (`execCommandEffect`: acquireRelease + ensuring)
 * - Bounded exponential retry (`withRetryEffect`: Effect.retry + Schedule.exponential + turboWarn)
 * - Typed domain errors & logged safe steps (`Data.TaggedError`, `runBotEffect`, `safeStepEffect`)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { Data, Duration, Effect, Exit, Schedule } from "effect";
import { createEffectTurboLoggerLayer, turboError, turboHub, turboWarn, type TurboLogHub, type TurboLogMeta } from "./turbo-log.ts";

// ---------------------------------------------------------------------------
// Typed Effect v4 Domain Errors
// ---------------------------------------------------------------------------

export class OmpProcessError extends Data.TaggedError("OmpProcessError")<{
  readonly message: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly code?: number | string | null;
  readonly signal?: string | null;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly cause?: unknown;
}> {}

export class DiscordDeliveryError extends Data.TaggedError("DiscordDeliveryError")<{
  readonly message: string;
  readonly channelId?: string;
  readonly messageId?: string;
  readonly status?: number;
  readonly retryable?: boolean;
  readonly cause?: unknown;
}> {}

export class StateStoreError extends Data.TaggedError("StateStoreError")<{
  readonly message: string;
  readonly path?: string;
  readonly code?: string;
  readonly backupPath?: string;
  readonly cause?: unknown;
}> {}

export class FmCliError extends Data.TaggedError("FmCliError")<{
  readonly message: string;
  readonly command?: string;
  readonly code?: number | string | null;
  readonly stderr?: string;
  readonly cause?: unknown;
}> {}

export class HerdrError extends Data.TaggedError("HerdrError")<{
  readonly message: string;
  readonly workspace?: string;
  readonly tab?: string;
  readonly code?: number | string | null;
  readonly cause?: unknown;
}> {}

export class JudgeError extends Data.TaggedError("JudgeError")<{
  readonly message: string;
  readonly model?: string;
  readonly status?: number;
  readonly cause?: unknown;
}> {}

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly message: string;
  readonly path?: string;
  readonly key?: string;
  readonly cause?: unknown;
}> {}

export class ValidationError extends Data.TaggedError("ValidationError")<{
  readonly message: string;
  readonly field?: string;
  readonly expected?: string;
  readonly actual?: unknown;
  readonly cause?: unknown;
}> {}

export class TimeoutError extends Data.TaggedError("TimeoutError")<{
  readonly message: string;
  readonly timeoutMs: number;
  readonly command?: string;
  readonly label?: string;
  readonly cause?: unknown;
}> {}

export class CancelledError extends Data.TaggedError("CancelledError")<{
  readonly message: string;
  readonly reason?: string;
  readonly command?: string;
  readonly cause?: unknown;
}> {}

export type BotDomainError =
  | OmpProcessError
  | DiscordDeliveryError
  | StateStoreError
  | FmCliError
  | HerdrError
  | JudgeError
  | ConfigError
  | ValidationError
  | TimeoutError
  | CancelledError;

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

/** Runs an Effect with the TurboLogHub Effect v4 Logger layer provided. */
export function runBotEffect<A, E>(
  effect: Effect.Effect<A, E, never>,
  hub: TurboLogHub = turboHub,
): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(createEffectTurboLoggerLayer(hub))));
}

/** Runs an Effect and returns its Exit without throwing, with TurboLogHub logger provided. */
export function runBotEffectExit<A, E>(
  effect: Effect.Effect<A, E, never>,
  hub: TurboLogHub = turboHub,
): Promise<Exit.Exit<A, E>> {
  return Effect.runPromiseExit(effect.pipe(Effect.provide(createEffectTurboLoggerLayer(hub))));
}

// ---------------------------------------------------------------------------
// Atomic JSON Write & Safe JSON Read
// ---------------------------------------------------------------------------

export interface AtomicWriteJsonOptions {
  mode?: number;
  pretty?: boolean;
  hub?: TurboLogHub;
}

/**
 * Atomically writes JSON to `filePath` via a unique PID+random temp file,
 * fsyncSync, and renameSync. Cleans up the temp file on any error.
 */
export function atomicWriteJsonEffect(
  filePath: string,
  data: unknown,
  opts: AtomicWriteJsonOptions = {},
): Effect.Effect<void, StateStoreError> {
  return Effect.suspend(() => {
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    const mode = opts.mode ?? 0o600;
    const pretty = opts.pretty ?? true;
    const hub = opts.hub ?? turboHub;

    let fd: number | null = null;
    try {
      mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
      const payload = `${pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data)}\n`;
      if (payload === "undefined\n") {
        throw new Error("Cannot serialize undefined as JSON");
      }

      fd = openSync(tmpPath, "w", mode);
      const buf = Buffer.from(payload, "utf8");
      let written = 0;
      while (written < buf.length) {
        written += writeSync(fd, buf, written, buf.length - written);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;

      renameSync(tmpPath, filePath);
      return Effect.succeed(undefined);
    } catch (cause) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close error during cleanup
        }
      }
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore temp cleanup error
      }
      const err = new StateStoreError({
        message: `Failed atomic JSON write to ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        path: filePath,
        code: "ATOMIC_WRITE_FAILED",
        cause,
      });
      turboError({ fn: "atomicWriteJsonEffect", label: "atomic-write-failed" }, "error", err, undefined, hub);
      return Effect.fail(err);
    }
  });
}

export interface ReadJsonSafeOptions {
  backupCorrupt?: boolean;
  label?: string;
  hub?: TurboLogHub;
}

function getErrnoCode(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
    return err.code;
  }
  return undefined;
}

/**
 * Safely reads and validates a JSON file.
 * On corrupt JSON or validation failure, NEVER silently wipes the file:
 * copies it to `${filePath}.corrupt-${Date.now()}-${randomHex}`, logs a loud `turboError`,
 * and fails with `StateStoreError`.
 */
export function readJsonSafeEffect<T>(
  filePath: string,
  validator: (raw: unknown) => T,
  opts: ReadJsonSafeOptions = {},
): Effect.Effect<T, StateStoreError> {
  return Effect.suspend(() => {
    const hub = opts.hub ?? turboHub;
    const label = opts.label ?? "readJsonSafe";
    const backupCorrupt = opts.backupCorrupt ?? true;

    let rawText: string;
    try {
      rawText = readFileSync(filePath, "utf8");
    } catch (cause) {
      const code = getErrnoCode(cause) ?? "READ_FAILED";
      const err = new StateStoreError({
        message: `Failed to read JSON file ${filePath}: ${cause instanceof Error ? cause.message : String(cause)}`,
        path: filePath,
        code,
        cause,
      });
      if (code !== "ENOENT") {
        turboError({ fn: "readJsonSafeEffect", label }, "readError", err, undefined, hub);
      }
      return Effect.fail(err);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (cause) {
      let backupPath: string | undefined;
      if (backupCorrupt) {
        backupPath = `${filePath}.corrupt-${Date.now()}-${randomBytes(2).toString("hex")}`;
        try {
          copyFileSync(filePath, backupPath);
          try {
            chmodSync(backupPath, 0o600);
          } catch {
            // Best-effort chmod on non-POSIX filesystems
          }
        } catch {
          backupPath = undefined;
        }
      }
      const err = new StateStoreError({
        message: `Corrupt JSON in ${filePath}${backupPath ? ` (backed up to ${backupPath})` : ""}: ${cause instanceof Error ? cause.message : String(cause)}`,
        path: filePath,
        code: "CORRUPT_JSON",
        ...(backupPath !== undefined ? { backupPath } : {}),
        cause,
      });
      turboError(
        { fn: "readJsonSafeEffect", label: `${label}:corrupt-json` },
        "corruptFile",
        { path: filePath, backupPath, error: cause },
        undefined,
        hub,
      );
      return Effect.fail(err);
    }

    try {
      const validated = validator(parsed);
      return Effect.succeed(validated);
    } catch (cause) {
      let backupPath: string | undefined;
      if (backupCorrupt) {
        backupPath = `${filePath}.corrupt-${Date.now()}-${randomBytes(2).toString("hex")}`;
        try {
          copyFileSync(filePath, backupPath);
          try {
            chmodSync(backupPath, 0o600);
          } catch {
            // Best-effort chmod on non-POSIX filesystems
          }
        } catch {
          backupPath = undefined;
        }
      }
      const err = new StateStoreError({
        message: `Invalid JSON schema in ${filePath}${backupPath ? ` (backed up to ${backupPath})` : ""}: ${cause instanceof Error ? cause.message : String(cause)}`,
        path: filePath,
        code: "INVALID_SCHEMA",
        ...(backupPath !== undefined ? { backupPath } : {}),
        cause,
      });
      turboError(
        { fn: "readJsonSafeEffect", label: `${label}:invalid-schema` },
        "invalidFile",
        { path: filePath, backupPath, error: cause },
        undefined,
        hub,
      );
      return Effect.fail(err);
    }
  });
}

// ---------------------------------------------------------------------------
// Process Execution with Scoped Tree Cleanup
// ---------------------------------------------------------------------------

export interface ExecCommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  killTree?: boolean;
  killGraceMs?: number;
  input?: string;
  maxOutputBytes?: number;
  allowNonZero?: boolean;
  hub?: TurboLogHub;
}

export interface ExecCommandResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MB
const DEFAULT_KILL_GRACE_MS = 150;

function signalProcessTarget(child: ChildProcess, killTree: boolean, sig: NodeJS.Signals): boolean {
  const pid = child.pid;
  if (!pid) return false;
  if (killTree && process.platform !== "win32") {
    try {
      process.kill(-pid, sig);
      return true;
    } catch (err) {
      if (getErrnoCode(err) === "ESRCH") {
        // Group gone; fall through to direct pid just in case
      }
    }
  }
  try {
    child.kill(sig);
    return true;
  } catch {
    return false;
  }
}

function isProcessGroupAlive(child: ChildProcess, killTree: boolean): boolean {
  const pid = child.pid;
  if (!pid) return false;
  if (killTree && process.platform !== "win32") {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === "EPERM") return true;
      return false;
    }
  }
  return child.exitCode === null && child.signalCode === null;
}

function sleepMs(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

async function terminateChildTree(child: ChildProcess, killTree: boolean, graceMs: number): Promise<void> {
  if (!child.pid) return;
  if (!isProcessGroupAlive(child, killTree)) return;

  signalProcessTarget(child, killTree, "SIGTERM");

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(child, killTree)) return;
    await sleepMs(15);
  }

  if (isProcessGroupAlive(child, killTree)) {
    signalProcessTarget(child, killTree, "SIGKILL");
    // Give kernel a brief moment to reap/signal
    await sleepMs(15);
  }
}

/**
 * Spawns a child process inside `Effect.acquireRelease`.
 * On timeout, failure, or fiber interruption, kills the entire detached process
 * group (`SIGTERM`, then `SIGKILL` after grace period) with zero leaks.
 */
export function execCommandEffect(
  cmd: string,
  args: readonly string[] = [],
  opts: ExecCommandOptions = {},
): Effect.Effect<ExecCommandResult, OmpProcessError | TimeoutError | CancelledError> {
  const killTree = opts.killTree ?? true;
  const killGraceMs = Math.max(20, opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS);
  const maxOutputBytes = Math.max(1024, opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const allowNonZero = opts.allowNonZero ?? false;
  const hub = opts.hub ?? turboHub;

  return Effect.scoped(
    Effect.gen(function* () {
      const startedAt = Date.now();
      let timer: NodeJS.Timeout | null = null;
      let killedByCleanup = false;

      const clearTimer = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };

      const child = yield* Effect.acquireRelease(
        Effect.try({
          try: () =>
            spawn(cmd, [...args], {
              cwd: opts.cwd,
              env: opts.env,
              detached: killTree && process.platform !== "win32",
              stdio: ["pipe", "pipe", "pipe"],
            }),
          catch: (cause) => {
            const err = new OmpProcessError({
              message: `Failed to spawn "${cmd}": ${cause instanceof Error ? cause.message : String(cause)}`,
              command: cmd,
              args,
              code: getErrnoCode(cause) ?? null,
              cause,
            });
            turboError({ fn: "execCommandEffect", label: "spawn-error" }, "error", err, undefined, hub);
            return err;
          },
        }),
        (proc) =>
          Effect.promise(async () => {
            clearTimer();
            killedByCleanup = true;
            await terminateChildTree(proc, killTree, killGraceMs);
          }),
      );

      return yield* Effect.callback<ExecCommandResult, OmpProcessError | TimeoutError | CancelledError>(
        (resume) => {
          let settled = false;
          let timedOut = false;
          let stdoutBytes = 0;
          let stderrBytes = 0;
          const stdoutChunks: Buffer[] = [];
          const stderrChunks: Buffer[] = [];

          const finish = (eff: Effect.Effect<ExecCommandResult, OmpProcessError | TimeoutError | CancelledError>) => {
            if (settled) return;
            settled = true;
            clearTimer();
            resume(eff);
          };

          const appendChunk = (chunks: Buffer[], currentBytes: number, chunk: Buffer): number => {
            if (currentBytes >= maxOutputBytes) return currentBytes;
            const remaining = maxOutputBytes - currentBytes;
            if (chunk.length <= remaining) {
              chunks.push(chunk);
              return currentBytes + chunk.length;
            }
            chunks.push(chunk.subarray(0, remaining));
            return maxOutputBytes;
          };

          child.stdout?.on("data", (chunk: Buffer) => {
            stdoutBytes = appendChunk(stdoutChunks, stdoutBytes, chunk);
          });

          child.stderr?.on("data", (chunk: Buffer) => {
            stderrBytes = appendChunk(stderrChunks, stderrBytes, chunk);
          });

          child.on("error", (cause) => {
            const err = new OmpProcessError({
              message: `Failed to spawn "${cmd}": ${cause.message}`,
              command: cmd,
              args,
              code: getErrnoCode(cause) ?? null,
              cause,
            });
            turboError({ fn: "execCommandEffect", label: "spawn-error" }, "error", err, undefined, hub);
            finish(Effect.fail(err));
          });

          child.on("close", (code, signal) => {
            const durationMs = Date.now() - startedAt;
            const stdout = Buffer.concat(stdoutChunks).toString("utf8");
            const stderr = Buffer.concat(stderrChunks).toString("utf8");

            if (timedOut) {
              finish(
                Effect.fail(
                  new TimeoutError({
                    message: `Command "${cmd}" timed out after ${opts.timeoutMs}ms`,
                    timeoutMs: opts.timeoutMs ?? 0,
                    command: cmd,
                  }),
                ),
              );
              return;
            }

            if (killedByCleanup && code !== 0) {
              finish(
                Effect.fail(
                  new CancelledError({
                    message: `Command "${cmd}" was cancelled`,
                    command: cmd,
                    reason: signal ?? "interrupted",
                  }),
                ),
              );
              return;
            }

            if (!allowNonZero && code !== 0) {
              finish(
                Effect.fail(
                  new OmpProcessError({
                    message: `Command "${cmd}" exited with code ${code ?? "null"}${signal ? ` (signal ${signal})` : ""}`,
                    command: cmd,
                    args,
                    code,
                    signal,
                    stdout,
                    stderr,
                  }),
                ),
              );
              return;
            }

            finish(
              Effect.succeed({
                exitCode: code,
                signal,
                stdout,
                stderr,
                durationMs,
              }),
            );
          });

          if (child.stdin) {
            child.stdin.on("error", () => {
              // Ignore EPIPE when child exits before consuming stdin
            });
            if (opts.input !== undefined) {
              child.stdin.write(opts.input);
            }
            child.stdin.end();
          }

          if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
            timer = setTimeout(() => {
              if (settled) return;
              timedOut = true;
              const timeoutMs = opts.timeoutMs!;
              turboWarn(
                { fn: "execCommandEffect", label: "command-timeout" },
                "timeout",
                { cmd, args, timeoutMs, pid: child.pid },
                undefined,
                hub,
              );
              finish(
                Effect.fail(
                  new TimeoutError({
                    message: `Command "${cmd}" timed out after ${timeoutMs}ms`,
                    timeoutMs,
                    command: cmd,
                  }),
                ),
              );
            }, opts.timeoutMs);
          }

          return Effect.sync(clearTimer);
        },
      );
    }),
  );
}

// ---------------------------------------------------------------------------
// Retry with Exponential Backoff & Structured Warnings
// ---------------------------------------------------------------------------

export interface WithRetryOptions<E> {
  times: number;
  baseDelayMs: number;
  label: string;
  while?: (err: E) => boolean;
  hub?: TurboLogHub;
}

/**
 * Retries a failing Effect using Effect v4 `Effect.retry` + `Schedule.exponential`,
 * logging each retry attempt via `turboWarn`.
 */
export function withRetryEffect<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  opts: WithRetryOptions<E>,
): Effect.Effect<A, E, R> {
  return Effect.suspend(() => {
    const maxRetries = Math.max(0, opts.times);
    const baseDelayMs = Math.max(1, opts.baseDelayMs);
    const hub = opts.hub ?? turboHub;
    let retryCount = 0;

    return Effect.retry(effect, {
      times: maxRetries,
      schedule: Schedule.exponential(Duration.millis(baseDelayMs)),
      while: (err: E) => {
        const shouldRetry = opts.while ? opts.while(err) : true;
        if (shouldRetry && retryCount < maxRetries) {
          retryCount++;
          turboWarn(
            { fn: "withRetryEffect", label: opts.label },
            "retry",
            {
              label: opts.label,
              attempt: retryCount,
              maxRetries,
              nextDelayMs: baseDelayMs * 2 ** (retryCount - 1),
              error: err,
            },
            `${opts.label} retry ${retryCount}/${maxRetries}`,
            hub,
          );
        }
        return shouldRetry;
      },
    });
  });
}

// ---------------------------------------------------------------------------
// Safe Step Wrappers (Zero Silent Catch)
// ---------------------------------------------------------------------------

export interface SafeStepOptions {
  hub?: TurboLogHub;
  level?: "WARN" | "ERROR";
}

/**
 * Executes a sync or async thunk, never silently swallowing errors:
 * logs structured `turboError` (or `turboWarn`) and returns `A | undefined`.
 */
export function safeStepEffect<A>(
  meta: TurboLogMeta,
  label: string,
  thunk: () => A | Promise<A>,
  opts: SafeStepOptions = {},
): Effect.Effect<A | undefined, never> {
  const hub = opts.hub ?? turboHub;
  const level = opts.level ?? "ERROR";

  return Effect.promise(async () => {
    try {
      return await thunk();
    } catch (err) {
      if (level === "WARN") {
        turboWarn({ ...meta, label }, "stepError", err, label, hub);
      } else {
        turboError({ ...meta, label }, "stepError", err, label, hub);
      }
      return undefined;
    }
  });
}

/**
 * Executes a sync or async thunk, logging structured `turboError`/`turboWarn` on
 * failure and returning a typed Effect `Exit<A, unknown>`.
 */
export function safeStepExitEffect<A>(
  meta: TurboLogMeta,
  label: string,
  thunk: () => A | Promise<A>,
  opts: SafeStepOptions = {},
): Effect.Effect<Exit.Exit<A, unknown>, never> {
  const hub = opts.hub ?? turboHub;
  const level = opts.level ?? "ERROR";

  return Effect.promise(async () => {
    try {
      const value = await thunk();
      return Exit.succeed(value);
    } catch (err) {
      if (level === "WARN") {
        turboWarn({ ...meta, label }, "stepError", err, label, hub);
      } else {
        turboError({ ...meta, label }, "stepError", err, label, hub);
      }
      return Exit.fail(err);
    }
  });
}
