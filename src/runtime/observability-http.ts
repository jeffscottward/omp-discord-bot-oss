/**
 * Canonical loopback-only, read-only HTTP observability handlers for
 * Turbo Console Logging (`/logs`, `/logs/stream` SSE) and live XState v5
 * statecharts (`/statecharts`, `/statecharts/:id`).
 *
 * Security & reliability invariants:
 *   - Strict query-parameter allowlist (`ALLOWED_LOG_QUERY_PARAMS`).
 *   - Read-only GET endpoints only; never mutates bot state.
 *   - All JSON responses set `Cache-Control: no-store`; SSE sets
 *     `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`,
 *     and `X-Accel-Buffering: no`.
 *   - SSE calls `server?.timeout(req, 0)` so Bun's 10 s `idleTimeout` never
 *     kills long-lived log/state streams.
 *   - Keepalive comments (`: keepalive <iso>\n\n`) run every 15 s on an
 *     `.unref()`'d timer that is unconditionally cleared alongside hub and
 *     state subscriptions on `req.signal` abort or stream cancel (zero leaks).
 *   - Every log entry, hello payload, SSE event, and statechart payload is
 *     defensively redacted via `redactPayload` before serialization.
 */
import { redactPayload, redactString } from "../core/redact.ts";
import {
  MAX_QUERY_LIMIT,
  turboError,
  turboHub,
  TurboLogHub,
  type TurboLogEntry,
  type TurboLogQuery,
} from "../core/turbo-log.ts";
import {
  createDefaultRegistry,
  type LiveActorView,
  type MachineRegistry,
  type SerializedMachineGraph,
  type StatechartsPayload,
  type TransitionRecord,
} from "../machines/registry.ts";

const FILE = "src/runtime/observability-http.ts";
const MAX_STRING_PARAM_LEN = 512;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_SSE_HIGH_WATER_MARK = 128;
const MAX_SSE_BACKPRESSURE_DROPS = 16;
export const MAX_SSE_CLIENTS = 32;

export const ALLOWED_LOG_QUERY_PARAMS = [
  "limit",
  "afterSeq",
  "level",
  "machineId",
  "file",
  "fn",
  "jobId",
  "channelId",
  "runId",
  "cardId",
  "q",
] as const;

export type AllowedLogQueryParam = (typeof ALLOWED_LOG_QUERY_PARAMS)[number];

const ALLOWED_PARAM_SET: ReadonlySet<string> = new Set(ALLOWED_LOG_QUERY_PARAMS);

export interface ObservabilityServerLike {
  timeout(req: Request, seconds: number): void;
}

export interface ObservabilityHealthSummary {
  logsBuffered: number;
  activeActors: number;
  machines: number;
}

export interface ObservabilityHandlersDeps {
  hub?: TurboLogHub;
  registry?: MachineRegistry;
  getStatecharts?: () => StatechartsPayload | unknown;
  onStateSubscribe?: (fn: (ev: unknown) => void) => () => void;
  /** Optional override for SSE keepalive interval in milliseconds (defaults to 15 000 ms). */
  keepaliveMs?: number;
  /** Optional maximum concurrent SSE clients allowed on `/logs/stream` (defaults to 32). */
  maxSseClients?: number;
}

export interface ObservabilityHandlers {
  handleGetLogs(url: URL): Response;
  handleGetLogsStream(req: Request, url: URL, server?: ObservabilityServerLike): Response;
  handleGetStatecharts(): Response;
  handleGetStatechartById(machineId: string): Response;
  handleRoute(req: Request, url: URL, server?: ObservabilityServerLike): Response | null;
  getHealthSummary(): ObservabilityHealthSummary;
}

export interface ParsedLogQueryResult {
  ok: true;
  query: TurboLogQuery;
  ignoredParams: string[];
}

