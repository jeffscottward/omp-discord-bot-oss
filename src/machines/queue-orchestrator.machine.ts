/**
 * Live XState v5 parallel statechart for the JobQueue + ServiceMode orchestrator.
 * - Region `serviceMode`: active <-> maintenancePaused (with bypassPause guard for allowlisted channels)
 *   <-> draining (bounded DRAIN_EXPIRED TTL recovery) <-> ibkrYielding (explicit isFirstmateMirrorKey guard).
 * - Region `scheduler`: idle <-> running <-> finalizingOnDone (enforces onDone completes BEFORE pumping
 *   the next same-key job, fixing BUG-05, and explicitly clears triageActive on BOTH JOB_DONE/ON_DONE_COMPLETE
 *   and JOB_CANCELLED, fixing permanent triage deadlock).
 */
import { assign, setup } from "xstate";

export interface QueueOrchestratorContext {
  queuedCount: number;
  runningCount: number;
  activeKey: string | null;
  pendingOnDoneKey: string | null;
  triageActive: boolean;
  pauseReason: string | null;
  drainReason: string | null;
  drainTtlMs: number | null;
  drainExpiresAt: number | null;
  allowlistedChannels: string[];
  firstmateChannelId: string | null;
  ibkrYieldKey: string | null;
  completedCount: number;
  cancelledCount: number;
  lastChannelId: string | null;
}

export interface QueueOrchestratorInput {
  allowlistedChannels?: string[];
  firstmateChannelId?: string | null;
  triageActive?: boolean;
}

export type QueueOrchestratorEvent =
  | {
      type: "ENQUEUE";
      key?: string;
      channelId?: string;
      bypassPause?: boolean;
      isTriage?: boolean;
    }
  | {
      type: "START_NEXT";
      key?: string;
      channelId?: string;
      bypassPause?: boolean;
      isTriage?: boolean;
      isFirstmateMirror?: boolean;
      isTrading?: boolean;
    }
  | { type: "JOB_RUN_FINISHED"; key?: string }
  | { type: "ON_DONE_COMPLETE"; key?: string }
  | { type: "JOB_CANCELLED"; key?: string }
  | { type: "PAUSE_ON"; reason?: string }
  | { type: "PAUSE_OFF" }
  | { type: "DRAIN_START"; reason?: string; ttlMs?: number; expiresAt?: number }
  | { type: "DRAIN_CLEAR" }
  | { type: "DRAIN_EXPIRED" }
  | { type: "IBKR_YIELD_START"; key?: string; isFirstmateMirror?: boolean }
  | { type: "IBKR_YIELD_END" }
  | { type: "HARD_PAUSE"; reason?: string };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isFirstmateKeyValue(
  key: string | null | undefined,
  firstmateChannelId?: string | null,
  explicitFlag?: boolean,
): boolean {
  if (explicitFlag === true) return true;
  if (!key) return false;
  const fmId = firstmateChannelId?.trim();
  if (fmId) {
    const escaped = escapeRegExp(fmId);
    return new RegExp(`^(?:(?:mirror|voice|dm)-)?${escaped}(?:$|:)`, "i").test(key);
  }
  return /^(?:(?:mirror|voice|dm)-firstmate|mirror:firstmate|firstmate:mirror|fm-mirror:)/i.test(key);
}

export function isFirstmateMirrorKeyValue(
  key: string | null | undefined,
  explicitFlag?: boolean,
  firstmateChannelId?: string | null,
): boolean {
  return isFirstmateKeyValue(key, firstmateChannelId, explicitFlag);
}

export function isTradingKeyValue(
  key: string | null | undefined,
  explicitFlag?: boolean,
): boolean {
  if (explicitFlag === true) return true;
  if (!key) return false;
  return /^(?:trading|stack-trading)(?:$|[:-])/i.test(key);
}

