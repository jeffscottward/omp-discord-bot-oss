/**
 * Live XState v5 statechart for a single OMP turn execution lifecycle.
 * Enforces the core display-model invariant:
 *   effectiveDisplayModel    === (observedModel ?? requestedModel)
 *   effectiveDisplayThinking === (observedThinking ?? requestedThinking)
 * Never surfaces a stale pre-run model once runtime telemetry observes a model or fallback.
 */
import { assign, setup } from "xstate";

export interface RunTurnMachineContext {
  runId: string;
  jobId: string;
  channelId: string;
  sessionKey: string;
  sessionFile: string | null;
  startOffset: number;
  requestedModel: string | null;
  requestedThinking: string | null;
  modelSource: string | null;
  isolationTag: string | null;
  observedModel: string | null;
  observedThinking: string | null;
  effectiveDisplayModel: string | null;
  effectiveDisplayThinking: string | null;
  fallbackCount: number;
  lastFallback: string | null;
  toolCalls: number;
  exitCode: number | null;
  error: string | null;
  cancelRequested: boolean;
}

export interface RunTurnMachineInput {
  runId?: string;
  jobId?: string;
  channelId?: string;
  sessionKey?: string;
  sessionFile?: string | null;
  startOffset?: number;
  requestedModel?: string | null;
  requestedThinking?: string | null;
  modelSource?: string | null;
  isolationTag?: string | null;
}

export type RunTurnMachineEvent =
  | {
      type: "START_TURN";
      runId?: string;
      jobId?: string;
      channelId?: string;
      sessionKey?: string;
      isolationTag?: string | null;
    }
  | {
      type: "MODEL_RESOLVED";
      requestedModel?: string | null;
      requestedThinking?: string | null;
      modelSource?: string | null;
    }
  | { type: "RESOLVE_FAILED"; error?: string }
  | { type: "LOCK_ACQUIRED"; sessionFile?: string | null; startOffset?: number }
  | { type: "LOCK_FAILED"; error?: string }
  | { type: "SPAWNED"; sessionFile?: string | null; startOffset?: number }
  | { type: "OBSERVE_MODEL"; model?: string | null }
  | { type: "OBSERVE_THINKING"; thinking?: string | null }
  | { type: "FALLBACK_DETECTED"; fromModel?: string; toModel?: string; reason?: string }
  | { type: "TOOL_CALL"; toolName?: string }
  | { type: "HEARTBEAT_TICK" }
  | { type: "IDLE_TIMEOUT" }
  | { type: "HARD_TIMEOUT" }
  | { type: "CANCEL" }
  | {
      type: "PROCESS_EXIT";
      exitCode?: number;
      observedModel?: string | null;
      observedThinking?: string | null;
    }
  | { type: "PROCESS_ERROR"; error?: string }
  | {
      type: "FINAL_OBSERVED";
      observedModel?: string | null;
      observedThinking?: string | null;
    }
  | { type: "DELIVERED" }
  | { type: "DELIVERY_FAILED"; error?: string };

/**
 * Pure canonical display-model derivation invariant:
 * observed telemetry ALWAYS overrides pre-run requested values.
 */
export function computeEffectiveDisplay(ctx: {
  requestedModel: string | null;
  requestedThinking: string | null;
  observedModel: string | null;
  observedThinking: string | null;
}): {
  effectiveDisplayModel: string | null;
  effectiveDisplayThinking: string | null;
} {
  return {
    effectiveDisplayModel: ctx.observedModel ?? ctx.requestedModel,
    effectiveDisplayThinking: ctx.observedThinking ?? ctx.requestedThinking,
  };
}

