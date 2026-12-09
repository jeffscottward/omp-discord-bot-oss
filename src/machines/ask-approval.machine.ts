/**
 * Live XState v5 statechart for unified Ask / Approval / Secret-Drop lifecycles.
 * - Eliminates open/closed `markAnswered` split-brain by atomically closing inside state transitions.
 * - Eliminates the 24-hour auto-decide repeat loop:
 *     autoRepeatCount === 0 -> autoAnswered (via finalizingChrome)
 *     autoRepeatCount === 1 -> repeatWarned
 *     autoRepeatCount >= 2  -> escalates directly to awaitingOwner
 * - Enforces FIRSTMATE guard: in fmGuardProtected channels, finalizingChrome edits in place
 *   to strip buttons instead of forbidden message deletion.
 */
import { assign, setup } from "xstate";

export type AskApprovalKind = "ask" | "approval" | "secret";
export type AskFinalOutcome = "answered" | "autoAnswered" | "cancelled" | "superseded" | "expired" | null;
export type ChromeFinalizationMode = "none" | "editInPlaceStripButtons" | "deleteMessage";

export interface AskApprovalContext {
  setId: string;
  channelId: string;
  cardId: string | null;
  kind: AskApprovalKind;
  isHardGate: boolean;
  autoRepeatCount: number;
  answeredVia: string | null;
  selectedChoice: string | null;
  escalatedToOwner: boolean;
  fmGuardProtected: boolean;
  closed: boolean;
  pendingOutcome: AskFinalOutcome;
  chromeMode: ChromeFinalizationMode;
}

export interface AskApprovalInput {
  setId?: string;
  channelId?: string;
  cardId?: string | null;
  kind?: AskApprovalKind;
  isHardGate?: boolean;
  autoRepeatCount?: number;
  fmGuardProtected?: boolean;
}

export type AskApprovalEvent =
  | {
      type: "OPEN";
      setId?: string;
      channelId?: string;
      cardId?: string | null;
      kind?: AskApprovalKind;
      isHardGate?: boolean;
      autoRepeatCount?: number;
      fmGuardProtected?: boolean;
    }
  | { type: "ROUTE_AUTO_DECIDE" }
  | { type: "ROUTE_AWAITING_OWNER" }
  | { type: "AUTO_DECIDE_COMPLETE"; choice?: string }
  | { type: "AUTO_DECIDE_ESCALATE" }
  | { type: "WARNED_ACCEPT_AUTO"; choice?: string }
  | { type: "WARNED_ESCALATE_OWNER" }
  | { type: "OWNER_ANSWER"; choice?: string; answeredVia?: string }
  | { type: "CANCEL" }
  | { type: "SUPERSEDE" }
  | { type: "EXPIRE" }
  | { type: "CHROME_FINALIZED" };

export function createInitialAskApprovalContext(input?: AskApprovalInput): AskApprovalContext {
  return {
    setId: input?.setId ?? "",
    channelId: input?.channelId ?? "",
    cardId: input?.cardId ?? null,
    kind: input?.kind ?? "ask",
    isHardGate: input?.isHardGate ?? false,
    autoRepeatCount: input?.autoRepeatCount ?? 0,
    answeredVia: null,
    selectedChoice: null,
    escalatedToOwner: false,
    fmGuardProtected: input?.fmGuardProtected ?? true,
    closed: false,
    pendingOutcome: null,
    chromeMode: "none",
  };
}

