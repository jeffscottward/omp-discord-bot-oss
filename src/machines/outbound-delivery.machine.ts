/**
 * Live XState v5 statechart for outbound Discord delivery.
 * Pipeline: idle -> redacting -> renderingMedia -> splitting -> sending (with RATE_LIMITED -> backoffWait -> sending)
 * -> finalizingWorkingChrome (inFirstmate ? editInPlaceStripButtons : deleteWorkingNotice)
 * -> cleaningUpTemp -> delivered | failed.
 */
import { assign, setup } from "xstate";

export interface OutboundDeliveryContext {
  deliveryId: string;
  channelId: string;
  inFirstmate: boolean;
  redacted: boolean;
  mediaAttachments: number;
  totalChunks: number;
  sentChunks: number;
  rateLimitRetries: number;
  maxRateLimitRetries: number;
  retryAfterMs: number | null;
  chromeFinalizedMode: "none" | "editInPlaceStripButtons" | "deleteWorkingNotice";
  tempFilesCleaned: boolean;
  error: string | null;
}

export interface OutboundDeliveryInput {
  deliveryId?: string;
  channelId?: string;
  inFirstmate?: boolean;
  maxRateLimitRetries?: number;
}

export type OutboundDeliveryEvent =
  | {
      type: "BEGIN_DELIVERY";
      deliveryId?: string;
      channelId?: string;
      inFirstmate?: boolean;
    }
  | { type: "REDACTED" }
  | { type: "MEDIA_READY"; mediaAttachments?: number }
  | { type: "SKIP_MEDIA" }
  | { type: "CHUNKS_READY"; totalChunks?: number }
  | { type: "CHUNK_SENT" }
  | { type: "RATE_LIMITED"; retryAfterMs?: number }
  | { type: "BACKOFF_ELAPSED" }
  | { type: "RATE_LIMIT_EXHAUSTED"; error?: string }
  | { type: "SEND_OK" }
  | { type: "APPLY_FIRSTMATE_CHROME" }
  | { type: "APPLY_EDIT_IN_PLACE" }
  | { type: "APPLY_STANDARD_CHROME" }
  | { type: "CHROME_DONE" }
  | { type: "CLEANUP_DONE" }
  | { type: "DELIVERY_ERROR"; error?: string };

export function createInitialOutboundDeliveryContext(
  input?: OutboundDeliveryInput,
): OutboundDeliveryContext {
  return {
    deliveryId: input?.deliveryId ?? "",
    channelId: input?.channelId ?? "",
    inFirstmate: input?.inFirstmate ?? false,
    redacted: false,
    mediaAttachments: 0,
    totalChunks: 1,
    sentChunks: 0,
    rateLimitRetries: 0,
    maxRateLimitRetries: input?.maxRateLimitRetries ?? 5,
    retryAfterMs: null,
    chromeFinalizedMode: "none",
    tempFilesCleaned: false,
    error: null,
  };
}

