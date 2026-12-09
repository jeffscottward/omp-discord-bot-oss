/**
 * Expansive Turbo Console Logger + Ring Buffer + Rotating NDJSON Disk File +
 * Live SSE Subscriber Hub + XState v5 inspect() bridge + Effect v4 Logger.layer.
 *
 * Every emitted string, value, state context, and stack trace is deeply redacted
 * via src/core/redact.ts before formatting, storing, writing to disk, or broadcasting.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Cause, Logger } from "effect";
import type * as Layer from "effect/Layer";
import type { InspectionEvent } from "xstate";
import { STATE_DIR } from "../config.ts";
import { redactString, redactValue } from "./redact.ts";

export type TurboLogLevel = "TRACE" | "DEBUG" | "INFO" | "WARN" | "ERROR" | "STATE";
export type TurboLogPrivacy = "standard" | "sensitive";

export interface TurboLogMeta {
  file?: string;
  line?: number;
  fn?: string;
  label?: string;
  level?: TurboLogLevel;
  privacy?: TurboLogPrivacy;
  machineId?: string;
  actorId?: string;
  prevState?: string;
  nextState?: string;
  eventType?: string;
  stateContext?: unknown;
  jobId?: string;
  channelId?: string;
  runId?: string;
  cardId?: string;
  stack?: string;
}

export interface TurboLogStateMeta extends TurboLogMeta {
  machineId?: string;
  actorId?: string;
  prevState?: string;
  nextState?: string;
  eventType?: string;
  stateContext?: unknown;
  varName?: string;
  value?: unknown;
}

export interface TurboLogEmitInput extends TurboLogMeta {
  level: TurboLogLevel;
  varName: string;
  value: unknown;
  label?: string;
  /** Skip stdout/stderr console output for this entry (e.g. when mirroring an existing console.log call). */
  suppressConsole?: boolean;
}

export interface TurboLogEntry {
  seq: number;
  ts: string;
  epochMs: number;
  level: TurboLogLevel;
  file: string;
  line: number;
  fn: string;
  varName: string;
  label: string;
  value: unknown;
  formatted: string;
  machineId?: string;
  actorId?: string;
  prevState?: string;
  nextState?: string;
  eventType?: string;
  stateContext?: unknown;
  jobId?: string;
  channelId?: string;
  runId?: string;
  cardId?: string;
  stack?: string;
  privacy: TurboLogPrivacy;
}

export interface TurboLogQuery {
  afterSeq?: number;
  level?: TurboLogLevel | string;
  machineId?: string;
  file?: string;
  fn?: string;
  jobId?: string;
  channelId?: string;
  runId?: string;
  cardId?: string;
  q?: string;
  limit?: number;
}

export interface TurboLogStats {
  totalEmitted: number;
  buffered: number;
  dropped: number;
  subscribers: number;
  levelCounts: Record<TurboLogLevel, number>;
  startedAt: string;
}

export interface TurboLogHubOptions {
  maxEntries?: number;
  diskPath?: string | null;
  maxFileBytes?: number;
  maxRotatedFiles?: number;
  console?: boolean;
  repoRoot?: string;
}

export type TurboLogSubscriber = (entry: TurboLogEntry) => void;

const DEFAULT_MAX_ENTRIES = 5_000;
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_ROTATED_FILES = 3;
const DEFAULT_QUERY_LIMIT = 200;
export const MAX_QUERY_LIMIT = 2_000;
const COMPACT_VALUE_MAX_LEN = 500;
const SENSITIVE_PLACEHOLDER = "[SENSITIVE-REDACTED]";

const DEFAULT_REPO_ROOT = resolve(import.meta.dir, "../..");

export function isTestRuntime(): boolean {
  if (process.env.NODE_ENV === "test" || Boolean(process.env.BUN_TEST)) return true;
  if (process.argv.some((arg) => arg === "test" || /\.test\.[cm]?[jt]sx?$/.test(arg))) {
    return true;
  }
  return false;
}

function emptyLevelCounts(): Record<TurboLogLevel, number> {
  return {
    TRACE: 0,
    DEBUG: 0,
    INFO: 0,
    WARN: 0,
    ERROR: 0,
    STATE: 0,
  };
}

function normalizeFilePath(rawFile: string, repoRoot: string): string {
  let file = rawFile.trim();
  if (file.startsWith("file://")) {
    try {
      file = new URL(file).pathname;
    } catch {
      file = file.slice("file://".length);
    }
  }
  if (file.startsWith("/") || /^[A-Za-z]:[\\/]/.test(file)) {
    const rel = relative(repoRoot, file).replace(/\\/g, "/");
    if (rel && !rel.startsWith("..")) {
      return rel;
    }
  }
  return file.replace(/\\/g, "/");
}