export const askApprovalMachine = setup({
  types: {
    context: {} as AskApprovalContext,
    events: {} as AskApprovalEvent,
    input: {} as AskApprovalInput | undefined,
  },
  guards: {
    canAutoDecide: ({ context }) =>
      !context.isHardGate && context.kind !== "secret" && context.autoRepeatCount < 2,
    mustEscalateImmediately: ({ context }) =>
      context.isHardGate || context.kind === "secret" || context.autoRepeatCount >= 2,
    isFirstAutoAttempt: ({ context }) => context.autoRepeatCount === 0,
    isSecondAutoAttempt: ({ context }) => context.autoRepeatCount === 1,
    outcomeIsAnswered: ({ context }) => context.pendingOutcome === "answered",
    outcomeIsAutoAnswered: ({ context }) => context.pendingOutcome === "autoAnswered",
    outcomeIsCancelled: ({ context }) => context.pendingOutcome === "cancelled",
    outcomeIsSuperseded: ({ context }) => context.pendingOutcome === "superseded",
    outcomeIsExpired: ({ context }) => context.pendingOutcome === "expired",
  },
  actions: {
    captureOpen: assign(({ context, event }) => {
      if (event.type !== "OPEN") return context;
      return {
        ...context,
        setId: event.setId ?? context.setId,
        channelId: event.channelId ?? context.channelId,
        cardId: event.cardId !== undefined ? event.cardId : context.cardId,
        kind: event.kind ?? context.kind,
        isHardGate: event.isHardGate ?? context.isHardGate,
        autoRepeatCount: event.autoRepeatCount ?? context.autoRepeatCount,
        fmGuardProtected: event.fmGuardProtected ?? context.fmGuardProtected,
        closed: false,
        pendingOutcome: null,
      };
    }),
    markAutoAnswered: assign(({ context, event }) => ({
      ...context,
      autoRepeatCount:
        event.type === "WARNED_ACCEPT_AUTO"
          ? context.autoRepeatCount
          : context.autoRepeatCount + 1,
      answeredVia: event.type === "WARNED_ACCEPT_AUTO" ? "auto-warned" : "auto",
      selectedChoice:
        event.type === "AUTO_DECIDE_COMPLETE" || event.type === "WARNED_ACCEPT_AUTO"
          ? (event.choice ?? context.selectedChoice ?? "default")
          : context.selectedChoice,
      closed: true,
      pendingOutcome: "autoAnswered" as const,
    })),
    markRepeatWarned: assign(({ context, event }) => ({
      ...context,
      autoRepeatCount: context.autoRepeatCount + 1,
      selectedChoice:
        event.type === "AUTO_DECIDE_COMPLETE"
          ? (event.choice ?? context.selectedChoice)
          : context.selectedChoice,
    })),
    markEscalatedToOwner: assign(({ context }) => ({
      ...context,
      escalatedToOwner: true,
    })),
    markOwnerAnswered: assign(({ context, event }) => ({
      ...context,
      answeredVia: event.type === "OWNER_ANSWER" ? (event.answeredVia ?? "button") : "button",
      selectedChoice: event.type === "OWNER_ANSWER" ? (event.choice ?? "approved") : "approved",
      closed: true,
      pendingOutcome: "answered" as const,
    })),
    markCancelled: assign(({ context }) => ({
      ...context,
      closed: true,
      pendingOutcome: "cancelled" as const,
    })),
    markSuperseded: assign(({ context }) => ({
      ...context,
      closed: true,
      pendingOutcome: "superseded" as const,
    })),
    markExpired: assign(({ context }) => ({
      ...context,
      closed: true,
      pendingOutcome: "expired" as const,
    })),
    applyChromePolicy: assign(({ context }) => ({
      ...context,
      chromeMode: context.fmGuardProtected
        ? ("editInPlaceStripButtons" as const)
        : ("deleteMessage" as const),
    })),
  },
}).createMachine({
  id: "askApproval",
  context: ({ input }) => createInitialAskApprovalContext(input),
  initial: "idle",
  meta: {
    description:
      "Unified lifecycle for ask menus, approval gates, and secret drops with repeat-loop prevention and FIRSTMATE chrome guard.",
  },
  states: {
    idle: {
      tags: ["initial"],
      meta: {
        description: "Waiting for an ask menu, approval request, or secret drop to open.",
      },
      on: {
        OPEN: {
          target: "classifying",
          actions: "captureOpen",
          description: "Open ask/approval lifecycle and classify auto-decide eligibility.",
        },
      },
    },
    classifying: {
      tags: ["classifying"],
      meta: {
        description:
          "Determines whether the prompt is eligible for auto-decide or must wait directly on the owner (hard gate, secret, or >=2 auto repeats).",
      },
      on: {
        ROUTE_AUTO_DECIDE: {
          target: "autoDeciding",
          guard: "canAutoDecide",
          description: "Eligible non-hard-gate prompt below auto-repeat cap; run auto-decider.",
        },
        ROUTE_AWAITING_OWNER: [
          {
            target: "awaitingOwner",
            guard: "mustEscalateImmediately",
            actions: "markEscalatedToOwner",
            description: "Hard gate, secret, or repeated prompt (>=2); escalate directly to owner.",
          },
          {
            target: "awaitingOwner",
            description: "Route directly to owner without auto-deciding.",
          },
        ],
        CANCEL: {
          target: "finalizingChrome",
          actions: "markCancelled",
          description: "Cancelled before posting or auto-deciding.",
        },
        SUPERSEDE: {
          target: "finalizingChrome",
          actions: "markSuperseded",
          description: "Superseded by a newer ask set.",
        },
      },
    },
    autoDeciding: {
      tags: ["auto"],
      meta: {
        description:
          "Evaluates automated decision: count 0 -> autoAnswered, count 1 -> repeatWarned, count >=2 -> escalates directly to awaitingOwner.",
      },
      on: {
        AUTO_DECIDE_COMPLETE: [
          {
            target: "finalizingChrome",
            guard: "isFirstAutoAttempt",
            actions: "markAutoAnswered",
            description: "First auto-decide resolution; close atomically and finalize chrome.",
          },
          {
            target: "repeatWarned",
            guard: "isSecondAutoAttempt",
            actions: "markRepeatWarned",
            description: "Second repeat auto-decide; pause in repeatWarned before looping.",
          },
        ],
        AUTO_DECIDE_ESCALATE: {
          target: "awaitingOwner",
          actions: "markEscalatedToOwner",
          description: "Auto-decider declined or lacked confidence; escalate to owner.",
        },
        CANCEL: {
          target: "finalizingChrome",
          actions: "markCancelled",
          description: "Ask cancelled during auto-decide.",
        },
        SUPERSEDE: {
          target: "finalizingChrome",
          actions: "markSuperseded",
          description: "Superseded by a newer ask set during auto-decide.",
        },
        EXPIRE: {
          target: "finalizingChrome",
          actions: "markExpired",
          description: "Expired past TTL during auto-decide.",
        },
      },
    },
    repeatWarned: {
      tags: ["warning", "auto"],
      meta: {
        description:
          "Second auto-decide attempt detected; warns on repeat pattern and requires either bounded acceptance or owner escalation.",
      },
      on: {
        WARNED_ACCEPT_AUTO: {
          target: "finalizingChrome",
          actions: "markAutoAnswered",
          description: "Accept warned auto decision once and close atomically without double-incrementing repeat count.",
        },
        WARNED_ESCALATE_OWNER: {
          target: "awaitingOwner",
          actions: "markEscalatedToOwner",
          description: "Escalate repeated question to the owner.",
        },
        CANCEL: {
          target: "finalizingChrome",
          actions: "markCancelled",
          description: "Cancel warned ask.",
        },
        SUPERSEDE: {
          target: "finalizingChrome",
          actions: "markSuperseded",
          description: "Superseded by a newer ask set while repeat-warned.",
        },
        EXPIRE: {
          target: "finalizingChrome",
          actions: "markExpired",
          description: "Expired past TTL while repeat-warned.",
        },
      },
    },
    awaitingOwner: {
      tags: ["waiting-owner"],
      meta: {
        description: "Prompt is open with interactive buttons/reply awaiting explicit owner input.",
      },
      on: {
        OWNER_ANSWER: {
          target: "finalizingChrome",
          actions: "markOwnerAnswered",
          description: "Owner answered via button or reply; atomically mark closed and finalize chrome.",
        },
        CANCEL: {
          target: "finalizingChrome",
          actions: "markCancelled",
          description: "Owner or system cancelled the open prompt.",
        },
        SUPERSEDE: {
          target: "finalizingChrome",
          actions: "markSuperseded",
          description: "Newer prompt superseded this open menu.",
        },
        EXPIRE: {
          target: "finalizingChrome",
          actions: "markExpired",
          description: "Open prompt expired past TTL.",
        },
      },
    },
    finalizingChrome: {
      tags: ["finalizing", "chrome"],
      entry: "applyChromePolicy",
      meta: {
        description:
          "Finalizes Discord message chrome: in FIRSTMATE-protected channels edits in place to strip buttons instead of deleting.",
      },
      on: {
        CHROME_FINALIZED: [
          {
            target: "answered",
            guard: "outcomeIsAnswered",
            description: "Chrome updated; transition to answered.",
          },
          {
            target: "autoAnswered",
            guard: "outcomeIsAutoAnswered",
            description: "Chrome updated; transition to autoAnswered.",
          },
          {
            target: "cancelled",
            guard: "outcomeIsCancelled",
            description: "Chrome updated; transition to cancelled.",
          },
          {
            target: "superseded",
            guard: "outcomeIsSuperseded",
            description: "Chrome updated; transition to superseded.",
          },
          {
            target: "expired",
            guard: "outcomeIsExpired",
            description: "Chrome updated; transition to expired.",
          },
        ],
      },
    },
    answered: {
      type: "final",
      tags: ["terminal", "answered"],
      meta: {
        description: "Prompt was answered by the owner and closed atomically.",
      },
    },
    autoAnswered: {
      type: "final",
      tags: ["terminal", "auto-answered"],
      meta: {
        description: "Prompt was resolved by the auto-decider within repeat bounds and closed atomically.",
      },
    },
    cancelled: {
      type: "final",
      tags: ["terminal", "cancelled"],
      meta: {
        description: "Prompt was cancelled and buttons/chrome were finalized.",
      },
    },
    superseded: {
      type: "final",
      tags: ["terminal", "superseded"],
      meta: {
        description: "Prompt was superseded by a newer ask set.",
      },
    },
    expired: {
      type: "final",
      tags: ["terminal", "expired"],
      meta: {
        description: "Prompt expired without an answer.",
      },
    },
  },
});