export function createInitialQueueOrchestratorContext(
  input?: QueueOrchestratorInput,
): QueueOrchestratorContext {
  return {
    queuedCount: 0,
    runningCount: 0,
    activeKey: null,
    pendingOnDoneKey: null,
    triageActive: input?.triageActive ?? false,
    pauseReason: null,
    drainReason: null,
    drainTtlMs: null,
    drainExpiresAt: null,
    allowlistedChannels: input?.allowlistedChannels ? [...input.allowlistedChannels] : [],
    firstmateChannelId: input?.firstmateChannelId ?? null,
    ibkrYieldKey: null,
    completedCount: 0,
    cancelledCount: 0,
    lastChannelId: null,
  };
}

export const queueOrchestratorMachine = setup({
  types: {
    context: {} as QueueOrchestratorContext,
    events: {} as QueueOrchestratorEvent,
    input: {} as QueueOrchestratorInput | undefined,
  },
  guards: {
    bypassPause: ({ context, event }) => {
      if (event.type !== "ENQUEUE" && event.type !== "START_NEXT") return false;
      if (event.bypassPause === true) return true;
      if (event.channelId && context.allowlistedChannels.includes(event.channelId)) return true;
      return false;
    },
    isFirstmateMirrorKey: ({ context, event }) => {
      if (event.type !== "IBKR_YIELD_START") return false;
      return isFirstmateKeyValue(event.key, context.firstmateChannelId, event.isFirstmateMirror);
    },
    canStartNext: ({ context, event }) => {
      if (context.pendingOnDoneKey !== null) return false;
      if (context.drainReason !== null) return false;
      if (context.pauseReason !== null) {
        if (event.type !== "START_NEXT") return false;
        const allowed =
          event.bypassPause === true ||
          (typeof event.channelId === "string" && context.allowlistedChannels.includes(event.channelId));
        if (!allowed) return false;
      }
      if (context.ibkrYieldKey !== null && event.type === "START_NEXT") {
        const allowedDuringYield =
          isFirstmateKeyValue(event.key, context.firstmateChannelId, event.isFirstmateMirror) ||
          isTradingKeyValue(event.key, event.isTrading);
        if (!allowedDuringYield) return false;
      }
      return true;
    },
  },
  actions: {
    recordEnqueue: assign(({ context, event }) => {
      if (event.type !== "ENQUEUE") return context;
      return {
        ...context,
        queuedCount: context.queuedCount + 1,
        lastChannelId: event.channelId ?? context.lastChannelId,
      };
    }),
    markJobRunning: assign(({ context, event }) => {
      if (event.type !== "START_NEXT") return context;
      return {
        ...context,
        queuedCount: Math.max(0, context.queuedCount - 1),
        runningCount: context.runningCount + 1,
        activeKey: event.key ?? context.activeKey ?? "default",
        triageActive: event.isTriage === true ? true : context.triageActive,
        lastChannelId: event.channelId ?? context.lastChannelId,
      };
    }),
    enterFinalizingOnDone: assign(({ context, event }) => ({
      ...context,
      runningCount: Math.max(0, context.runningCount - 1),
      pendingOnDoneKey:
        event.type === "JOB_RUN_FINISHED" ? (event.key ?? context.activeKey ?? "default") : context.activeKey,
    })),
    completeOnDone: assign(({ context }) => ({
      ...context,
      activeKey: null,
      pendingOnDoneKey: null,
      triageActive: false,
      completedCount: context.completedCount + 1,
    })),
    cancelActiveJob: assign(({ context }) => ({
      ...context,
      runningCount: Math.max(0, context.runningCount - 1),
      activeKey: null,
      pendingOnDoneKey: null,
      triageActive: false,
      cancelledCount: context.cancelledCount + 1,
    })),
    cancelIdleJob: assign(({ context }) => ({
      ...context,
      queuedCount: Math.max(0, context.queuedCount - 1),
      triageActive: false,
      cancelledCount: context.cancelledCount + 1,
    })),
    recordPauseOn: assign(({ context, event }) => ({
      ...context,
      pauseReason:
        event.type === "PAUSE_ON" || event.type === "HARD_PAUSE"
          ? (event.reason ?? "maintenance")
          : "maintenance",
    })),
    clearPause: assign(({ context }) => ({
      ...context,
      pauseReason: null,
    })),
    recordDrainStart: assign(({ context, event }) => {
      const ttlMs = event.type === "DRAIN_START" ? (event.ttlMs ?? 120_000) : 120_000;
      const expiresAt =
        event.type === "DRAIN_START" && event.expiresAt !== undefined
          ? event.expiresAt
          : Date.now() + ttlMs;
      return {
        ...context,
        drainReason: event.type === "DRAIN_START" ? (event.reason ?? "restart-drain") : "restart-drain",
        drainTtlMs: ttlMs,
        drainExpiresAt: expiresAt,
      };
    }),
    clearDrain: assign(({ context }) => ({
      ...context,
      drainReason: null,
      drainTtlMs: null,
      drainExpiresAt: null,
    })),
    recordIbkrYield: assign(({ context, event }) => ({
      ...context,
      ibkrYieldKey:
        event.type === "IBKR_YIELD_START"
          ? (event.key ?? (context.firstmateChannelId ? `mirror-${context.firstmateChannelId}` : "mirror-firstmate"))
          : (context.firstmateChannelId ? `mirror-${context.firstmateChannelId}` : "mirror-firstmate"),
    })),
    clearIbkrYield: assign(({ context }) => ({
      ...context,
      ibkrYieldKey: null,
    })),
  },
}).createMachine({
  id: "queueOrchestrator",
  type: "parallel",
  context: ({ input }) => createInitialQueueOrchestratorContext(input),
  meta: {
    description:
      "Parallel orchestrator governing bot service mode (active, maintenance pause, bounded drain, IBKR mirror yield) alongside serial-per-key job scheduling with onDone barriers.",
  },
  states: {
    serviceMode: {
      initial: "active",
      tags: ["region"],
      meta: {
        description: "Global admission and maintenance mode controlling whether background jobs may start.",
      },
      states: {
        active: {
          tags: ["initial", "service-active"],
          meta: {
            description: "Normal operation: all queues accept and schedule work.",
          },
          on: {
            PAUSE_ON: {
              target: "maintenancePaused",
              actions: "recordPauseOn",
              description: "Enter maintenance pause; hold background jobs while permitting allowlisted bypasses.",
            },
            HARD_PAUSE: {
              target: "maintenancePaused",
              actions: "recordPauseOn",
              description: "Emergency pause halting active work and holding background queues.",
            },
            DRAIN_START: {
              target: "draining",
              actions: "recordDrainStart",
              description: "Start bounded restart/shutdown drain with expiration TTL.",
            },
            IBKR_YIELD_START: {
              target: "ibkrYielding",
              guard: "isFirstmateMirrorKey",
              actions: "recordIbkrYield",
              description: "Yield FIRSTMATE mirror queue while IBKR live session owns priority.",
            },
          },
        },
        maintenancePaused: {
          tags: ["paused"],
          meta: {
            description:
              "Maintenance pause active: background/restored jobs wait, while allowlisted test channels and explicit bypassPause owner turns still pass.",
          },
          on: {
            PAUSE_OFF: {
              target: "active",
              actions: "clearPause",
              description: "Resume normal queue operation.",
            },
            DRAIN_START: {
              target: "draining",
              actions: ["clearPause", "recordDrainStart"],
              description: "Transition from pause directly into bounded drain.",
            },
            START_NEXT: {
              guard: "bypassPause",
              description: "Allow allowlisted test channels or bypassPause owner turns to start during maintenance pause.",
            },
          },
        },
        draining: {
          tags: ["draining"],
          meta: {
            description:
              "Draining in-flight turns before restart; automatically recovers to active on DRAIN_EXPIRED TTL.",
          },
          on: {
            DRAIN_CLEAR: {
              target: "active",
              actions: "clearDrain",
              description: "Drain explicitly cleared; resume normal service.",
            },
            DRAIN_EXPIRED: {
              target: "active",
              actions: "clearDrain",
              description: "Bounded drain TTL expired; auto-recover back to active mode.",
            },
            PAUSE_ON: {
              target: "maintenancePaused",
              actions: ["clearDrain", "recordPauseOn"],
              description: "Switch from draining into maintenance pause.",
            },
            HARD_PAUSE: {
              target: "maintenancePaused",
              actions: ["clearDrain", "recordPauseOn"],
              description: "Hard pause during drain.",
            },
          },
        },
        ibkrYielding: {
          tags: ["yielding"],
          meta: {
            description:
              "Yielding non-FIRSTMATE non-trading queues while FIRSTMATE and trading turns retain priority for live IBKR automation.",
          },
          on: {
            IBKR_YIELD_END: {
              target: "active",
              actions: "clearIbkrYield",
              description: "IBKR yield window finished; resume normal mirror dispatch.",
            },
            PAUSE_ON: {
              target: "maintenancePaused",
              actions: ["clearIbkrYield", "recordPauseOn"],
              description: "Enter maintenance pause from IBKR yield.",
            },
            HARD_PAUSE: {
              target: "maintenancePaused",
              actions: ["clearIbkrYield", "recordPauseOn"],
              description: "Emergency hard pause from IBKR yield.",
            },
            DRAIN_START: {
              target: "draining",
              actions: ["clearIbkrYield", "recordDrainStart"],
              description: "Begin bounded drain from IBKR yield.",
            },
          },
        },
      },
    },
    scheduler: {
      initial: "idle",
      tags: ["region"],
      meta: {
        description:
          "Per-key serial job scheduler enforcing onDone completion before starting the next same-key job and clearing triageActive on all exit paths.",
      },
      states: {
        idle: {
          tags: ["initial", "scheduler-idle"],
          meta: {
            description: "No job currently executing for this key; ready to enqueue or start the next job.",
          },
          on: {
            ENQUEUE: {
              actions: "recordEnqueue",
              description: "Enqueue a job into the pending queue.",
            },
            START_NEXT: {
              target: "running",
              guard: "canStartNext",
              actions: "markJobRunning",
              description: "Start the next queued job once no onDone barrier is pending.",
            },
            JOB_CANCELLED: {
              actions: "cancelIdleJob",
              description: "Queued or idle job cancelled; clear triageActive and decrement queuedCount.",
            },
          },
        },
        running: {
          tags: ["scheduler-running"],
          meta: {
            description: "Job is actively running; further jobs for the same key wait in queue.",
          },
          on: {
            ENQUEUE: {
              actions: "recordEnqueue",
              description: "Queue additional work behind the active job.",
            },
            JOB_RUN_FINISHED: {
              target: "finalizingOnDone",
              actions: "enterFinalizingOnDone",
              description: "Job run finished; enter onDone barrier before pumping next same-key job.",
            },
            JOB_CANCELLED: {
              target: "idle",
              actions: "cancelActiveJob",
              description: "Active job cancelled; clear triageActive and release key cleanly.",
            },
            HARD_PAUSE: {
              target: "idle",
              actions: "cancelActiveJob",
              description: "Hard pause aborted the active job and cleared triageActive.",
            },
          },
        },
        finalizingOnDone: {
          tags: ["scheduler-barrier"],
          meta: {
            description:
              "Executing onDone cleanup/reporting barrier; prevents the next same-key job from starting prematurely (BUG-05).",
          },
          on: {
            ENQUEUE: {
              actions: "recordEnqueue",
              description: "Accept new queued jobs while onDone barrier finishes.",
            },
            ON_DONE_COMPLETE: {
              target: "idle",
              actions: "completeOnDone",
              description: "onDone completed; clear triageActive and unlock scheduler for START_NEXT.",
            },
            JOB_CANCELLED: {
              target: "idle",
              actions: "cancelActiveJob",
              description: "Job cancelled during finalization; clear triageActive and release barrier.",
            },
          },
        },
      },
    },
  },
});