export interface ParsedLogQueryError {
  ok: false;
  error: string;
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

let lazyDefaultRegistry: MachineRegistry | null = null;

function getDefaultObservabilityRegistry(): MachineRegistry {
  if (lazyDefaultRegistry === null) {
    lazyDefaultRegistry = createDefaultRegistry();
  }
  return lazyDefaultRegistry;
}

function jsonNoStore(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE_HEADERS });
}

function parseStrictNonNegativeInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return n;
}

function parseStrictPositiveInt(raw: string): number | null {
  const n = parseStrictNonNegativeInt(raw);
  if (n === null || n < 1) return null;
  return n;
}

function cleanStringParam(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_STRING_PARAM_LEN);
}

/**
 * Extracts only allowlisted query params (`ALLOWED_LOG_QUERY_PARAMS`) from a URL,
 * validating integer bounds for `limit` and `afterSeq`.
 */
export function parseLogQueryParams(url: URL): ParsedLogQueryResult | ParsedLogQueryError {
  const ignoredParams: string[] = [];
  for (const key of url.searchParams.keys()) {
    if (!ALLOWED_PARAM_SET.has(key)) {
      ignoredParams.push(key);
    }
  }

  const query: TurboLogQuery = {};

  const rawLimit = url.searchParams.get("limit");
  if (rawLimit !== null && rawLimit.trim() !== "") {
    const parsed = parseStrictPositiveInt(rawLimit);
    if (parsed === null) {
      return { ok: false, error: "limit must be a positive integer" };
    }
    query.limit = Math.min(MAX_QUERY_LIMIT, parsed);
  }

  const rawAfterSeq = url.searchParams.get("afterSeq");
  if (rawAfterSeq !== null && rawAfterSeq.trim() !== "") {
    const parsed = parseStrictNonNegativeInt(rawAfterSeq);
    if (parsed === null) {
      return { ok: false, error: "afterSeq must be a non-negative integer" };
    }
    query.afterSeq = parsed;
  }

  const stringKeys = [
    "level",
    "machineId",
    "file",
    "fn",
    "jobId",
    "channelId",
    "runId",
    "cardId",
    "q",
  ] as const;

  for (const key of stringKeys) {
    const val = cleanStringParam(url.searchParams.get(key));
    if (val !== undefined) {
      query[key] = val;
    }
  }

  return { ok: true, query, ignoredParams };
}

function safeJsonStringify(value: unknown): string {
  try {
    const out = JSON.stringify(value);
    return out === undefined ? "null" : out;
  } catch (err) {
    return JSON.stringify({
      error: "serialization_failed",
      message: redactString(err instanceof Error ? err.message : String(err)),
    });
  }
}

function formatSseData(data: unknown): string {
  const payload = safeJsonStringify(data);
  const lines = payload.split(/\r?\n/).map((line) => `data: ${line}`);
  return `${lines.join("\n")}\n\n`;
}

function formatSseEvent(event: string, data: unknown, id?: string): string {
  const payload = safeJsonStringify(data);
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  for (const line of payload.split(/\r?\n/)) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join("\n")}\n\n`;
}

function matchesLiveQuery(entry: TurboLogEntry, q: TurboLogQuery): boolean {
  if (q.level && q.level.trim().length > 0) {
    const levels = new Set(
      q.level
        .split(",")
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean),
    );
    if (levels.size > 0 && !levels.has(entry.level)) return false;
  }
  if (q.machineId !== undefined && entry.machineId !== q.machineId) return false;
  if (q.file && !entry.file.toLowerCase().includes(q.file.toLowerCase())) return false;
  if (q.fn && !entry.fn.toLowerCase().includes(q.fn.toLowerCase())) return false;
  if (q.jobId !== undefined && entry.jobId !== q.jobId) return false;
  if (q.channelId !== undefined && entry.channelId !== q.channelId) return false;
  if (q.runId !== undefined && entry.runId !== q.runId) return false;
  if (q.cardId !== undefined && entry.cardId !== q.cardId) return false;
  if (q.q) {
    const needle = q.q.toLowerCase();
    const valStr =
      typeof entry.value === "string" ? entry.value : safeJsonStringify(entry.value);
    const hay =
      `${entry.formatted}\n${entry.label}\n${entry.varName}\n${entry.file}\n${entry.fn}\n${valStr}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

