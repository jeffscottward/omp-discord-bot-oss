import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { parseModelSpec } from "./model-resolver.ts";

/** Exact standalone Terms-of-Service denial banner emitted by `antigravity-acp` with `stopReason: "stop"`. */
export const ANTIGRAVITY_EXACT_TOS_NOTICE_RE =
  /^(?:⚠\uFE0F?\s*)?This service has been disabled in this account for violation of Terms of Service\.\s+Please submit an appeal to continue using this product\.$/i;

/** Matches Antigravity CLI conversation replay byte-limit errors emitted before the prompt is sent. */
export const ANTIGRAVITY_REPLAY_LIMIT_RE =
  /Antigravity CLI conversation replay is (\d+) bytes, above the (\d+)-byte limit/i;

/** True when `text` consists exclusively of the verbatim Antigravity Terms-of-Service denial banner. */
export function isAntigravityStandaloneTosNotice(text: string | null | undefined): boolean {
  if (!text) return false;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return false;
  return ANTIGRAVITY_EXACT_TOS_NOTICE_RE.test(normalized);
}

/**
 * Canonical Antigravity provider/model/api predicate.
 * Matches `antigravity-cli`, `google-antigravity` (with or without `/model` or `:thinking`), or `api === "antigravity-acp"`.
 */
export function isAntigravityProviderOrModel(
  provider?: string | null,
  model?: string | null,
  api?: string | null,
): boolean {
  const a = (api ?? "").trim().toLowerCase();
  if (a === "antigravity-acp") return true;
  const p = (provider ?? "").trim().toLowerCase();
  if (p === "antigravity-cli" || p === "google-antigravity") return true;
  const m = (model ?? "").trim().toLowerCase().replace(/:[^/]+$/, "");
  return (
    m === "antigravity-cli" ||
    m === "google-antigravity" ||
    m.startsWith("antigravity-cli/") ||
    m.startsWith("google-antigravity/")
  );
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Context window usage: prefers finite positive `usage.contextTokens` (e.g. Antigravity/Gemini), else `input + cacheRead + cacheWrite`. */
  totalContext: number;
}

export interface ToolCallSummary {
  id?: string;
  name: string;
  intent: string;
}

export type SessionLogObservation =
  | {
      kind: "model_change";
      model: string;
      rawModel: string;
      role?: string;
      timestamp?: number;
    }
  | {
      kind: "thinking_level_change";
      thinkingLevel: string;
      configured?: string;
      formatted: string;
      timestamp?: number;
    }
  | {
      kind: "assistant";
      model?: string;
      rawModel?: string;
      provider?: string;
      stopReason?: string;
      errorMessage?: string;
      isError: boolean;
      standaloneAntigravityTos?: string;
      standaloneAntigravityTosModel?: string;
      usage?: TokenUsage;
      toolCalls: ToolCallSummary[];
      timestamp?: number;
    }
  | {
      kind: "user";
      timestamp?: number;
    }
  | {
      kind: "tool_result";
      toolCallId?: string;
      toolName?: string;
      isError: boolean;
      timestamp?: number;
    }
  | {
      kind: "service_tier_change";
      serviceTier: Record<string, string>;
      timestamp?: number;
    }
  | {
      kind: "session_exit";
      timestamp?: number;
    };

export interface FallbackEvent {
  from: string;
  to: string;
  reason: "error-fallback" | "model-switch" | "requested-mismatch";
  at?: number;
}

export interface TurnRequestHint {
  model?: string;
  thinking?: string;
}

export interface TurnObservation {
  file: string;
  startOffset: number;
  nextOffset: number;
  hasTurnData: boolean;
  requestedModel?: string;
  requestedThinking?: string;
  observedModel?: string;
  lastAttemptModel?: string;
  observedThinking?: string;
  effectiveModel?: string;
  effectiveThinking?: string;
  fallbackEvents: FallbackEvent[];
  toolCalls: number;
  errorAttempts: number;
  /** Trailing unresolved assistant error message observed in this turn (cleared on any subsequent non-error assistant reply). */
  lastErrorMessage?: string;
  /** Model of the trailing unresolved assistant error message (cleared on any subsequent non-error assistant reply). */
  lastErrorModel?: string;
  /** Trailing standalone Antigravity ToS banner emitted as assistant text (cleared on any subsequent non-ToS assistant reply). */
  lastStandaloneTosMessage?: string;
  /** Antigravity model/provider of the trailing standalone ToS banner. */
  lastStandaloneTosModel?: string;
  entriesParsed: number;
  lastEntryAt?: number;
  truncated: boolean;
}