interface CallSite {
  file: string;
  line: number;
  fn: string;
}

function extractCallSite(repoRoot: string): CallSite {
  const stack = new Error().stack;
  if (!stack) return { file: "unknown", line: 0, fn: "anonymous" };

  const lines = stack.split("\n").slice(1);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("at ")) continue;
    // Skip frames belonging to this logger module or runtime internals.
    if (
      line.includes("turbo-log.ts") ||
      line.includes("node:") ||
      line.includes("bun:") ||
      line.includes("[native code]") ||
      /node_modules[\\/](?:xstate|effect)(?:[\\/]|$)/.test(line)
    ) {
      continue;
    }

    // Format 1: "at fnName (/abs/path/file.ts:123:45)" or "at async fnName (file:///...:123:45)"
    const withFn = line.match(/^at\s+(?:async\s+)?(.+?)\s+\((.+?):(\d+):(\d+)\)$/);
    if (withFn) {
      return {
        fn: withFn[1]!.trim() || "anonymous",
        file: normalizeFilePath(withFn[2]!, repoRoot),
        line: Number.parseInt(withFn[3]!, 10) || 0,
      };
    }

    // Format 2: "at /abs/path/file.ts:123:45"
    const bare = line.match(/^at\s+(?:async\s+)?(.+?):(\d+):(\d+)$/);
    if (bare) {
      return {
        fn: "anonymous",
        file: normalizeFilePath(bare[1]!, repoRoot),
        line: Number.parseInt(bare[2]!, 10) || 0,
      };
    }
  }

  return { file: "unknown", line: 0, fn: "anonymous" };
}

function toCompactValue(value: unknown): string {
  let raw: string;
  if (typeof value === "string") {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value) ?? String(value);
    } catch {
      raw = String(value);
    }
  }
  const singleLine = raw.replace(/\r?\n/g, "\\n");
  if (singleLine.length <= COMPACT_VALUE_MAX_LEN) return singleLine;
  return `${singleLine.slice(0, COMPACT_VALUE_MAX_LEN)}…`;
}

function buildMetaTail(entry: Omit<TurboLogEntry, "formatted">): string {
  const parts: string[] = [];
  if (entry.machineId) parts.push(`machine=${entry.machineId}`);
  if (entry.actorId) parts.push(`actor=${entry.actorId}`);
  if (entry.prevState !== undefined || entry.nextState !== undefined) {
    parts.push(`state=${entry.prevState ?? "?"}->${entry.nextState ?? "?"}`);
  }
  if (entry.eventType) parts.push(`event=${entry.eventType}`);
  if (entry.jobId) parts.push(`job=${entry.jobId}`);
  if (entry.channelId) parts.push(`ch=${entry.channelId}`);
  if (entry.runId) parts.push(`run=${entry.runId}`);
  if (entry.cardId) parts.push(`card=${entry.cardId}`);
  if (entry.privacy === "sensitive") parts.push("privacy=sensitive");
  return parts.length > 0 ? ` | ${parts.join(" ")}` : "";
}

function formatTurboLine(entry: Omit<TurboLogEntry, "formatted">): string {
  const compactValue = toCompactValue(entry.value);
  const metaTail = buildMetaTail(entry);
  return `🚀 [${entry.ts}] [${entry.level}] [${entry.file}:${entry.line}] [${entry.fn}] (${entry.label}) ➜ ${entry.varName}: ${compactValue}${metaTail}`;
}

function redactOptString(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  return redactString(s);
}

export class TurboLogHub {
  private readonly maxEntries: number;
  private diskPath: string | null;
  private readonly maxFileBytes: number;
  private readonly maxRotatedFiles: number;
  private writeConsole: boolean;
  private readonly repoRoot: string;

  private readonly buffer: TurboLogEntry[] = [];
  private readonly subscribers = new Set<TurboLogSubscriber>();
  private readonly levelCounts: Record<TurboLogLevel, number> = emptyLevelCounts();
  private readonly startedAt: string = new Date().toISOString();

  private seq = 0;
  private totalEmitted = 0;
  private dropped = 0;
  private diskBytesKnown = false;
  private currentDiskBytes = 0;