export function createInitialRunTurnContext(input?: RunTurnMachineInput): RunTurnMachineContext {
  const requestedModel = input?.requestedModel ?? null;
  const requestedThinking = input?.requestedThinking ?? null;
  const display = computeEffectiveDisplay({
    requestedModel,
    requestedThinking,
    observedModel: null,
    observedThinking: null,
  });
  return {
    runId: input?.runId ?? "",
    jobId: input?.jobId ?? "",
    channelId: input?.channelId ?? "",
    sessionKey: input?.sessionKey ?? "",
    sessionFile: input?.sessionFile ?? null,
    startOffset: input?.startOffset ?? 0,
    requestedModel,
    requestedThinking,
    modelSource: input?.modelSource ?? null,
    isolationTag: input?.isolationTag ?? null,
    observedModel: null,
    observedThinking: null,
    effectiveDisplayModel: display.effectiveDisplayModel,
    effectiveDisplayThinking: display.effectiveDisplayThinking,
    fallbackCount: 0,
    lastFallback: null,
    toolCalls: 0,
    exitCode: null,
    error: null,
    cancelRequested: false,
  };
}

export const runTurnMachine = setup({
  types: {
    context: {} as RunTurnMachineContext,
    events: {} as RunTurnMachineEvent,
    input: {} as RunTurnMachineInput | undefined,
  },
  guards: {
    hasNonZeroExit: ({ context }) => context.exitCode !== null && context.exitCode !== 0,
  },
  actions: {
    recordStart: assign(({ context, event }) => {
      if (event.type !== "START_TURN") return context;
      return {
        ...context,
        runId: event.runId ?? context.runId,
        jobId: event.jobId ?? context.jobId,
        channelId: event.channelId ?? context.channelId,
        sessionKey: event.sessionKey ?? context.sessionKey,
        isolationTag: event.isolationTag ?? context.isolationTag,
        cancelRequested: false,
        error: null,
      };
    }),
    recordModelResolved: assign(({ context, event }) => {
      if (event.type !== "MODEL_RESOLVED") return context;
      const requestedModel = event.requestedModel !== undefined ? event.requestedModel : context.requestedModel;
      const requestedThinking =
        event.requestedThinking !== undefined ? event.requestedThinking : context.requestedThinking;
      const display = computeEffectiveDisplay({
        requestedModel,
        requestedThinking,
        observedModel: context.observedModel,
        observedThinking: context.observedThinking,
      });
      return {
        ...context,
        requestedModel,
        requestedThinking,
        modelSource: event.modelSource !== undefined ? event.modelSource : context.modelSource,
        ...display,
      };
    }),
    recordLockAcquired: assign(({ context, event }) => {
      if (event.type !== "LOCK_ACQUIRED") return context;
      return {
        ...context,
        sessionFile: event.sessionFile !== undefined ? event.sessionFile : context.sessionFile,
        startOffset: event.startOffset ?? context.startOffset,
      };
    }),
    recordSpawned: assign(({ context, event }) => {
      if (event.type !== "SPAWNED") return context;
      return {
        ...context,
        sessionFile: event.sessionFile !== undefined ? event.sessionFile : context.sessionFile,
        startOffset: event.startOffset ?? context.startOffset,
      };
    }),
    observeModel: assign(({ context, event }) => {
      if (event.type !== "OBSERVE_MODEL") return context;
      const observedModel = event.model ?? context.observedModel;
      const display = computeEffectiveDisplay({
        requestedModel: context.requestedModel,
        requestedThinking: context.requestedThinking,
        observedModel,
        observedThinking: context.observedThinking,
      });
      return {
        ...context,
        observedModel,
        ...display,
      };
    }),
    observeThinking: assign(({ context, event }) => {
      if (event.type !== "OBSERVE_THINKING") return context;
      const observedThinking = event.thinking ?? context.observedThinking;
      const display = computeEffectiveDisplay({
        requestedModel: context.requestedModel,
        requestedThinking: context.requestedThinking,
        observedModel: context.observedModel,
        observedThinking,
      });
      return {
        ...context,
        observedThinking,
        ...display,
      };
    }),
    recordFallback: assign(({ context, event }) => {
      if (event.type !== "FALLBACK_DETECTED") return context;
      const observedModel = event.toModel ?? context.observedModel;
      const display = computeEffectiveDisplay({
        requestedModel: context.requestedModel,
        requestedThinking: context.requestedThinking,
        observedModel,
        observedThinking: context.observedThinking,
      });
      const label =
        event.fromModel && event.toModel
          ? `${event.fromModel} -> ${event.toModel}${event.reason ? ` (${event.reason})` : ""}`
          : event.toModel ?? event.reason ?? "fallback";
      return {
        ...context,
        fallbackCount: context.fallbackCount + 1,
        lastFallback: label,
        observedModel,
        ...display,
      };
    }),
    incrementToolCalls: assign(({ context }) => ({
      ...context,
      toolCalls: context.toolCalls + 1,
    })),
    recordProcessExit: assign(({ context, event }) => {
      if (event.type !== "PROCESS_EXIT") return context;
      const observedModel = event.observedModel ?? context.observedModel;
      const observedThinking = event.observedThinking ?? context.observedThinking;
      const display = computeEffectiveDisplay({
        requestedModel: context.requestedModel,
        requestedThinking: context.requestedThinking,
        observedModel,
        observedThinking,
      });
      return {
        ...context,
        exitCode: event.exitCode ?? 0,
        observedModel,
        observedThinking,
        ...display,
      };
    }),
    recordFinalObservation: assign(({ context, event }) => {
      if (event.type !== "FINAL_OBSERVED") return context;
      const observedModel = event.observedModel ?? context.observedModel;
      const observedThinking = event.observedThinking ?? context.observedThinking;
      const display = computeEffectiveDisplay({
        requestedModel: context.requestedModel,
        requestedThinking: context.requestedThinking,
        observedModel,
        observedThinking,
      });
      return {
        ...context,
        observedModel,
        observedThinking,
        ...display,
      };
    }),
    markCancelled: assign(({ context }) => ({
      ...context,
      cancelRequested: true,
    })),
    recordError: assign(({ context, event }) => ({
      ...context,
      error:
        event.type === "RESOLVE_FAILED" ||
        event.type === "LOCK_FAILED" ||
        event.type === "PROCESS_ERROR" ||
        event.type === "DELIVERY_FAILED"
          ? (event.error ?? event.type.toLowerCase())
          : "turn failed",
    })),
    recordNonZeroExitError: assign(({ context }) => ({
      ...context,
      error: context.error ?? `exit ${String(context.exitCode)}`,
    })),
  },
}).createMachine({
  id: "runTurn",
  context: ({ input }) => createInitialRunTurnContext(input),
  initial: "idle",
  meta: {
    description:
      "End-to-end execution lifecycle of an OMP turn, preserving observed-over-requested model and thinking display invariants.",
  },
  states: {
    idle: {
      tags: ["initial"],
      meta: {
        description: "Turn slot initialized and waiting to start.",
      },
      on: {
        START_TURN: {
          target: "resolvingModel",
          actions: "recordStart",
          description: "Start turn execution and resolve effective requested model and thinking.",
        },
      },
    },
    resolvingModel: {
      tags: ["setup"],
      meta: {
        description: "Resolves requested model, thinking level, model source, and isolation overrides.",
      },
      on: {
        MODEL_RESOLVED: {
          target: "waitingSessionLock",
          actions: "recordModelResolved",
          description: "Model config resolved; wait for exclusive session lock.",
        },
        CANCEL: {
          target: "cancelled",
          actions: "markCancelled",
          description: "Turn cancelled during model resolution.",
        },
        RESOLVE_FAILED: {
          target: "failed",
          actions: "recordError",
          description: "Model resolution failed.",
        },
      },
    },
    waitingSessionLock: {
      tags: ["waiting", "cancellable"],
      meta: {
        description: "Waiting to acquire the per-session lock before spawning OMP; immediately cancellable.",
      },
      on: {
        LOCK_ACQUIRED: {
          target: "spawning",
          actions: "recordLockAcquired",
          description: "Acquired session lock and captured baseline session file offset.",
        },
        CANCEL: {
          target: "cancelled",
          actions: "markCancelled",
          description: "Owner cancelled turn while waiting for session lock.",
        },
        LOCK_FAILED: {
          target: "failed",
          actions: "recordError",
          description: "Failed to acquire session lock.",
        },
      },
    },
    spawning: {
      tags: ["starting"],
      meta: {
        description: "Spawning the OMP worker child process with resolved flags and session binding.",
      },
      on: {
        SPAWNED: {
          target: "streaming",
          actions: "recordSpawned",
          description: "Child process spawned and streaming output.",
        },
        CANCEL: {
          target: "cancelled",
          actions: "markCancelled",
          description: "Cancelled during child process startup.",
        },
        PROCESS_ERROR: {
          target: "failed",
          actions: "recordError",
          description: "Failed to spawn OMP process.",
        },
      },
    },
    streaming: {
      tags: ["active", "running"],
      meta: {
        description:
          "OMP turn is actively streaming; tracks observed model/thinking, fallbacks, tool calls, heartbeats, timeouts, and cancellation.",
      },
      on: {
        OBSERVE_MODEL: {
          actions: "observeModel",
          description: "Observed actual runtime model; updates effectiveDisplayModel immediately.",
        },
        OBSERVE_THINKING: {
          actions: "observeThinking",
          description: "Observed actual runtime thinking level; updates effectiveDisplayThinking immediately.",
        },
        FALLBACK_DETECTED: {
          actions: "recordFallback",
          description: "Detected provider/model fallback and synchronized effective display model.",
        },
        TOOL_CALL: {
          actions: "incrementToolCalls",
          description: "Observed a tool invocation during streaming.",
        },
        HEARTBEAT_TICK: {
          description: "Heartbeat liveness tick received while streaming.",
        },
        IDLE_TIMEOUT: {
          target: "idleTimedOut",
          description: "Turn exceeded idle silence timeout without output or tool progress.",
        },
        HARD_TIMEOUT: {
          target: "timedOut",
          description: "Turn exceeded hard wall-clock execution timeout.",
        },
        CANCEL: {
          target: "cancelled",
          actions: "markCancelled",
          description: "Owner cancelled the active turn.",
        },
        PROCESS_EXIT: {
          target: "observingFinal",
          actions: "recordProcessExit",
          description: "OMP child process exited; read final session JSONL tail.",
        },
        PROCESS_ERROR: {
          target: "failed",
          actions: "recordError",
          description: "OMP child process emitted a fatal error.",
        },
      },
    },
    observingFinal: {
      tags: ["finalizing"],
      meta: {
        description: "Reads final session transcript entries after startOffset to lock in authoritative observed model and thinking.",
      },
      on: {
        FINAL_OBSERVED: {
          target: "delivering",
          actions: "recordFinalObservation",
          description: "Final telemetry parsed; proceed to outbound delivery.",
        },
        CANCEL: {
          target: "cancelled",
          actions: "markCancelled",
          description: "Cancelled before delivering final reply.",
        },
        PROCESS_ERROR: {
          target: "failed",
          actions: "recordError",
          description: "Failed to inspect final session transcript.",
        },
      },
    },
    delivering: {
      tags: ["delivering"],
      meta: {
        description: "Delivering final response and effective model footer to Discord.",
      },
      on: {
        DELIVERED: [
          {
            target: "failed",
            guard: "hasNonZeroExit",
            actions: "recordNonZeroExitError",
            description: "Turn output delivered after non-zero process exit; record failure.",
          },
          {
            target: "completed",
            description: "Turn output delivered successfully after clean exit.",
          },
        ],
        DELIVERY_FAILED: {
          target: "failed",
          actions: "recordError",
          description: "Outbound delivery failed.",
        },
        CANCEL: {
          target: "cancelled",
          actions: "markCancelled",
          description: "Cancelled during final delivery.",
        },
      },
    },
    completed: {
      type: "final",
      tags: ["terminal", "success"],
      meta: {
        description: "Turn finished cleanly and its output was delivered.",
      },
    },
    timedOut: {
      type: "final",
      tags: ["terminal", "timeout"],
      meta: {
        description: "Turn terminated by hard wall-clock timeout.",
      },
    },
    idleTimedOut: {
      type: "final",
      tags: ["terminal", "timeout"],
      meta: {
        description: "Turn terminated after exceeding idle output timeout.",
      },
    },
    cancelled: {
      type: "final",
      tags: ["terminal", "cancelled"],
      meta: {
        description: "Turn was cancelled by the owner or system control action.",
      },
    },
    failed: {
      type: "final",
      tags: ["terminal", "error"],
      meta: {
        description: "Turn failed due to resolution, lock, process, or delivery error.",
      },
    },
  },
});