export interface SessionContextStats {
  used: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  model?: string;
  provider?: string;
  timestamp?: number;
}

/** Return the current byte size of `file`, or `0` if missing, unreadable, or not a regular file. */
export function fileByteSize(file: string): number {
  try {
    const st = statSync(file);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

/**
 * Pick the newest `*.jsonl` file in `dir` by `mtimeMs` descending,
 * breaking equal-mtime ties deterministically by filename descending.
 */
export function newestSessionFile(dir: string): string | null {
  try {
    const entries = readdirSync(dir);
    let best: { path: string; name: string; mtimeMs: number } | null = null;
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const fullPath = join(dir, name);
      try {
        const st = statSync(fullPath);
        if (!st.isFile()) continue;
        if (
          best === null ||
          st.mtimeMs > best.mtimeMs ||
          (st.mtimeMs === best.mtimeMs && name.localeCompare(best.name) > 0)
        ) {
          best = { path: fullPath, name, mtimeMs: st.mtimeMs };
        }
      } catch {
        // File may have been deleted between readdir and stat.
      }
    }
    return best?.path ?? null;
  } catch {
    return null;
  }
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeModelWithProvider(rawModel: string, rawProvider?: string): { model: string; provider?: string } | undefined {
  const trimmedModel = rawModel.trim();
  if (!trimmedModel) return undefined;

  const trimmedProvider = rawProvider?.trim();
  const combined =
    trimmedProvider && !trimmedModel.startsWith(`${trimmedProvider}/`)
      ? `${trimmedProvider}/${trimmedModel}`
      : trimmedModel;

  const parsed = parseModelSpec(combined);
  if (!parsed) return undefined;
  const provider = parsed.provider || trimmedProvider || undefined;
  return {
    model: parsed.model,
    ...(provider !== undefined ? { provider } : {}),
  };
}

function formatThinkingLevel(level: string, configured?: string): string {
  if (!configured) return level;
  if (configured === "auto") return `${level} (auto)`;
  return configured !== level ? `${level} (${configured})` : level;
}

/**
 * Parse one session JSONL line using real `JSON.parse` (key-order independent).
 * Returns `null` for blank lines, malformed JSON, or entries outside the observation schema.
 */
export function parseSessionEntry(line: string): SessionLogObservation | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed[0] !== "{") return null;

  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === "string" ? obj.type : undefined;
  const topTs = parseTimestamp(obj.timestamp);

  if (type === "model_change" && typeof obj.model === "string" && obj.model.trim()) {
    const prov = typeof obj.provider === "string" ? obj.provider : undefined;
    const norm = normalizeModelWithProvider(obj.model, prov);
    if (!norm) return null;
    const role = typeof obj.role === "string" && obj.role.trim() ? obj.role.trim() : undefined;
    return {
      kind: "model_change",
      model: norm.model,
      rawModel: obj.model.trim(),
      ...(role !== undefined ? { role } : {}),
      ...(topTs !== undefined ? { timestamp: topTs } : {}),
    };
  }

  if (type === "thinking_level_change" && typeof obj.thinkingLevel === "string" && obj.thinkingLevel.trim()) {
    const thinkingLevel = obj.thinkingLevel.trim().toLowerCase();
    const configured =
      typeof obj.configured === "string" && obj.configured.trim()
        ? obj.configured.trim().toLowerCase()
        : undefined;
    return {
      kind: "thinking_level_change",
      thinkingLevel,
      ...(configured !== undefined ? { configured } : {}),
      formatted: formatThinkingLevel(thinkingLevel, configured),
      ...(topTs !== undefined ? { timestamp: topTs } : {}),
    };
  }

  if (type === "service_tier_change") {
    const serviceTier: Record<string, string> = {};
    if (obj.serviceTier && typeof obj.serviceTier === "object" && !Array.isArray(obj.serviceTier)) {
      for (const [k, v] of Object.entries(obj.serviceTier as Record<string, unknown>)) {
        if (typeof v === "string") serviceTier[k] = v;
      }
    }
    return {
      kind: "service_tier_change",
      serviceTier,
      ...(topTs !== undefined ? { timestamp: topTs } : {}),
    };
  }

  if (type === "custom" && obj.customType === "session_exit") {
    return {
      kind: "session_exit",
      ...(topTs !== undefined ? { timestamp: topTs } : {}),
    };
  }

  if (type === "message" && obj.message && typeof obj.message === "object" && !Array.isArray(obj.message)) {
    const msg = obj.message as Record<string, unknown>;
    const role = typeof msg.role === "string" ? msg.role : undefined;
    const ts = topTs ?? parseTimestamp(msg.timestamp);

    if (role === "assistant") {
      const rawModel = typeof msg.model === "string" && msg.model.trim() ? msg.model.trim() : undefined;
      const rawProvider = typeof msg.provider === "string" && msg.provider.trim() ? msg.provider.trim() : undefined;
      const rawApi = typeof msg.api === "string" && msg.api.trim() ? msg.api.trim() : undefined;
      const effectiveProvider = rawProvider ?? (rawApi?.toLowerCase() === "antigravity-acp" ? "antigravity-cli" : undefined);
      const norm = rawModel ? normalizeModelWithProvider(rawModel, effectiveProvider) : undefined;
      const stopReason = typeof msg.stopReason === "string" && msg.stopReason.trim() ? msg.stopReason.trim() : undefined;
      const errorMessage = typeof msg.errorMessage === "string" && msg.errorMessage.trim() ? msg.errorMessage.trim() : undefined;
      const isError = stopReason === "error" || stopReason === "aborted" || msg.isError === true;

      let usage: TokenUsage | undefined;
      if (msg.usage && typeof msg.usage === "object" && !Array.isArray(msg.usage)) {
        const u = msg.usage as Record<string, unknown>;
        const hasContextTokens = typeof u.contextTokens === "number" && Number.isFinite(u.contextTokens);
        const hasAny =
          hasContextTokens ||
          typeof u.input === "number" ||
          typeof u.output === "number" ||
          typeof u.cacheRead === "number" ||
          typeof u.cacheWrite === "number";
        if (hasAny) {
          const input = finiteNumber(u.input);
          const output = finiteNumber(u.output);
          const cacheRead = finiteNumber(u.cacheRead);
          const cacheWrite = finiteNumber(u.cacheWrite);
          const contextTokens = hasContextTokens ? finiteNumber(u.contextTokens) : 0;
          usage = {
            input,
            output,
            cacheRead,
            cacheWrite,
            totalContext: contextTokens > 0 ? contextTokens : input + cacheRead + cacheWrite,
          };
        }
      }

      const toolCalls: ToolCallSummary[] = [];
      const textParts: string[] = [];
      let hasDisallowedContentBlock = false;
      if (Array.isArray(msg.content)) {
        for (const item of msg.content) {
          if (!item || typeof item !== "object" || Array.isArray(item)) {
            hasDisallowedContentBlock = true;
            continue;
          }
          const part = item as Record<string, unknown>;
          if (part.type === "text" && typeof part.text === "string") {
            if (part.text.trim()) textParts.push(part.text);
            continue;
          }
          if (part.type === "thinking") continue;
          hasDisallowedContentBlock = true;
          if (part.type !== "toolCall" && part.type !== "tool_use") continue;
          const id = typeof part.id === "string" && part.id ? part.id : undefined;
          const name = typeof part.name === "string" && part.name ? part.name : "tool";
          const args =
            part.arguments && typeof part.arguments === "object" && !Array.isArray(part.arguments)
              ? (part.arguments as Record<string, unknown>)
              : undefined;
          const intent =
            typeof part.intent === "string"
              ? part.intent
              : typeof args?.i === "string"
                ? args.i
                : "";
          toolCalls.push({ ...(id !== undefined ? { id } : {}), name, intent });
        }
      }

      let standaloneAntigravityTos: string | undefined;
      let standaloneAntigravityTosModel: string | undefined;
      if (
        toolCalls.length === 0 &&
        !hasDisallowedContentBlock &&
        textParts.length > 0 &&
        isAntigravityProviderOrModel(rawProvider, norm?.model ?? rawModel, rawApi)
      ) {
        const combined = textParts.join("\n").replace(/\s+/g, " ").trim();
        if (isAntigravityStandaloneTosNotice(combined)) {
          standaloneAntigravityTos = combined;
          if (norm?.model && isAntigravityProviderOrModel(undefined, norm.model)) {
            standaloneAntigravityTosModel = norm.model;
          } else if (rawApi?.toLowerCase() === "antigravity-acp") {
            standaloneAntigravityTosModel = norm?.model
              ? `antigravity-cli/${norm.model}`
              : rawModel
                ? `antigravity-cli/${rawModel}`
                : "antigravity-cli";
          } else if (rawProvider && isAntigravityProviderOrModel(rawProvider)) {
            standaloneAntigravityTosModel = rawModel ? `${rawProvider}/${rawModel}` : rawProvider;
          } else {
            standaloneAntigravityTosModel = "antigravity-cli";
          }
        }
      }

      return {
        kind: "assistant",
        ...(norm?.model !== undefined ? { model: norm.model } : {}),
        ...(rawModel !== undefined ? { rawModel } : {}),
        ...(norm?.provider !== undefined
          ? { provider: norm.provider }
          : rawProvider !== undefined
            ? { provider: rawProvider }
            : {}),
        ...(stopReason !== undefined ? { stopReason } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        isError,
        ...(standaloneAntigravityTos !== undefined ? { standaloneAntigravityTos } : {}),
        ...(standaloneAntigravityTosModel !== undefined ? { standaloneAntigravityTosModel } : {}),
        ...(usage !== undefined ? { usage } : {}),
        toolCalls,
        ...(ts !== undefined ? { timestamp: ts } : {}),
      };
    }

    if (role === "user") {
      return {
        kind: "user",
        ...(ts !== undefined ? { timestamp: ts } : {}),
      };
    }

    if (role === "toolResult") {
      const toolCallId = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : undefined;
      const toolName = typeof msg.toolName === "string" && msg.toolName ? msg.toolName : undefined;
      return {
        kind: "tool_result",
        ...(toolCallId !== undefined ? { toolCallId } : {}),
        ...(toolName !== undefined ? { toolName } : {}),
        isError: msg.isError === true,
        ...(ts !== undefined ? { timestamp: ts } : {}),
      };
    }
  }

  return null;
}

/** Read a byte range `[offset, offset + length)` from `file`. */
function readRangeBuffer(file: string, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const n = readSync(fd, buf, total, length - total, offset + total);
      if (n <= 0) break;
      total += n;
    }
    return total === length ? buf : buf.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

interface TurnAccumulator {
  requestedModel?: string;
  requestedThinking?: string;
  lastAuthoritativeModel?: string;
  lastErrorAssistantModel?: string;
  lastAttemptModel?: string;
  lastObservedModel?: string;
  lastObservedWasError: boolean;
  hasAssistantModel: boolean;
  observedThinking?: string;
  fallbackEvents: FallbackEvent[];
  toolCalls: number;
  errorAttempts: number;
  lastErrorMessage?: string;
  lastErrorModel?: string;
  lastStandaloneTosMessage?: string;
  lastStandaloneTosModel?: string;
  entriesParsed: number;
  lastEntryAt?: number;
}

function createAccumulator(requested?: TurnRequestHint): TurnAccumulator {
  const reqParsed = parseModelSpec(requested?.model);
  const requestedModel = reqParsed?.model;
  const requestedThinking = requested?.thinking?.trim() || reqParsed?.thinking || undefined;
  return {
    ...(requestedModel !== undefined ? { requestedModel } : {}),
    ...(requestedThinking !== undefined ? { requestedThinking } : {}),
    lastObservedWasError: false,
    hasAssistantModel: false,
    fallbackEvents: [],
    toolCalls: 0,
    errorAttempts: 0,
    entriesParsed: 0,
  };
}

function applyEntryToAccumulator(acc: TurnAccumulator, entry: SessionLogObservation): void {
  acc.entriesParsed += 1;
  if (entry.timestamp !== undefined) {
    acc.lastEntryAt = acc.lastEntryAt !== undefined ? Math.max(acc.lastEntryAt, entry.timestamp) : entry.timestamp;
  }

  if (entry.kind === "model_change") {
    if (acc.lastObservedModel && acc.lastObservedModel !== entry.model) {
      acc.fallbackEvents.push({
        from: acc.lastObservedModel,
        to: entry.model,
        reason: acc.lastObservedWasError ? "error-fallback" : "model-switch",
        ...(entry.timestamp !== undefined ? { at: entry.timestamp } : {}),
      });
    }
    acc.lastAuthoritativeModel = entry.model;
    acc.lastObservedModel = entry.model;
    acc.lastObservedWasError = false;
    return;
  }

  if (entry.kind === "thinking_level_change") {
    acc.observedThinking = entry.formatted;
    return;
  }

  if (entry.kind === "assistant") {
    acc.toolCalls += entry.toolCalls.length;
    if (entry.isError) {
      acc.errorAttempts += 1;
      acc.lastErrorMessage = entry.errorMessage;
      acc.lastErrorModel = entry.model ?? entry.provider;
    } else {
      acc.lastErrorMessage = undefined;
      acc.lastErrorModel = undefined;
    }
    if (entry.standaloneAntigravityTos) {
      acc.lastStandaloneTosMessage = entry.standaloneAntigravityTos;
      acc.lastStandaloneTosModel = entry.standaloneAntigravityTosModel ?? entry.model ?? entry.provider ?? "antigravity-cli";
    } else {
      acc.lastStandaloneTosMessage = undefined;
      acc.lastStandaloneTosModel = undefined;
    }

    if (entry.model) {
      acc.lastAttemptModel = entry.model;
      if (entry.isError) {
        acc.lastErrorAssistantModel = entry.model;
      } else {
        acc.lastAuthoritativeModel = entry.model;
      }

      if (acc.lastObservedModel && acc.lastObservedModel !== entry.model) {
        acc.fallbackEvents.push({
          from: acc.lastObservedModel,
          to: entry.model,
          reason: acc.lastObservedWasError ? "error-fallback" : "model-switch",
          ...(entry.timestamp !== undefined ? { at: entry.timestamp } : {}),
        });
      } else if (!acc.hasAssistantModel && acc.requestedModel && entry.model !== acc.requestedModel) {
        acc.fallbackEvents.push({
          from: acc.requestedModel,
          to: entry.model,
          reason: "requested-mismatch",
          ...(entry.timestamp !== undefined ? { at: entry.timestamp } : {}),
        });
      }

      acc.hasAssistantModel = true;
      acc.lastObservedModel = entry.model;
      acc.lastObservedWasError = entry.isError;
    }
  }
}

/**
 * Consume complete lines from `buf`, leaving any incomplete trailing non-JSON line unconsumed
 * so incremental streaming callers re-read it once finished.
 */
function consumeBufferLines(buf: Buffer, acc: TurnAccumulator): number {
  if (buf.length === 0) return 0;

  const lastNewline = buf.lastIndexOf(0x0a); // '\n'
  let consumedBytes = 0;

  if (lastNewline >= 0) {
    const completeText = buf.subarray(0, lastNewline).toString("utf8");
    consumedBytes = lastNewline + 1;
    for (const line of completeText.split("\n")) {
      const entry = parseSessionEntry(line);
      if (entry) applyEntryToAccumulator(acc, entry);
    }
  }

  // Handle a trailing fragment without a newline:
  // consume it ONLY if it is empty/whitespace or already complete valid JSON.
  if (consumedBytes < buf.length) {
    const tailText = buf.subarray(consumedBytes).toString("utf8");
    if (!tailText.trim()) {
      consumedBytes = buf.length;
    } else {
      try {
        JSON.parse(tailText);
        const entry = parseSessionEntry(tailText);
        if (entry) applyEntryToAccumulator(acc, entry);
        consumedBytes = buf.length;
      } catch {
        // Incomplete JSON line mid-write: hold nextOffset before this fragment.
      }
    }
  }

  return consumedBytes;
}

function finalizeObservation(
  file: string,
  startOffset: number,
  nextOffset: number,
  truncated: boolean,
  acc: TurnAccumulator,
): TurnObservation {
  const observedModel = acc.lastAuthoritativeModel ?? acc.lastErrorAssistantModel;
  const effectiveModel = observedModel ?? acc.requestedModel;
  const effectiveThinking = acc.observedThinking ?? acc.requestedThinking;

  return {
    file,
    startOffset,
    nextOffset,
    hasTurnData: acc.entriesParsed > 0,
    ...(acc.requestedModel !== undefined ? { requestedModel: acc.requestedModel } : {}),
    ...(acc.requestedThinking !== undefined ? { requestedThinking: acc.requestedThinking } : {}),
    ...(observedModel !== undefined ? { observedModel } : {}),
    ...(acc.lastAttemptModel !== undefined ? { lastAttemptModel: acc.lastAttemptModel } : {}),
    ...(acc.observedThinking !== undefined ? { observedThinking: acc.observedThinking } : {}),
    ...(effectiveModel !== undefined ? { effectiveModel } : {}),
    ...(effectiveThinking !== undefined ? { effectiveThinking } : {}),
    fallbackEvents: [...acc.fallbackEvents],
    toolCalls: acc.toolCalls,
    errorAttempts: acc.errorAttempts,
    ...(acc.lastErrorMessage !== undefined ? { lastErrorMessage: acc.lastErrorMessage } : {}),
    ...(acc.lastErrorModel !== undefined ? { lastErrorModel: acc.lastErrorModel } : {}),
    ...(acc.lastStandaloneTosMessage !== undefined ? { lastStandaloneTosMessage: acc.lastStandaloneTosMessage } : {}),
    ...(acc.lastStandaloneTosModel !== undefined ? { lastStandaloneTosModel: acc.lastStandaloneTosModel } : {}),
    entriesParsed: acc.entriesParsed,
    ...(acc.lastEntryAt !== undefined ? { lastEntryAt: acc.lastEntryAt } : {}),
    truncated,
  };
}

/**
 * Turn-scoped JSONL observer (fixes RC-3, RC-4, RC-6).
 * Reads ONLY bytes `[startOffset, currentSize]` (resetting to `0` if the file was truncated/rotated),
 * so pre-run stale Venice/thinking entries NEVER leak into the active turn's model/thinking display.
 */
export function observeTurnFromOffset(
  file: string,
  startOffset: number,
  requested?: TurnRequestHint,
): TurnObservation {
  const safeStart = Math.max(0, startOffset);
  const acc = createAccumulator(requested);

  let currentSize = 0;
  try {
    const st = statSync(file);
    if (!st.isFile()) return finalizeObservation(file, safeStart, safeStart, false, acc);
    currentSize = st.size;
  } catch {
    return finalizeObservation(file, safeStart, safeStart, false, acc);
  }

  const truncated = currentSize < safeStart;
  const readFrom = truncated ? 0 : safeStart;

  if (currentSize === readFrom) {
    return finalizeObservation(file, safeStart, readFrom, truncated, acc);
  }

  let buf: Buffer;
  try {
    buf = readRangeBuffer(file, readFrom, currentSize - readFrom);
  } catch {
    return finalizeObservation(file, safeStart, readFrom, truncated, acc);
  }

  const consumed = consumeBufferLines(buf, acc);
  return finalizeObservation(file, safeStart, readFrom + consumed, truncated, acc);
}

/**
 * Stateful incremental turn observer for streaming ticks (reads only newly appended bytes on each `poll()`).
 */
export class TurnStreamObserver {
  private readonly acc: TurnAccumulator;
  private readonly initialStartOffset: number;
  private offset: number;
  private truncated = false;

  constructor(
    readonly file: string,
    startOffset: number,
    requested?: TurnRequestHint,
  ) {
    this.initialStartOffset = Math.max(0, startOffset);
    this.offset = this.initialStartOffset;
    this.acc = createAccumulator(requested);
  }

  poll(): TurnObservation {
    let currentSize = 0;
    try {
      const st = statSync(this.file);
      if (!st.isFile()) return finalizeObservation(this.file, this.initialStartOffset, this.offset, this.truncated, this.acc);
      currentSize = st.size;
    } catch {
      return finalizeObservation(this.file, this.initialStartOffset, this.offset, this.truncated, this.acc);
    }

    if (currentSize < this.offset) {
      // File truncated or replaced: reset accumulator and read from byte 0.
      this.offset = 0;
      this.truncated = true;
      this.acc.lastAuthoritativeModel = undefined;
      this.acc.lastErrorAssistantModel = undefined;
      this.acc.lastAttemptModel = undefined;
      this.acc.lastObservedModel = undefined;
      this.acc.lastObservedWasError = false;
      this.acc.hasAssistantModel = false;
      this.acc.observedThinking = undefined;
      this.acc.fallbackEvents.length = 0;
      this.acc.toolCalls = 0;
      this.acc.errorAttempts = 0;
      this.acc.lastErrorMessage = undefined;
      this.acc.lastErrorModel = undefined;
      this.acc.lastStandaloneTosMessage = undefined;
      this.acc.lastStandaloneTosModel = undefined;
      this.acc.entriesParsed = 0;
      this.acc.lastEntryAt = undefined;
    }

    if (currentSize > this.offset) {
      try {
        const buf = readRangeBuffer(this.file, this.offset, currentSize - this.offset);
        this.offset += consumeBufferLines(buf, this.acc);
      } catch {
        // Keep current offset on transient read error.
      }
    }

    return finalizeObservation(this.file, this.initialStartOffset, this.offset, this.truncated, this.acc);
  }
}

function readTailText(file: string, maxBytes: number): string | undefined {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size === 0) return "";
    const start = Math.max(0, st.size - maxBytes);
    const text = readRangeBuffer(file, start, st.size - start).toString("utf8");
    // Drop a potentially cut leading line when starting mid-file.
    if (start > 0) {
      const nl = text.indexOf("\n");
      return nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return undefined;
  }
}

