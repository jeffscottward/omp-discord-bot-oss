/**
 * Live XState v5 statechart for a mirrored herdr pane channel.
 * - Top-level: discovered -> active (parallel: channelBinding + deliveryLifecycle) -> archived (final).
 * - Channel binding: threadOnly <-> promotedChannel, atomically updating `queueChannelId` on PROMOTE
 *   and RECREATE_CHANNEL so queued turns never target a deleted/stale channel.
 * - Delivery lifecycle: idle -> busy -> queuedForPane -> promptDelivered -> verifyingDelivery
 *   (bounded VERIFY_TIMEOUT_90S recovers to fallbackRun instead of 6-hour head-of-line lock!)
 *   -> unknownHealth (retries transient herdr errors before ever declaring paneGone!) -> paneGone -> archived.
 */
import { assign, setup } from "xstate";

export interface MirrorPaneContext {
  paneId: string;
  threadId: string | null;
  promotedChannelId: string | null;
  queueChannelId: string | null;
  recreateCount: number;
  pendingPromptId: string | null;
  verifiedCount: number;
  fallbackCount: number;
  healthRetryCount: number;
  maxHealthRetries: number;
  lastError: string | null;
}

export interface MirrorPaneInput {
  paneId?: string;
  threadId?: string | null;
  promotedChannelId?: string | null;
  maxHealthRetries?: number;
}

export type MirrorPaneEvent =
  | { type: "BIND_THREAD"; paneId?: string; threadId?: string }
  | { type: "PROMOTE"; channelId?: string }
  | { type: "RECREATE_CHANNEL"; channelId?: string }
  | { type: "DEMOTE_TO_THREAD" }
  | { type: "PANE_BUSY" }
  | { type: "PANE_IDLE" }
  | { type: "QUEUE_PROMPT"; promptId?: string }
  | { type: "DELIVER_PROMPT"; promptId?: string }
  | { type: "START_VERIFY" }
  | { type: "DELIVERY_VERIFIED" }
  | { type: "VERIFY_TIMEOUT_90S" }
  | { type: "FALLBACK_COMPLETE" }
  | { type: "HEALTH_ERROR"; error?: string }
  | { type: "HEALTH_RETRY" }
  | { type: "HEALTH_RECOVERED" }
  | { type: "HEALTH_RETRY_EXHAUSTED" }
  | { type: "PANE_RECOVERED" }
  | { type: "ARCHIVE" };

export function createInitialMirrorPaneContext(input?: MirrorPaneInput): MirrorPaneContext {
  const threadId = input?.threadId ?? null;
  const promotedChannelId = input?.promotedChannelId ?? null;
  return {
    paneId: input?.paneId ?? "",
    threadId,
    promotedChannelId,
    queueChannelId: promotedChannelId ?? threadId,
    recreateCount: 0,
    pendingPromptId: null,
    verifiedCount: 0,
    fallbackCount: 0,
    healthRetryCount: 0,
    maxHealthRetries: input?.maxHealthRetries ?? 3,
    lastError: null,
  };
}