export function isObservabilityHandlers(
  value: ObservabilityHandlersDeps | ObservabilityHandlers | undefined,
): value is ObservabilityHandlers {
  return (
    value !== undefined &&
    typeof value === "object" &&
    "handleRoute" in value &&
    typeof value.handleRoute === "function"
  );
}

function asStatechartsObject(value: unknown): Partial<StatechartsPayload> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Partial<StatechartsPayload>;
  }
  return null;
}

export function createObservabilityHandlers(
  deps?: ObservabilityHandlersDeps,
): ObservabilityHandlers;
export function createObservabilityHandlers(
  hub: TurboLogHub,
  registry?: MachineRegistry,
): ObservabilityHandlers;
export function createObservabilityHandlers(
  depsOrHub?: ObservabilityHandlersDeps | TurboLogHub,
  maybeRegistry?: MachineRegistry,
): ObservabilityHandlers {
  const deps: ObservabilityHandlersDeps =
    depsOrHub instanceof TurboLogHub
      ? { hub: depsOrHub, registry: maybeRegistry }
      : (depsOrHub ?? {});

  const hub: TurboLogHub = deps.hub ?? turboHub;
  const registry: MachineRegistry | undefined =
    deps.registry ?? (deps.getStatecharts ? undefined : getDefaultObservabilityRegistry());
  const readStatecharts = (): unknown => {
    if (deps.getStatecharts) return deps.getStatecharts();
    return (registry ?? getDefaultObservabilityRegistry()).snapshot();
  };
  const subscribeState =
    deps.onStateSubscribe ??
    (registry ? (fn: (ev: unknown) => void) => registry.onSnapshotChange(fn) : undefined);

  const keepaliveMs =
    typeof deps.keepaliveMs === "number" &&
    Number.isFinite(deps.keepaliveMs) &&
    deps.keepaliveMs > 0
      ? Math.floor(deps.keepaliveMs)
      : DEFAULT_KEEPALIVE_MS;
  const maxSseClients =
    typeof deps.maxSseClients === "number" &&
    Number.isFinite(deps.maxSseClients) &&
    deps.maxSseClients >= 1
      ? Math.floor(deps.maxSseClients)
      : MAX_SSE_CLIENTS;
  let activeSseClients = 0;

  const encoder = new TextEncoder();

  function handleGetLogs(url: URL): Response {
    const parsed = parseLogQueryParams(url);
    if (!parsed.ok) {
      return jsonNoStore({ ok: false, error: parsed.error }, 400);
    }
    const entries = redactPayload(hub.query(parsed.query));
    const stats = redactPayload(hub.stats());
    return jsonNoStore({ ok: true, entries, stats });
  }

  function handleGetLogsStream(
    req: Request,
    url: URL,
    server?: ObservabilityServerLike,
  ): Response {
    const parsed = parseLogQueryParams(url);
    if (!parsed.ok) {
      return jsonNoStore({ ok: false, error: parsed.error }, 400);
    }

    if (activeSseClients >= maxSseClients) {
      return jsonNoStore({ ok: false, error: "too_many_sse_clients" }, 429);
    }

    // Disable Bun's 10 s idle timeout so long-lived SSE connections stay open.
    try {
      server?.timeout(req, 0);
    } catch {
      // Ignore if test server mock does not implement timeout().
    }

    activeSseClients += 1;
    let countedClient = true;

    const query: TurboLogQuery = { ...parsed.query };
    if (query.afterSeq === undefined) {
      const lastEventId = req.headers.get("last-event-id");
      if (lastEventId !== null && lastEventId.trim() !== "") {
        const parsedLastEventId = parseStrictNonNegativeInt(lastEventId);
        if (parsedLastEventId !== null) {
          query.afterSeq = parsedLastEventId;
        }
      }
    }

    let closed = false;
    let consecutiveBackpressureDrops = 0;
    let unsubHub: (() => void) | null = null;
    let unsubState: (() => void) | null = null;
    let keepaliveTimer: NodeJS.Timeout | null = null;
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    const onAbort = () => {
      cleanup();
    };

    function cleanup(): void {
      if (closed) return;
      closed = true;

      if (countedClient) {
        countedClient = false;
        activeSseClients = Math.max(0, activeSseClients - 1);
      }

      if (keepaliveTimer !== null) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }

      if (unsubHub !== null) {
        const u = unsubHub;
        unsubHub = null;
        try {
          u();
        } catch {
          // Ignore unsubscribe failure during teardown.
        }
      }

      if (unsubState !== null) {
        const u = unsubState;
        unsubState = null;
        try {
          u();
        } catch {
          // Ignore unsubscribe failure during teardown.
        }
      }

      req.signal.removeEventListener("abort", onAbort);

      if (streamController !== null) {
        const ctrl = streamController;
        streamController = null;
        try {
          ctrl.close();
        } catch {
          // Stream already closed or errored.
        }
      }
    }

    function enqueueRaw(chunk: string): boolean {
      if (closed || streamController === null) return false;
      if (streamController.desiredSize !== null && streamController.desiredSize <= 0) {
        consecutiveBackpressureDrops += 1;
        if (consecutiveBackpressureDrops >= MAX_SSE_BACKPRESSURE_DROPS) {
          cleanup();
        }
        return false;
      }
      consecutiveBackpressureDrops = 0;
      try {
        streamController.enqueue(encoder.encode(chunk));
        return true;
      } catch {
        cleanup();
        return false;
      }
    }

    function emitLogEntry(entry: TurboLogEntry): boolean {
      const safeEntry = redactPayload(entry);
      const id = String(entry.seq);
      return enqueueRaw(formatSseEvent("log", safeEntry, id));
    }

    let lastSentSeq = query.afterSeq ?? -1;
    let replayQueue: TurboLogEntry[] = [];
    let replayIndex = 0;
    const pendingLive: TurboLogEntry[] = [];
    let pendingLiveIndex = 0;
    let replaying = false;
    const maxPendingLiveDuringReplay = DEFAULT_SSE_HIGH_WATER_MARK + MAX_SSE_BACKPRESSURE_DROPS;

    function drainReplayChunk(controller: ReadableStreamDefaultController<Uint8Array>): void {
      if (closed || !replaying) return;
      while (!closed && replayIndex < replayQueue.length) {
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          return;
        }
        const entry = replayQueue[replayIndex]!;
        if (entry.seq <= lastSentSeq) {
          replayIndex += 1;
          continue;
        }
        if (!emitLogEntry(entry)) {
          return;
        }
        lastSentSeq = entry.seq;
        replayIndex += 1;
      }

      while (!closed && pendingLiveIndex < pendingLive.length) {
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          return;
        }
        const entry = pendingLive[pendingLiveIndex]!;
        if (entry.seq <= lastSentSeq || !matchesLiveQuery(entry, query)) {
          pendingLiveIndex += 1;
          continue;
        }
        if (!emitLogEntry(entry)) {
          return;
        }
        lastSentSeq = entry.seq;
        pendingLiveIndex += 1;
      }

      if (!closed && replayIndex >= replayQueue.length && pendingLiveIndex >= pendingLive.length) {
        replayQueue = [];
        replayIndex = 0;
        pendingLive.length = 0;
        pendingLiveIndex = 0;
        replaying = false;
      }
    }

    const stream = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          try {
            streamController = controller;

            if (req.signal.aborted) {
              cleanup();
              return;
            }

            req.signal.addEventListener("abort", onAbort, { once: true });

            // Subscribe before querying replay so no live event between snapshot and stream start is lost.
            if (query.afterSeq !== undefined) {
              replaying = true;
            }

            unsubHub = hub.subscribe((entry) => {
              if (closed) return;
              if (replaying) {
                if (entry.seq <= lastSentSeq || !matchesLiveQuery(entry, query)) return;
                if (pendingLive.length - pendingLiveIndex >= maxPendingLiveDuringReplay) {
                  cleanup();
                  return;
                }
                pendingLive.push(entry);
                return;
              }
              if (entry.seq <= lastSentSeq) return;
              if (!matchesLiveQuery(entry, query)) return;
              if (emitLogEntry(entry)) {
                lastSentSeq = entry.seq;
              }
            });

            // Send immediate hello frame so EventSource clients mark the stream live right away.
            enqueueRaw(
              formatSseData({
                type: "hello",
                ts: new Date().toISOString(),
                stats: redactPayload(hub.stats()),
              }),
            );

            if (query.afterSeq !== undefined && !closed) {
              replayQueue = hub.query({
                ...query,
                limit: query.limit ?? MAX_QUERY_LIMIT,
              });
              replayIndex = 0;
              if (replayQueue.length === 0 && pendingLive.length === 0) {
                replaying = false;
              }
            }

            if (!closed && subscribeState) {
              unsubState = subscribeState(() => {
                if (closed) return;
                enqueueRaw(
                  formatSseEvent(
                    "state",
                    redactPayload({
                      type: "state-changed",
                      ts: new Date().toISOString(),
                    }),
                  ),
                );
              });
            }

            if (!closed) {
              keepaliveTimer = setInterval(() => {
                if (closed || req.signal.aborted) {
                  cleanup();
                  return;
                }
                enqueueRaw(`: keepalive ${new Date().toISOString()}\n\n`);
              }, keepaliveMs);
              keepaliveTimer.unref?.();
            }
          } catch {
            cleanup();
          }
        },
        pull(controller) {
          try {
            drainReplayChunk(controller);
          } catch {
            cleanup();
          }
        },
        cancel() {
          cleanup();
        },
      },
      { highWaterMark: DEFAULT_SSE_HIGH_WATER_MARK },
    );

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  function handleGetStatecharts(): Response {
    try {
      const snapshot = redactPayload(readStatecharts());
      const obj = asStatechartsObject(snapshot);
      if (obj !== null) {
        return jsonNoStore({ ok: true, ...obj });
      }
      return jsonNoStore({ ok: true, statecharts: snapshot });
    } catch (err) {
      turboError(
        { file: FILE, fn: "handleGetStatecharts", label: "observability:statecharts-error" },
        "statechartsError",
        err,
        "observability:statecharts-error",
        hub,
      );
      return jsonNoStore(
        {
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
        500,
      );
    }
  }

  function handleGetStatechartById(machineId: string): Response {
    const cleanId = machineId.trim();
    if (!cleanId) {
      return jsonNoStore({ ok: false, error: "unknown machine" }, 404);
    }
    try {
      const rawSnapshot = readStatecharts();
      const obj = asStatechartsObject(rawSnapshot);
      const machines = Array.isArray(obj?.machines)
        ? (obj.machines as SerializedMachineGraph[])
        : [];
      const machine = machines.find((m) => m && m.id === cleanId);
      if (!machine) {
        return jsonNoStore(
          {
            ok: false,
            error: "unknown machine",
            machineId: redactString(cleanId).slice(0, MAX_STRING_PARAM_LEN),
          },
          404,
        );
      }

      const activeActors = (
        Array.isArray(obj?.activeActors) ? (obj.activeActors as LiveActorView[]) : []
      ).filter((a) => a && a.machineId === cleanId);

      const recentCompleted = (
        Array.isArray(obj?.recentCompleted) ? (obj.recentCompleted as LiveActorView[]) : []
      ).filter((a) => a && a.machineId === cleanId);

      const recentTransitions: TransitionRecord[] = registry
        ? registry.getMachineTransitions(cleanId)
        : (
            Array.isArray(obj?.recentTransitions)
              ? (obj.recentTransitions as TransitionRecord[])
              : []
          ).filter((t) => t && t.machineId === cleanId);

      const payload = redactPayload({
        generatedAt:
          typeof obj?.generatedAt === "string" ? obj.generatedAt : new Date().toISOString(),
        machine,
        activeActors,
        recentCompleted,
        recentTransitions,
        totals: {
          activeActors: activeActors.length,
          recentCompleted: recentCompleted.length,
          recentTransitions: recentTransitions.length,
        },
      }) as Record<string, unknown>;

      return jsonNoStore({ ok: true, ...payload });
    } catch (err) {
      turboError(
        { file: FILE, fn: "handleGetStatechartById", label: "observability:statechart-id-error" },
        "statechartIdError",
        err,
        "observability:statechart-id-error",
        hub,
      );
      return jsonNoStore(
        {
          ok: false,
          error: redactString(err instanceof Error ? err.message : String(err)),
        },
        500,
      );
    }
  }

  function handleRoute(
    req: Request,
    url: URL,
    server?: ObservabilityServerLike,
  ): Response | null {
    if (req.method !== "GET") return null;
    if (url.pathname === "/logs") return handleGetLogs(url);
    if (url.pathname === "/logs/stream") return handleGetLogsStream(req, url, server);
    if (url.pathname === "/statecharts") return handleGetStatecharts();

    const singleMatch = url.pathname.match(/^\/statecharts\/([^/]+)$/);
    if (singleMatch) {
      let decoded = "";
      try {
        decoded = decodeURIComponent(singleMatch[1]!);
      } catch {
        return jsonNoStore({ ok: false, error: "invalid machine id" }, 400);
      }
      return handleGetStatechartById(decoded);
    }
    return null;
  }

  function getHealthSummary(): ObservabilityHealthSummary {
    const logsBuffered = hub.stats().buffered;
    let activeActors = 0;
    let machines = 0;
    try {
      const snap = asStatechartsObject(readStatecharts());
      if (snap?.totals && typeof snap.totals === "object") {
        activeActors = Number(snap.totals.activeActors ?? 0);
        machines = Number(snap.totals.machines ?? 0);
      } else {
        activeActors = Array.isArray(snap?.activeActors) ? snap.activeActors.length : 0;
        machines = Array.isArray(snap?.machines) ? snap.machines.length : 0;
      }
    } catch {
      // Never let observability summary fail /health.
    }
    return { logsBuffered, activeActors, machines };
  }

  return {
    handleGetLogs,
    handleGetLogsStream,
    handleGetStatecharts,
    handleGetStatechartById,
    handleRoute,
    getHealthSummary,
  };
}