function readHeadAndTailTexts(file: string, maxBytes: number): { head: string; tail: string } | undefined {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size === 0) return { head: "", tail: "" };
    if (st.size <= maxBytes) {
      const full = readRangeBuffer(file, 0, st.size).toString("utf8");
      return { head: "", tail: full };
    }
    const headLen = Math.min(256 * 1024, Math.floor(maxBytes / 4));
    const tailLen = Math.max(1, maxBytes - headLen);
    let headBuf = readRangeBuffer(file, 0, headLen).toString("utf8");
    const headLastNl = headBuf.lastIndexOf("\n");
    headBuf = headLastNl >= 0 ? headBuf.slice(0, headLastNl + 1) : "";
    const tailStart = Math.max(0, st.size - tailLen);
    let tailText = readRangeBuffer(file, tailStart, st.size - tailStart).toString("utf8");
    if (tailStart > 0) {
      const nl = tailText.indexOf("\n");
      tailText = nl >= 0 ? tailText.slice(nl + 1) : "";
    }
    return { head: headBuf, tail: tailText };
  } catch {
    return undefined;
  }
}

/**
 * Canonical backwards-compatible helper replacing `storedModel` and `sessionModel`.
 * Scans from the end of `file` (up to `maxBytes`), preferring the newest non-error assistant
 * message or `model_change` entry, falling back to an error assistant model only if none exists.
 */