export const outboundDeliveryMachine = setup({
  types: {
    context: {} as OutboundDeliveryContext,
    events: {} as OutboundDeliveryEvent,
    input: {} as OutboundDeliveryInput | undefined,
  },
  guards: {
    hasMoreChunks: ({ context }) => context.sentChunks + 1 < context.totalChunks,
    canRetryRateLimit: ({ context }) => context.rateLimitRetries <= context.maxRateLimitRetries,
    isInFirstmate: ({ context }) => context.inFirstmate,
    isNotInFirstmate: ({ context }) => !context.inFirstmate,
    hasNoError: ({ context }) => context.error === null,
    hasError: ({ context }) => context.error !== null,
  },
  actions: {
    recordBegin: assign(({ context, event }) => {
      if (event.type !== "BEGIN_DELIVERY") return context;
      return {
        ...context,
        deliveryId: event.deliveryId ?? context.deliveryId,
        channelId: event.channelId ?? context.channelId,
        inFirstmate: event.inFirstmate ?? context.inFirstmate,
        error: null,
        redacted: false,
        tempFilesCleaned: false,
      };
    }),
    markRedacted: assign(({ context }) => ({
      ...context,
      redacted: true,
    })),
    recordMedia: assign(({ context, event }) => ({
      ...context,
      mediaAttachments:
        event.type === "MEDIA_READY" ? (event.mediaAttachments ?? 1) : 0,
    })),
    recordChunks: assign(({ context, event }) => ({
      ...context,
      totalChunks:
        event.type === "CHUNKS_READY" ? Math.max(1, event.totalChunks ?? 1) : context.totalChunks,
      sentChunks: 0,
    })),
    advanceChunk: assign(({ context }) => ({
      ...context,
      sentChunks: context.sentChunks + 1,
    })),
    recordRateLimit: assign(({ context, event }) => ({
      ...context,
      rateLimitRetries: context.rateLimitRetries + 1,
      retryAfterMs: event.type === "RATE_LIMITED" ? (event.retryAfterMs ?? 1000) : 1000,
    })),
    clearRetryAfter: assign(({ context }) => ({
      ...context,
      retryAfterMs: null,
    })),
    markSendOk: assign(({ context }) => ({
      ...context,
      sentChunks: context.totalChunks,
      retryAfterMs: null,
    })),
    markEditInPlaceChrome: assign(({ context }) => ({
      ...context,
      chromeFinalizedMode: "editInPlaceStripButtons" as const,
    })),
    markDeleteNoticeChrome: assign(({ context }) => ({
      ...context,
      chromeFinalizedMode: "deleteWorkingNotice" as const,
    })),
    markTempCleaned: assign(({ context }) => ({
      ...context,
      tempFilesCleaned: true,
    })),
    recordError: assign(({ context, event }) => ({
      ...context,
      error:
        event.type === "DELIVERY_ERROR" || event.type === "RATE_LIMIT_EXHAUSTED"
          ? (event.error ?? event.type.toLowerCase())
          : "delivery failed",
    })),
  },
}).createMachine({
  id: "outboundDelivery",
  context: ({ input }) => createInitialOutboundDeliveryContext(input),
  initial: "idle",
  meta: {
    description:
      "Outbound Discord delivery pipeline: secret redaction, chart/table media rendering, chunk splitting, rate-limit backoff, FIRSTMATE chrome policy, and guaranteed temp-file cleanup.",
  },
  states: {
    idle: {
      tags: ["initial"],
      meta: {
        description: "Waiting for an outbound Discord payload to begin delivery.",
      },
      on: {
        BEGIN_DELIVERY: {
          target: "redacting",
          actions: "recordBegin",
          description: "Start outbound delivery pipeline with mandatory secret redaction.",
        },
      },
    },
    redacting: {
      tags: ["security"],
      meta: {
        description: "Scrubbing tokens, secrets, and private paths before any media rendering or egress.",
      },
      on: {
        REDACTED: {
          target: "renderingMedia",
          actions: "markRedacted",
          description: "Content redacted; render charts or tables if present.",
        },
        DELIVERY_ERROR: {
          target: "cleaningUpTemp",
          actions: "recordError",
          description: "Redaction failed; clean up temp artifacts before failing.",
        },
      },
    },
    renderingMedia: {
      tags: ["media"],
      meta: {
        description: "Rendering charts and tables into PNG attachments when present.",
      },
      on: {
        MEDIA_READY: {
          target: "splitting",
          actions: "recordMedia",
          description: "Rendered media attachments ready; split text into Discord chunks.",
        },
        SKIP_MEDIA: {
          target: "splitting",
          actions: "recordMedia",
          description: "No charts/tables to render; proceed directly to splitting.",
        },
        DELIVERY_ERROR: {
          target: "cleaningUpTemp",
          actions: "recordError",
          description: "Media rendering failed; clean up temporary files.",
        },
      },
    },
    splitting: {
      tags: ["formatting"],
      meta: {
        description: "Splitting redacted markdown into Discord-safe message chunks without breaking links or code fences.",
      },
      on: {
        CHUNKS_READY: {
          target: "sending",
          actions: "recordChunks",
          description: "Chunks prepared; begin sending to Discord API.",
        },
        DELIVERY_ERROR: {
          target: "cleaningUpTemp",
          actions: "recordError",
          description: "Splitting failed; clean up temp files.",
        },
      },
    },
    sending: {
      tags: ["egress"],
      meta: {
        description: "Sending message chunks and attachments to Discord with rate-limit awareness.",
      },
      on: {
        CHUNK_SENT: {
          guard: "hasMoreChunks",
          actions: "advanceChunk",
          description: "One chunk sent; continue sending remaining chunks.",
        },
        RATE_LIMITED: {
          target: "backoffWait",
          actions: "recordRateLimit",
          description: "Discord 429 rate limit hit; wait for Retry-After backoff.",
        },
        SEND_OK: {
          target: "finalizingWorkingChrome",
          actions: "markSendOk",
          description: "All chunks delivered; finalize working-notice message chrome.",
        },
        DELIVERY_ERROR: {
          target: "cleaningUpTemp",
          actions: "recordError",
          description: "Discord send failed; run temp-file cleanup before failing.",
        },
      },
    },
    backoffWait: {
      tags: ["rate-limit", "retry"],
      meta: {
        description: "Waiting for Discord rate-limit Retry-After delay before retrying send.",
      },
      on: {
        BACKOFF_ELAPSED: {
          target: "sending",
          guard: "canRetryRateLimit",
          actions: "clearRetryAfter",
          description: "Rate-limit backoff elapsed; retry sending chunk.",
        },
        RATE_LIMIT_EXHAUSTED: {
          target: "cleaningUpTemp",
          actions: "recordError",
          description: "Exceeded max rate-limit retries; clean up temp files and fail.",
        },
        DELIVERY_ERROR: {
          target: "cleaningUpTemp",
          actions: "recordError",
          description: "Unrecoverable error during backoff; clean up temp files.",
        },
      },
    },
    finalizingWorkingChrome: {
      initial: "checkingPolicy",
      tags: ["chrome"],
      meta: {
        description:
          "Finalizes the temporary working notice: in FIRSTMATE edits in place to strip buttons, elsewhere deletes the working notice.",
      },
      states: {
        checkingPolicy: {
          tags: ["initial", "chrome"],
          meta: {
            description: "Selects FIRSTMATE edit-in-place policy vs standard deleteWorkingNotice policy.",
          },
          on: {
            APPLY_FIRSTMATE_CHROME: {
              target: "editInPlaceStripButtons",
              guard: "isInFirstmate",
              actions: "markEditInPlaceChrome",
              description: "Channel is FIRSTMATE-protected; edit working notice in place to strip buttons.",
            },
            APPLY_EDIT_IN_PLACE: {
              target: "editingInPlace",
              actions: "markEditInPlaceChrome",
              description: "Edit working notice in place to strip buttons (allowed for both FIRSTMATE and non-FIRSTMATE channels).",
            },
            APPLY_STANDARD_CHROME: {
              target: "deleteWorkingNotice",
              guard: "isNotInFirstmate",
              actions: "markDeleteNoticeChrome",
              description: "Non-FIRSTMATE channel; delete temporary working notice.",
            },
            DELIVERY_ERROR: {
              target: "#outboundDelivery.cleaningUpTemp",
              actions: "recordError",
              description: "Chrome policy check or finalization errored; proceed to temp cleanup.",
            },
          },
        },
        editInPlaceStripButtons: {
          tags: ["chrome", "firstmate-guard"],
          meta: {
            description: "Editing FIRSTMATE working notice in place to strip Stop/Cancel buttons without deleting history.",
          },
          on: {
            CHROME_DONE: {
              target: "#outboundDelivery.cleaningUpTemp",
              description: "FIRSTMATE chrome updated in place; clean up temp files.",
            },
            DELIVERY_ERROR: {
              target: "#outboundDelivery.cleaningUpTemp",
              actions: "recordError",
              description: "Failed to edit FIRSTMATE chrome; proceed to temp cleanup.",
            },
          },
        },
        editingInPlace: {
          tags: ["chrome"],
          meta: {
            description: "Editing working notice in place (FIRSTMATE or non-FIRSTMATE keepContent/finalText) to strip buttons.",
          },
          on: {
            CHROME_DONE: {
              target: "#outboundDelivery.cleaningUpTemp",
              description: "Edit-in-place chrome updated; clean up temp files.",
            },
            DELIVERY_ERROR: {
              target: "#outboundDelivery.cleaningUpTemp",
              actions: "recordError",
              description: "Failed to edit chrome in place; proceed to temp cleanup.",
            },
          },
        },
        deleteWorkingNotice: {
          tags: ["chrome"],
          meta: {
            description: "Deleting temporary working notice in non-FIRSTMATE channel.",
          },
          on: {
            CHROME_DONE: {
              target: "#outboundDelivery.cleaningUpTemp",
              description: "Working notice deleted; clean up temp files.",
            },
            DELIVERY_ERROR: {
              target: "#outboundDelivery.cleaningUpTemp",
              actions: "recordError",
              description: "Failed to delete working notice; proceed to temp cleanup.",
            },
          },
        },
      },
    },
    cleaningUpTemp: {
      tags: ["cleanup"],
      meta: {
        description: "Always runs before terminal exit to remove rendered PNGs and temporary files.",
      },
      on: {
        CLEANUP_DONE: [
          {
            target: "delivered",
            guard: "hasNoError",
            actions: "markTempCleaned",
            description: "Temp files cleaned and no error recorded; delivery succeeded.",
          },
          {
            target: "failed",
            guard: "hasError",
            actions: "markTempCleaned",
            description: "Temp files cleaned after error; delivery failed.",
          },
        ],
      },
    },
    delivered: {
      type: "final",
      tags: ["terminal", "success"],
      meta: {
        description: "Outbound message, attachments, chrome finalization, and temp cleanup all completed.",
      },
    },
    failed: {
      type: "final",
      tags: ["terminal", "error"],
      meta: {
        description: "Outbound delivery failed after guaranteed temp cleanup.",
      },
    },
  },
});