export const mirrorPaneMachine = setup({
  types: {
    context: {} as MirrorPaneContext,
    events: {} as MirrorPaneEvent,
    input: {} as MirrorPaneInput | undefined,
  },
  guards: {
    canRetryHealth: ({ context }) => context.healthRetryCount < context.maxHealthRetries,
    healthRetriesExhausted: ({ context }) => context.healthRetryCount >= context.maxHealthRetries,
  },
  actions: {
    bindThread: assign(({ context, event }) => {
      if (event.type !== "BIND_THREAD") return context;
      const threadId = event.threadId ?? context.threadId ?? "thread-mirror";
      return {
        ...context,
        paneId: event.paneId ?? context.paneId,
        threadId,
        queueChannelId: context.promotedChannelId ?? threadId,
      };
    }),
    atomicPromoteChannel: assign(({ context, event }) => {
      const channelId =
        event.type === "PROMOTE"
          ? (event.channelId ?? `promoted-${context.paneId || "pane"}`)
          : context.promotedChannelId;
      return {
        ...context,
        promotedChannelId: channelId,
        queueChannelId: channelId,
      };
    }),
    atomicRecreateChannel: assign(({ context, event }) => {
      const nextCount = context.recreateCount + 1;
      const channelId =
        event.type === "RECREATE_CHANNEL"
          ? (event.channelId ?? `recreated-${context.paneId || "pane"}-${nextCount}`)
          : context.promotedChannelId;
      return {
        ...context,
        promotedChannelId: channelId,
        queueChannelId: channelId,
        recreateCount: nextCount,
      };
    }),
    demoteToThread: assign(({ context }) => ({
      ...context,
      promotedChannelId: null,
      queueChannelId: context.threadId,
    })),
    recordQueuedPrompt: assign(({ context, event }) => ({
      ...context,
      pendingPromptId:
        event.type === "QUEUE_PROMPT" || event.type === "DELIVER_PROMPT"
          ? (event.promptId ?? context.pendingPromptId ?? "prompt")
          : context.pendingPromptId,
    })),
    recordVerifiedDelivery: assign(({ context }) => ({
      ...context,
      pendingPromptId: null,
      verifiedCount: context.verifiedCount + 1,
      lastError: null,
    })),
    recordVerifyTimeoutFallback: assign(({ context }) => ({
      ...context,
      fallbackCount: context.fallbackCount + 1,
      lastError: "verify_timeout_90s",
    })),
    clearFallback: assign(({ context }) => ({
      ...context,
      pendingPromptId: null,
    })),
    recordHealthError: assign(({ context, event }) => ({
      ...context,
      lastError: event.type === "HEALTH_ERROR" ? (event.error ?? "transient herdr error") : "transient herdr error",
      healthRetryCount: context.healthRetryCount + 1,
    })),
    incrementHealthRetry: assign(({ context }) => ({
      ...context,
      healthRetryCount: context.healthRetryCount + 1,
    })),
    resetHealth: assign(({ context }) => ({
      ...context,
      pendingPromptId: null,
      healthRetryCount: 0,
      lastError: null,
    })),
  },
}).createMachine({
  id: "mirrorPane",
  context: ({ input }) => createInitialMirrorPaneContext(input),
  initial: "discovered",
  meta: {
    description:
      "Mirrored herdr pane lifecycle with atomic queueChannelId promotion/recreation, 90s delivery verification recovery, and transient health retry hysteresis.",
  },
  states: {
    discovered: {
      tags: ["initial"],
      meta: {
        description: "Herdr pane discovered and awaiting initial Discord thread binding.",
      },
      on: {
        BIND_THREAD: {
          target: "active",
          actions: "bindThread",
          description: "Bind pane to its mirror thread and initialize queueChannelId.",
        },
        ARCHIVE: {
          target: "archived",
          description: "Archive discovered pane before mirror activation.",
        },
      },
    },
    active: {
      type: "parallel",
      tags: ["active"],
      meta: {
        description: "Active mirror pane running channel binding and prompt delivery lifecycles concurrently.",
      },
      on: {
        ARCHIVE: {
          target: "archived",
          description: "Archive mirror pane and stop tracking.",
        },
      },
      states: {
        channelBinding: {
          initial: "threadOnly",
          tags: ["region"],
          meta: {
            description: "Tracks Discord thread vs promoted top-level channel binding and atomic queueChannelId updates.",
          },
          states: {
            threadOnly: {
              tags: ["initial", "thread"],
              meta: {
                description: "Mirror is bound to a Discord thread; queueChannelId equals threadId.",
              },
              on: {
                PROMOTE: {
                  target: "promotedChannel",
                  actions: "atomicPromoteChannel",
                  description: "Promote mirror thread to a dedicated channel and atomically update queueChannelId.",
                },
              },
            },
            promotedChannel: {
              tags: ["promoted"],
              meta: {
                description: "Mirror is bound to a promoted Discord channel; queueChannelId tracks the live channel.",
              },
              on: {
                RECREATE_CHANNEL: {
                  target: "promotedChannel",
                  reenter: true,
                  actions: "atomicRecreateChannel",
                  description: "Recreate missing promoted channel and atomically update queueChannelId.",
                },
                DEMOTE_TO_THREAD: {
                  target: "threadOnly",
                  actions: "demoteToThread",
                  description: "Fall back to mirror thread and restore queueChannelId to threadId.",
                },
              },
            },
          },
        },
        deliveryLifecycle: {
          initial: "idle",
          tags: ["region"],
          meta: {
            description:
              "Prompt delivery, bounded 90-second verification recovery, and transient herdr health probing.",
          },
          states: {
            idle: {
              tags: ["initial", "pane-idle"],
              meta: {
                description: "Mirrored pane is idle and ready to accept immediate prompt delivery.",
              },
              on: {
                PANE_BUSY: {
                  target: "busy",
                  description: "Pane became busy running another turn.",
                },
                DELIVER_PROMPT: {
                  target: "promptDelivered",
                  actions: "recordQueuedPrompt",
                  description: "Inject prompt directly into idle pane.",
                },
                HEALTH_ERROR: {
                  target: "unknownHealth",
                  actions: "recordHealthError",
                  description: "Transient herdr probe error; enter unknownHealth retry hysteresis.",
                },
              },
            },
            busy: {
              tags: ["pane-busy"],
              meta: {
                description: "Mirrored pane is currently busy; inbound prompts queue rather than collide.",
              },
              on: {
                QUEUE_PROMPT: {
                  target: "queuedForPane",
                  actions: "recordQueuedPrompt",
                  description: "Queue prompt to wait for pane idle boundary.",
                },
                PANE_IDLE: {
                  target: "idle",
                  description: "Pane returned to idle.",
                },
                HEALTH_ERROR: {
                  target: "unknownHealth",
                  actions: "recordHealthError",
                  description: "Transient herdr probe failure while busy.",
                },
              },
            },
            queuedForPane: {
              tags: ["queued"],
              meta: {
                description: "Prompt is queued waiting for the mirrored pane to accept input.",
              },
              on: {
                DELIVER_PROMPT: {
                  target: "promptDelivered",
                  actions: "recordQueuedPrompt",
                  description: "Pane became ready; deliver queued prompt.",
                },
                HEALTH_ERROR: {
                  target: "unknownHealth",
                  actions: "recordHealthError",
                  description: "Transient herdr probe error while waiting to deliver.",
                },
              },
            },
            promptDelivered: {
              tags: ["delivered"],
              meta: {
                description: "Prompt text was submitted to the pane; starting bounded delivery verification.",
              },
              on: {
                START_VERIFY: {
                  target: "verifyingDelivery",
                  description: "Begin 90-second verification watch for pane activity.",
                },
                HEALTH_ERROR: {
                  target: "unknownHealth",
                  actions: "recordHealthError",
                  description: "Transient herdr probe error immediately after prompt delivery.",
                },
              },
            },
            verifyingDelivery: {
              tags: ["verifying"],
              meta: {
                description:
                  "Verifying prompt pickup within 90s; VERIFY_TIMEOUT_90S recovers to fallbackRun instead of locking the queue for 6 hours.",
              },
              on: {
                DELIVERY_VERIFIED: {
                  target: "idle",
                  actions: "recordVerifiedDelivery",
                  description: "Pane confirmed prompt execution; return delivery lifecycle to idle.",
                },
                VERIFY_TIMEOUT_90S: {
                  target: "fallbackRun",
                  actions: "recordVerifyTimeoutFallback",
                  description: "90s verification timeout expired; recover via direct fallbackRun.",
                },
                HEALTH_ERROR: {
                  target: "unknownHealth",
                  actions: "recordHealthError",
                  description: "Transient herdr error during verification.",
                },
              },
            },
            fallbackRun: {
              tags: ["recovery"],
              meta: {
                description: "Executing bounded fallback turn after 90s pane delivery verification timeout.",
              },
              on: {
                FALLBACK_COMPLETE: {
                  target: "idle",
                  actions: "clearFallback",
                  description: "Fallback execution finished; return to idle.",
                },
                HEALTH_ERROR: {
                  target: "unknownHealth",
                  actions: "recordHealthError",
                  description: "Transient herdr error during fallback recovery.",
                },
              },
            },
            unknownHealth: {
              tags: ["health-check", "retry"],
              meta: {
                description:
                  "Transient herdr error state; retries probes up to maxHealthRetries before ever declaring paneGone.",
              },
              on: {
                HEALTH_ERROR: [
                  {
                    guard: "canRetryHealth",
                    actions: "recordHealthError",
                    description: "Record repeat transient herdr error while retries remain.",
                  },
                  {
                    target: "paneGone",
                    guard: "healthRetriesExhausted",
                    actions: "recordHealthError",
                    description: "Repeat health error after exhausting retries; confirm pane is gone.",
                  },
                ],
                HEALTH_RECOVERED: {
                  target: "idle",
                  actions: "resetHealth",
                  description: "Herdr probe succeeded; clear error counter and return to idle.",
                },
                HEALTH_RETRY: {
                  guard: "canRetryHealth",
                  actions: "incrementHealthRetry",
                  description: "Retry transient herdr health check before declaring paneGone.",
                },
                HEALTH_RETRY_EXHAUSTED: {
                  target: "paneGone",
                  guard: "healthRetriesExhausted",
                  description: "Retries exhausted; confirm pane is truly gone.",
                },
              },
            },
            paneGone: {
              tags: ["gone"],
              meta: {
                description: "Confirmed herdr pane is gone after exhausting transient health retries.",
              },
              on: {
                PANE_RECOVERED: {
                  target: "idle",
                  actions: "resetHealth",
                  description: "Pane reappeared; recover back to idle.",
                },
                ARCHIVE: {
                  target: "#mirrorPane.archived",
                  description: "Archive gone mirror pane.",
                },
              },
            },
          },
        },
      },
    },
    archived: {
      type: "final",
      tags: ["terminal", "archived"],
      meta: {
        description: "Mirror pane is archived and no longer tracked for live delivery.",
      },
    },
  },
});