export function readLastSessionModel(file: string | undefined, maxBytes = 4 * 1024 * 1024): string | undefined {
  if (!file) return undefined;
  const text = readTailText(file, maxBytes);
  if (!text) return undefined;

  const lines = text.split("\n");
  let errorFallback: string | undefined;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('"model"')) continue;
    const entry = parseSessionEntry(line);
    if (!entry) continue;
    if (entry.kind === "model_change") return entry.model;
    if (entry.kind === "assistant" && entry.model) {
      if (!entry.isError) return entry.model;
      errorFallback ??= entry.model;
    }
  }

  return errorFallback;
}

/**
 * Canonical backwards-compatible helper replacing `lastThinking` and `sessionThinking`.
 * Uses `JSON.parse` (key-order independent) across tail and head windows so an initial session
 * thinking level is never missed on large files.
 */
export function readLastSessionThinking(file: string | undefined, maxBytes = 4 * 1024 * 1024): string | undefined {
  if (!file) return undefined;
  const chunks = readHeadAndTailTexts(file, maxBytes);
  if (!chunks) return undefined;

  for (const text of [chunks.tail, chunks.head]) {
    if (!text) continue;
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes("thinking_level_change")) continue;
      const entry = parseSessionEntry(line);
      if (entry?.kind === "thinking_level_change") return entry.formatted;
    }
  }

  return undefined;
}