const cachedHandlersByDeps = new WeakMap<ObservabilityHandlersDeps, ObservabilityHandlers>();
let defaultCachedHandlers: ObservabilityHandlers | null = null;

function resolveObservabilityHandlers(
  deps?: ObservabilityHandlersDeps | ObservabilityHandlers,
): ObservabilityHandlers {
  if (isObservabilityHandlers(deps)) return deps;
  if (!deps) {
    if (defaultCachedHandlers === null) {
      defaultCachedHandlers = createObservabilityHandlers();
    }
    return defaultCachedHandlers;
  }
  let handlers = cachedHandlersByDeps.get(deps);
  if (!handlers) {
    handlers = createObservabilityHandlers(deps);
    cachedHandlersByDeps.set(deps, handlers);
  }
  return handlers;
}

export function handleObservabilityRoute(
  req: Request,
  url: URL,
  deps?: ObservabilityHandlersDeps | ObservabilityHandlers,
  server?: ObservabilityServerLike,
): Response | null {
  const handlers = resolveObservabilityHandlers(deps);
  return handlers.handleRoute(req, url, server);
}

export function getObservabilityHealthSummary(
  deps?: ObservabilityHandlersDeps | ObservabilityHandlers,
): ObservabilityHealthSummary {
  const handlers = resolveObservabilityHandlers(deps);
  return handlers.getHealthSummary();
}