  constructor(opts: TurboLogHubOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
    this.diskPath = opts.diskPath === undefined ? null : opts.diskPath;
    this.maxFileBytes = Math.max(256, opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxRotatedFiles = Math.max(1, opts.maxRotatedFiles ?? DEFAULT_MAX_ROTATED_FILES);
    this.writeConsole = opts.console ?? false;
    this.repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  }

  /** Reconfigures the disk NDJSON destination or console mirroring at startup. */
  configure(opts: { diskPath?: string | null; console?: boolean }): void {
    if (opts.diskPath !== undefined && opts.diskPath !== this.diskPath) {
      this.diskPath = opts.diskPath;
      this.diskBytesKnown = false;
      this.currentDiskBytes = 0;
    }
    if (opts.console !== undefined) {
      this.writeConsole = opts.console;
    }
  }

  emit(input: TurboLogEmitInput): TurboLogEntry {
    const needCallSite = !input.file || input.line === undefined || !input.fn;
    const callSite = needCallSite ? extractCallSite(this.repoRoot) : null;

    const epochMs = Date.now();
    const ts = new Date(epochMs).toISOString();
    const privacy: TurboLogPrivacy = input.privacy ?? "standard";

    const file = redactString(
      input.file ? normalizeFilePath(input.file, this.repoRoot) : (callSite?.file ?? "unknown"),
    );
    const line = input.line ?? callSite?.line ?? 0;
    const fn = redactString(input.fn ?? callSite?.fn ?? "anonymous");
    const varName = redactString(input.varName || "value");
    const label = redactString(input.label ?? input.varName ?? input.level.toLowerCase());

    const safeValue = privacy === "sensitive" ? SENSITIVE_PLACEHOLDER : redactValue(input.value);
    const safeStateContext =
      input.stateContext === undefined
        ? undefined
        : privacy === "sensitive"
          ? SENSITIVE_PLACEHOLDER
          : redactValue(input.stateContext);

    const seq = ++this.seq;
    const base: Omit<TurboLogEntry, "formatted"> = {
      seq,
      ts,
      epochMs,
      level: input.level,
      file,
      line,
      fn,
      varName,
      label,
      value: safeValue,
      privacy,
      ...(input.machineId !== undefined ? { machineId: redactOptString(input.machineId) } : {}),
      ...(input.actorId !== undefined ? { actorId: redactOptString(input.actorId) } : {}),
      ...(input.prevState !== undefined ? { prevState: redactOptString(input.prevState) } : {}),
      ...(input.nextState !== undefined ? { nextState: redactOptString(input.nextState) } : {}),
      ...(input.eventType !== undefined ? { eventType: redactOptString(input.eventType) } : {}),
      ...(safeStateContext !== undefined ? { stateContext: safeStateContext } : {}),
      ...(input.jobId !== undefined ? { jobId: redactOptString(input.jobId) } : {}),
      ...(input.channelId !== undefined ? { channelId: redactOptString(input.channelId) } : {}),
      ...(input.runId !== undefined ? { runId: redactOptString(input.runId) } : {}),
      ...(input.cardId !== undefined ? { cardId: redactOptString(input.cardId) } : {}),
      ...(input.stack !== undefined ? { stack: redactOptString(input.stack) } : {}),
    };

    const entry: TurboLogEntry = {
      ...base,
      formatted: formatTurboLine(base),
    };

    this.totalEmitted++;
    this.levelCounts[entry.level] = (this.levelCounts[entry.level] ?? 0) + 1;

    if (this.buffer.length >= this.maxEntries) {
      this.buffer.shift();
      this.dropped++;
    }
    this.buffer.push(entry);

    if (this.writeConsole && !input.suppressConsole) {
      if (entry.level === "ERROR") {
        console.error(entry.formatted);
      } else if (entry.level === "WARN") {
        console.warn(entry.formatted);
      } else {
        console.log(entry.formatted);
      }
    }

    if (this.diskPath) {
      this.writeDiskLine(entry);
    }

    for (const sub of this.subscribers) {
      try {
        sub(entry);
      } catch {
        // Never allow a faulty SSE subscriber to break logging
      }
    }

    return entry;
  }

  subscribe(fn: TurboLogSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  query(q: TurboLogQuery = {}): TurboLogEntry[] {
    const levelSet =
      q.level && q.level.trim().length > 0
        ? new Set(
            q.level
              .split(",")
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean),
          )
        : null;

    const fileNeedle = q.file ? q.file.toLowerCase() : null;
    const fnNeedle = q.fn ? q.fn.toLowerCase() : null;
    const qNeedle = q.q ? q.q.toLowerCase() : null;
    const limit = Math.min(MAX_QUERY_LIMIT, Math.max(1, q.limit ?? DEFAULT_QUERY_LIMIT));

    const matched: TurboLogEntry[] = [];
    for (const entry of this.buffer) {
      if (q.afterSeq !== undefined && entry.seq <= q.afterSeq) continue;
      if (levelSet && !levelSet.has(entry.level)) continue;
      if (q.machineId !== undefined && entry.machineId !== q.machineId) continue;
      if (fileNeedle && !entry.file.toLowerCase().includes(fileNeedle)) continue;
      if (fnNeedle && !entry.fn.toLowerCase().includes(fnNeedle)) continue;
      if (q.jobId !== undefined && entry.jobId !== q.jobId) continue;
      if (q.channelId !== undefined && entry.channelId !== q.channelId) continue;
      if (q.runId !== undefined && entry.runId !== q.runId) continue;
      if (q.cardId !== undefined && entry.cardId !== q.cardId) continue;

      if (qNeedle) {
        let valueStr = "";
        try {
          valueStr = typeof entry.value === "string" ? entry.value : (JSON.stringify(entry.value) ?? "");
        } catch {
          valueStr = "";
        }
        const hay = `${entry.formatted}\n${entry.label}\n${entry.varName}\n${entry.file}\n${entry.fn}\n${valueStr}`.toLowerCase();
        if (!hay.includes(qNeedle)) continue;
      }

      matched.push(entry);
    }

    if (q.afterSeq !== undefined) {
      return matched.slice(0, limit);
    }
    return matched.slice(-limit);
  }

  stats(): TurboLogStats {
    return {
      totalEmitted: this.totalEmitted,
      buffered: this.buffer.length,
      dropped: this.dropped,
      subscribers: this.subscribers.size,
      levelCounts: { ...this.levelCounts },
      startedAt: this.startedAt,
    };
  }

  clear(): void {
    this.buffer.length = 0;
  }

  private writeDiskLine(entry: TurboLogEntry): void {
    if (!this.diskPath) return;
    try {
      const line = `${JSON.stringify(entry)}\n`;
      const byteLen = Buffer.byteLength(line, "utf8");

      if (!this.diskBytesKnown) {
        mkdirSync(dirname(this.diskPath), { recursive: true, mode: 0o700 });
        if (existsSync(this.diskPath)) {
          try {
            chmodSync(this.diskPath, 0o600);
          } catch {
            // Best-effort chmod on non-POSIX filesystems
          }
          this.currentDiskBytes = statSync(this.diskPath).size;
        } else {
          this.currentDiskBytes = 0;
        }
        this.diskBytesKnown = true;
      }

      if (this.currentDiskBytes > 0 && this.currentDiskBytes + byteLen > this.maxFileBytes) {
        this.rotateDiskFiles();
      }

      const creating = this.currentDiskBytes === 0;
      appendFileSync(this.diskPath, line, { encoding: "utf8", mode: 0o600 });
      if (creating) {
        try {
          chmodSync(this.diskPath, 0o600);
        } catch {
          // Best-effort chmod on non-POSIX filesystems
        }
      }
      this.currentDiskBytes += byteLen;
    } catch {
      // Never let disk I/O errors interrupt application control flow
    }
  }

  private rotateDiskFiles(): void {
    if (!this.diskPath) return;
    const oldest = `${this.diskPath}.${this.maxRotatedFiles}`;
    if (existsSync(oldest)) {
      rmSync(oldest, { force: true });
    }
    for (let i = this.maxRotatedFiles - 1; i >= 1; i--) {
      const src = `${this.diskPath}.${i}`;
      const dst = `${this.diskPath}.${i + 1}`;
      if (existsSync(src)) {
        renameSync(src, dst);
      }
    }
    if (existsSync(this.diskPath)) {
      const rotatedPath = `${this.diskPath}.1`;
      renameSync(this.diskPath, rotatedPath);
      try {
        chmodSync(rotatedPath, 0o600);
      } catch {
        // Best-effort chmod on non-POSIX filesystems
      }
    }
    this.currentDiskBytes = 0;
  }
}

function defaultDiskPath(): string | null {
  if (process.env.OMP_BOT_LOG_DISK === "0") return null;
  if (isTestRuntime()) return null;
  return process.env.OMP_BOT_LOG_FILE ?? join(STATE_DIR, "logs", "turbo.ndjson");
}

export const turboHub = new TurboLogHub({
  diskPath: defaultDiskPath(),
  console: process.env.OMP_BOT_LOG_CONSOLE === "1",
});

export function turboLog(
  meta: TurboLogMeta,
  varName: string,
  value: unknown,
  label?: string,
  hub: TurboLogHub = turboHub,
): TurboLogEntry {
  return hub.emit({
    ...meta,
    level: meta.level ?? "INFO",
    varName,
    value,
    label: label ?? meta.label ?? varName,
  });
}

export function turboDebug(
  meta: TurboLogMeta,
  varName: string,
  value: unknown,
  label?: string,
  hub: TurboLogHub = turboHub,
): TurboLogEntry {
  return hub.emit({
    ...meta,
    level: "DEBUG",
    varName,
    value,
    label: label ?? meta.label ?? varName,
  });
}

export function turboWarn(
  meta: TurboLogMeta,
  varName: string,
  value: unknown,
  label?: string,
  hub: TurboLogHub = turboHub,
): TurboLogEntry {
  return hub.emit({
    ...meta,
    level: "WARN",
    varName,
    value,
    label: label ?? meta.label ?? varName,
  });
}

export function turboError(
  meta: TurboLogMeta,
  varName: string,
  err: unknown,
  label?: string,
  hub: TurboLogHub = turboHub,
): TurboLogEntry {
  const stack = meta.stack ?? (err instanceof Error ? err.stack : undefined);
  return hub.emit({
    ...meta,
    level: "ERROR",
    varName,
    value: err,
    label: label ?? meta.label ?? varName,
    ...(stack !== undefined ? { stack } : {}),
  });
}

export function turboState(meta: TurboLogStateMeta, hub: TurboLogHub = turboHub): TurboLogEntry {
  const varName = meta.varName ?? meta.eventType ?? "transition";
  const value =
    meta.value !== undefined
      ? meta.value
      : {
          prevState: meta.prevState,
          nextState: meta.nextState,
          eventType: meta.eventType,
        };
  return hub.emit({
    ...meta,
    level: "STATE",
    varName,
    value,
    label:
      meta.label ??
      (meta.prevState || meta.nextState
        ? `${meta.machineId ?? "machine"}: ${meta.prevState ?? "(init)"} -> ${meta.nextState ?? "?"}`
        : `${meta.machineId ?? "machine"}: state`),
  });
}

function readActorIds(actorRef: unknown, fallbackRootId: string): { actorId: string; sessionKey: string; machineId: string } {
  let actorId = fallbackRootId;
  let sessionKey = fallbackRootId;
  let machineId = fallbackRootId;

  if (actorRef && typeof actorRef === "object") {
    if ("id" in actorRef && typeof actorRef.id === "string" && actorRef.id.length > 0) {
      actorId = actorRef.id;
      sessionKey = actorRef.id;
      machineId = actorRef.id;
    }
    if ("sessionId" in actorRef && typeof actorRef.sessionId === "string" && actorRef.sessionId.length > 0) {
      sessionKey = actorRef.sessionId;
    }
    if ("logic" in actorRef && actorRef.logic && typeof actorRef.logic === "object") {
      const logic = actorRef.logic;
      if ("id" in logic && typeof logic.id === "string" && logic.id.length > 0) {
        machineId = logic.id;
      }
    }
  }

  return { actorId, sessionKey, machineId };
}

function formatStateValue(snapshot: unknown): string {
  if (!snapshot || typeof snapshot !== "object") return String(snapshot);
  if ("value" in snapshot && snapshot.value !== undefined) {
    return typeof snapshot.value === "string" ? snapshot.value : JSON.stringify(snapshot.value);
  }
  if ("status" in snapshot && typeof snapshot.status === "string") {
    return snapshot.status;
  }
  return "unknown";
}

function readSnapshotContext(snapshot: unknown): unknown {
  if (snapshot && typeof snapshot === "object" && "context" in snapshot) {
    return snapshot.context;
  }
  return undefined;
}

function readSnapshotStatus(snapshot: unknown): string | undefined {
  if (snapshot && typeof snapshot === "object" && "status" in snapshot && typeof snapshot.status === "string") {
    return snapshot.status;
  }
  return undefined;
}

/**
 * Returns an XState v5 `inspect` observer that bridges `@xstate.actor`,
 * `@xstate.event`, and `@xstate.snapshot` transitions into `TurboLogHub`
 * with tracked `prevState -> nextState`, `eventType`, and redacted `stateContext`.
 */
const MAX_TRACKED_INSPECT_SESSIONS = 2_000;

export function createTurboInspect(hub: TurboLogHub = turboHub): (ev: InspectionEvent) => void {
  const lastStateBySession = new Map<string, string>();

  return (ev: InspectionEvent): void => {
    const { actorId, sessionKey, machineId } = readActorIds(ev.actorRef, ev.rootId);

    if (ev.type === "@xstate.actor") {
      hub.emit({
        level: "STATE",
        file: `xstate:${machineId}`,
        line: 0,
        fn: "xstate.inspect",
        varName: "actor",
        label: `${machineId}: actor.registered`,
        value: { actorId, sessionId: sessionKey, rootId: ev.rootId },
        machineId,
        actorId,
        eventType: "@xstate.actor",
      });
      return;
    }

    if (ev.type === "@xstate.event") {
      hub.emit({
        level: "STATE",
        file: `xstate:${machineId}`,
        line: 0,
        fn: "xstate.inspect",
        varName: "event",
        label: `${machineId}: event ${ev.event.type}`,
        value: ev.event,
        machineId,
        actorId,
        eventType: ev.event.type,
      });
      return;
    }

    if (ev.type === "@xstate.snapshot") {
      const nextState = formatStateValue(ev.snapshot);
      const prevState = lastStateBySession.get(sessionKey) ?? "(init)";
      const status = readSnapshotStatus(ev.snapshot);

      if (status && status !== "active") {
        lastStateBySession.delete(sessionKey);
      } else {
        if (lastStateBySession.has(sessionKey)) {
          lastStateBySession.delete(sessionKey);
        }
        lastStateBySession.set(sessionKey, nextState);
        while (lastStateBySession.size > MAX_TRACKED_INSPECT_SESSIONS) {
          const oldestKey = lastStateBySession.keys().next().value;
          if (oldestKey === undefined) break;
          lastStateBySession.delete(oldestKey);
        }
      }
      const stateContext = readSnapshotContext(ev.snapshot);
      const eventType = ev.event.type;

      hub.emit({
        level: "STATE",
        file: `xstate:${machineId}`,
        line: 0,
        fn: "xstate.inspect",
        varName: "transition",
        label: `${machineId}: ${prevState} -> ${nextState} (${eventType})`,
        value: {
          prevState,
          nextState,
          eventType,
          status,
        },
        machineId,
        actorId,
        prevState,
        nextState,
        eventType,
        ...(stateContext !== undefined ? { stateContext } : {}),
      });
    }
  };
}

function mapEffectLogLevel(level: string): TurboLogLevel | null {
  switch (level) {
    case "Trace":
      return "TRACE";
    case "Debug":
      return "DEBUG";
    case "Info":
    case "All":
      return "INFO";
    case "Warn":
      return "WARN";
    case "Error":
    case "Fatal":
      return "ERROR";
    case "None":
      return null;
    default:
      return "INFO";
  }
}

/**
 * Effect v4 Logger.layer routing Effect logs directly into `TurboLogHub`
 * with automatic redaction and cause formatting.
 */
export function createEffectTurboLoggerLayer(hub: TurboLogHub = turboHub): Layer.Layer<never, never, never> {
  const turboEffectLogger = Logger.make((options) => {
    const level = mapEffectLogLevel(options.logLevel);
    if (!level) return;

    const rawMsg = options.message;
    let label = "effect.log";
    let value: unknown = rawMsg;

    if (Array.isArray(rawMsg)) {
      if (rawMsg.length === 1) {
        value = rawMsg[0];
        if (typeof rawMsg[0] === "string") label = redactString(rawMsg[0]).slice(0, 120);
      } else if (rawMsg.length > 1) {
        if (typeof rawMsg[0] === "string") label = redactString(rawMsg[0]).slice(0, 120);
        value = rawMsg;
      }
    } else if (typeof rawMsg === "string") {
      label = redactString(rawMsg).slice(0, 120);
    }

    const hasCause = options.cause.reasons.length > 0;
    const causePretty = hasCause ? Cause.pretty(options.cause) : undefined;

    hub.emit({
      level,
      file: "effect/logger",
      line: 0,
      fn: `effect.fiber#${options.fiber.id}`,
      varName: "effectLog",
      label,
      value: hasCause ? { message: value, cause: causePretty } : value,
      ...(causePretty !== undefined ? { stack: causePretty } : {}),
    });
  });

  return Logger.layer([turboEffectLogger]);
}