/**
 * Canonical backwards-compatible helper replacing `lastUsage` / `ctxOfFile` JSONL reading.
 * Returns the last assistant message's context usage (prefers finite positive `contextTokens`, else `input + cacheRead + cacheWrite > 0`).
 */
export function readSessionContextStats(file: string | undefined, maxBytes = 2 * 1024 * 1024): SessionContextStats | undefined {
  if (!file) return undefined;
  const text = readTailText(file, maxBytes);
  if (!text) return undefined;

  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('"usage"')) continue;
    const entry = parseSessionEntry(line);
    if (entry?.kind !== "assistant" || !entry.usage || entry.usage.totalContext <= 0) continue;
    return {
      used: entry.usage.totalContext,
      input: entry.usage.input,
      output: entry.usage.output,
      cacheRead: entry.usage.cacheRead,
      cacheWrite: entry.usage.cacheWrite,
      ...(entry.model !== undefined ? { model: entry.model } : {}),
      ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
      ...(entry.timestamp !== undefined ? { timestamp: entry.timestamp } : {}),
    };
  }

  return undefined;
}

/**
 * Canonical backwards-compatible helper replacing `sessionFast` / `fastFromText`.
 * Checks the newest `service_tier_change` entry (head + tail) for `model`'s transport provider.
 */
export function readSessionFastTier(file: string | undefined, model: string | undefined, maxBytes = 512 * 1024): boolean {
  if (!file || !model) return false;
  const parsed = parseModelSpec(model);
  const provider = (parsed?.provider || model.split("/")[0] || "").toLowerCase();
  if (!provider) return false;

  const chunks = readHeadAndTailTexts(file, maxBytes);
  if (!chunks) return false;

  for (const text of [chunks.tail, chunks.head]) {
    if (!text) continue;
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes("service_tier_change")) continue;
      const entry = parseSessionEntry(line);
      if (entry?.kind !== "service_tier_change") continue;
      return Object.entries(entry.serviceTier).some(
        ([k, v]) => provider.startsWith(k.toLowerCase()) && /^(priority|ultrafast|fast)$/i.test(v),
      );
    }
  }

  return false;
}

/**
 * Tail-only check for a poisoned Antigravity ToS session: returns `true` iff the trailing assistant
 * message in the last `maxBytes` (default 256 KiB) is a standalone Antigravity ToS denial banner.
 * Ignores trailing `session_exit` / `credential_pin` entries written by `omp -p` on exit.
 * Returns `false` if missing, unreadable, or recovered by a subsequent clean assistant reply.
 */
export function hasPoisonedAntigravityTosSession(file: string | undefined, maxBytes = 256 * 1024): boolean {
  if (!file) return false;
  const text = readTailText(file, maxBytes);
  if (!text) return false;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('"assistant"')) continue;
    const entry = parseSessionEntry(line);
    if (!entry) continue;
    if (entry.kind === "assistant") return Boolean(entry.standaloneAntigravityTos);
  }
  return false;
}

/**
 * Tail-only check for an oversized Antigravity CLI session: returns `true` iff the trailing assistant
 * message in the last `maxBytes` (default 256 KiB) failed with Antigravity CLI's conversation replay
 * byte-limit error. Ignores trailing `session_exit` / `credential_pin` entries written by `omp -p`.
 * Returns `false` if missing, unreadable, or recovered by a subsequent clean assistant reply.
 */
export function hasAntigravityReplayLimitSession(file: string | undefined, maxBytes = 256 * 1024): boolean {
  if (!file) return false;
  const text = readTailText(file, maxBytes);
  if (!text) return false;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || !line.includes('"assistant"')) continue;
    const entry = parseSessionEntry(line);
    if (!entry) continue;
    if (entry.kind === "assistant") {
      return Boolean(entry.isError && entry.errorMessage && ANTIGRAVITY_REPLAY_LIMIT_RE.test(entry.errorMessage));
    }
  }
  return false;
}

export interface RollbackPoisonedTurnOptions {
  sessionFile?: string;
  sessionDir: string;
  startOffset?: number;
  expectedSize?: number;
  resumeFile?: string;
}

export type RollbackPoisonedTurnResult = "truncated" | "unlinked" | "skipped";

/**
 * Roll back a newly appended poisoned Antigravity ToS turn from a bot-owned session JSONL.
 * Fail-closed: verifies symlink-safe containment inside `sessionDir`, non-symlink regular file,
 * optional `expectedSize` match, newline boundary for truncation, and never unlinks an explicit `resumeFile`.
 */
export function rollbackPoisonedTurn(opts: RollbackPoisonedTurnOptions): RollbackPoisonedTurnResult {
  const { sessionFile, sessionDir, startOffset, expectedSize, resumeFile } = opts;
  if (!sessionFile || !sessionFile.endsWith(".jsonl")) return "skipped";
  if (startOffset === undefined || !Number.isInteger(startOffset) || startOffset < 0) return "skipped";
  try {
    const dirReal = realpathSync(sessionDir);
    const parentReal = realpathSync(dirname(sessionFile));
    if (parentReal !== dirReal && !parentReal.startsWith(dirReal + sep)) return "skipped";
    const safePath = join(parentReal, basename(sessionFile));
    const lst = lstatSync(safePath);
    if (!lst.isFile() || lst.isSymbolicLink()) return "skipped";

    if (startOffset === 0) {
      if (resumeFile) return "skipped";
      if (expectedSize !== undefined && lst.size !== expectedSize) return "skipped";
      unlinkSync(safePath);
      return "unlinked";
    }

    const openFlags = fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(safePath, openFlags);
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile() || fst.size <= startOffset) return "skipped";
      if (expectedSize !== undefined && fst.size !== expectedSize) return "skipped";
      const boundary = Buffer.alloc(1);
      const read = readSync(fd, boundary, 0, 1, startOffset - 1);
      if (read !== 1 || boundary[0] !== 0x0a) return "skipped";
      ftruncateSync(fd, startOffset);
      return "truncated";
    } finally {
      closeSync(fd);
    }
  } catch {
    return "skipped";
  }
}
