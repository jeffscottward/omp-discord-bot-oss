/**
 * Live XState v5 statechart for FIRSTMATE tracker card lifecycles.
 * Models ALL 8 tracker card states (backlog, planned, running, waiting, open, blocked, partial, done)
 * with monotonic CAS `rev`, canonical `computeNeedsYouGroup(ctx)` predicate, and atomic
 * `ANSWER_MENU` / `CANCEL_MENU` transitions that eliminate ghost Needs-You rows.
 */
import { and, assign, setup } from "xstate";

export type CardStatus =
  | "backlog"
  | "planned"
  | "running"
  | "waiting"
  | "open"
  | "blocked"
  | "partial"
  | "done";

export type NeedsYouGroup = "waiting" | "open" | "blocked" | null;

export interface CardLifecycleContext {
  cardId: string;
  status: CardStatus;
  rev: number;
  hasOpenMenu: boolean;
  hasAction: boolean;
  queuedBadge: boolean;
  jobPaneLive: boolean;
  blockedByCount: number;
  needsYouGroup: NeedsYouGroup;
}

export interface CardLifecycleInput {
  cardId?: string;
  rev?: number;
  hasOpenMenu?: boolean;
  hasAction?: boolean;
  queuedBadge?: boolean;
  jobPaneLive?: boolean;
  blockedByCount?: number;
}

export type CardLifecycleEvent =
  | { type: "PLAN"; expectedRev?: number }
  | { type: "START_WORK"; expectedRev?: number; jobPaneLive?: boolean }
  | { type: "WAIT_ON_OWNER"; expectedRev?: number; hasOpenMenu?: boolean; hasAction?: boolean }
  | { type: "OPEN_QUESTION"; expectedRev?: number; hasOpenMenu?: boolean; hasAction?: boolean }
  | {
      type: "BLOCK";
      expectedRev?: number;
      blockedByCount?: number;
      hasOpenMenu?: boolean;
      hasAction?: boolean;
    }
  | { type: "MARK_PARTIAL"; expectedRev?: number; hasAction?: boolean }
  | { type: "ANSWER_MENU"; expectedRev?: number; jobPaneLive?: boolean }
  | { type: "CANCEL_MENU"; expectedRev?: number }
  | { type: "CLEAR_QUEUED_BADGE"; expectedRev?: number }
  | { type: "UPDATE_PANE_LIVENESS"; jobPaneLive?: boolean }
  | { type: "UNBLOCK"; expectedRev?: number }
  | { type: "COMPLETE"; expectedRev?: number }
  | { type: "REOPEN"; expectedRev?: number };

/**
 * Canonical pure predicate matching src/needsyou.ts semantics:
 * - Any card with queuedBadge (📨 already answered/queued) is NEVER listed.
 * - A blocked card with a live open menu (or receipt question) belongs to "blocked" even without action text.
 * - Waiting and open cards require BOTH a concrete owner action (hasAction) AND a live owner step (hasOpenMenu).
 * - backlog, planned, running, partial, and done NEVER appear in Needs You.
 */
export function computeNeedsYouGroup(
  ctx: Pick<CardLifecycleContext, "status" | "hasOpenMenu" | "hasAction" | "queuedBadge" | "blockedByCount">,
): NeedsYouGroup {
  if (ctx.queuedBadge) return null;
  if (ctx.status === "blocked") {
    return ctx.hasOpenMenu ? "blocked" : null;
  }
  if (!ctx.hasAction) return null;
  if (ctx.status === "waiting") return ctx.hasOpenMenu ? "waiting" : null;
  if (ctx.status === "open") return ctx.hasOpenMenu ? "open" : null;
  return null;
}

function withDerived(
  base: Omit<CardLifecycleContext, "needsYouGroup">,
): CardLifecycleContext {
  return {
    ...base,
    needsYouGroup: computeNeedsYouGroup(base),
  };
}

export function createInitialCardLifecycleContext(
  input?: CardLifecycleInput,
): CardLifecycleContext {
  return withDerived({
    cardId: input?.cardId ?? "",
    status: "backlog",
    rev: input?.rev ?? 0,
    hasOpenMenu: input?.hasOpenMenu ?? false,
    hasAction: input?.hasAction ?? false,
    queuedBadge: input?.queuedBadge ?? false,
    jobPaneLive: input?.jobPaneLive ?? false,
    blockedByCount: input?.blockedByCount ?? 0,
  });
}

export const cardLifecycleMachine = setup({
  types: {
    context: {} as CardLifecycleContext,
    events: {} as CardLifecycleEvent,
    input: {} as CardLifecycleInput | undefined,
  },
  guards: {
    matchesExpectedRev: ({ context, event }) => {
      if ("expectedRev" in event && event.expectedRev !== undefined) {
        return event.expectedRev === context.rev;
      }
      return true;
    },
    hasLiveJobPane: ({ context, event }) => {
      if (event.type === "ANSWER_MENU" && event.jobPaneLive !== undefined) {
        return event.jobPaneLive;
      }
      return context.jobPaneLive;
    },
  },
  actions: {
    toPlanned: assign(({ context }) =>
      withDerived({
        ...context,
        status: "planned",
        rev: context.rev + 1,
      }),
    ),
    toRunning: assign(({ context, event }) =>
      withDerived({
        ...context,
        status: "running",
        rev: context.rev + 1,
        queuedBadge: false,
        jobPaneLive:
          event.type === "START_WORK" && event.jobPaneLive !== undefined
            ? event.jobPaneLive
            : true,
      }),
    ),
    toWaiting: assign(({ context, event }) =>
      withDerived({
        ...context,
        status: "waiting",
        rev: context.rev + 1,
        hasOpenMenu:
          event.type === "WAIT_ON_OWNER" ? (event.hasOpenMenu ?? true) : true,
        hasAction:
          event.type === "WAIT_ON_OWNER" ? (event.hasAction ?? true) : true,
        queuedBadge: false,
      }),
    ),
    toOpen: assign(({ context, event }) =>
      withDerived({
        ...context,
        status: "open",
        rev: context.rev + 1,
        hasOpenMenu:
          event.type === "OPEN_QUESTION" ? (event.hasOpenMenu ?? true) : true,
        hasAction:
          event.type === "OPEN_QUESTION" ? (event.hasAction ?? true) : true,
        queuedBadge: false,
      }),
    ),
    toBlocked: assign(({ context, event }) =>
      withDerived({
        ...context,
        status: "blocked",
        rev: context.rev + 1,
        blockedByCount:
          event.type === "BLOCK"
            ? (event.blockedByCount ?? Math.max(1, context.blockedByCount))
            : context.blockedByCount,
        hasOpenMenu:
          event.type === "BLOCK"
            ? (event.hasOpenMenu ?? context.hasOpenMenu)
            : context.hasOpenMenu,
        hasAction:
          event.type === "BLOCK"
            ? (event.hasAction ?? context.hasAction)
            : context.hasAction,
        queuedBadge: false,
      }),
    ),
    toPartial: assign(({ context, event }) =>
      withDerived({
        ...context,
        status: "partial",
        rev: context.rev + 1,
        hasOpenMenu: false,
        hasAction:
          event.type === "MARK_PARTIAL"
            ? (event.hasAction ?? false)
            : false,
        queuedBadge: false,
        jobPaneLive: false,
      }),
    ),
    atomicAnswerMenuToRunning: assign(({ context, event }) =>
      withDerived({
        ...context,
        status: "running",
        rev: context.rev + 1,
        hasOpenMenu: false,
        hasAction: false,
        queuedBadge: true,
        blockedByCount: 0,
        jobPaneLive:
          event.type === "ANSWER_MENU" && event.jobPaneLive !== undefined
            ? event.jobPaneLive
            : context.jobPaneLive,
      }),
    ),
    atomicAnswerMenuToPlanned: assign(({ context }) =>
      withDerived({
        ...context,
        status: "planned",
        rev: context.rev + 1,
        hasOpenMenu: false,
        hasAction: false,
        queuedBadge: true,
        blockedByCount: 0,
      }),
    ),
    atomicCancelMenu: assign(({ context }) =>
      withDerived({
        ...context,
        status: "planned",
        rev: context.rev + 1,
        hasOpenMenu: false,
        hasAction: false,
        queuedBadge: false,
        blockedByCount: 0,
      }),
    ),
    clearQueuedBadge: assign(({ context }) =>
      withDerived({
        ...context,
        rev: context.rev + 1,
        queuedBadge: false,
      }),
    ),
    updatePaneLiveness: assign(({ context, event }) =>
      withDerived({
        ...context,
        rev: context.rev + 1,
        jobPaneLive:
          event.type === "UPDATE_PANE_LIVENESS"
            ? (event.jobPaneLive ?? context.jobPaneLive)
            : context.jobPaneLive,
      }),
    ),
    unblockToPlanned: assign(({ context }) =>
      withDerived({
        ...context,
        status: "planned",
        rev: context.rev + 1,
        blockedByCount: 0,
        hasOpenMenu: false,
        hasAction: false,
      }),
    ),
    toDone: assign(({ context }) =>
      withDerived({
        ...context,
        status: "done",
        rev: context.rev + 1,
        hasOpenMenu: false,
        hasAction: false,
        queuedBadge: false,
        jobPaneLive: false,
        blockedByCount: 0,
      }),
    ),
    reopenToBacklog: assign(({ context }) =>
      withDerived({
        ...context,
        status: "backlog",
        rev: context.rev + 1,
        hasOpenMenu: false,
        hasAction: false,
        queuedBadge: false,
      }),
    ),
  },
}).createMachine({
  id: "cardLifecycle",
  context: ({ input }) => createInitialCardLifecycleContext(input),
  initial: "backlog",
  meta: {
    description:
      "Canonical FIRSTMATE tracker card lifecycle across all 8 statuses with CAS rev and atomic Needs-You menu resolution.",
  },
  states: {
    backlog: {
      tags: ["initial", "inactive"],
      meta: {
        description: "Card captured in backlog; not yet scheduled or needing owner input.",
      },
      on: {
        PLAN: {
          target: "planned",
          guard: "matchesExpectedRev",
          actions: "toPlanned",
          description: "Schedule card into planned state.",
        },
        START_WORK: {
          target: "running",
          guard: "matchesExpectedRev",
          actions: "toRunning",
          description: "Begin executing card immediately.",
        },
        WAIT_ON_OWNER: {
          target: "waiting",
          guard: "matchesExpectedRev",
          actions: "toWaiting",
          description: "Hydrate or move backlog card directly into waiting on owner.",
        },
        OPEN_QUESTION: {
          target: "open",
          guard: "matchesExpectedRev",
          actions: "toOpen",
          description: "Hydrate or move backlog card directly into open question.",
        },
        BLOCK: {
          target: "blocked",
          guard: "matchesExpectedRev",
          actions: "toBlocked",
          description: "Mark backlog card blocked on dependency or owner question.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Close backlog card directly as done.",
        },
      },
    },
    planned: {
      tags: ["queued"],
      meta: {
        description: "Card is planned and ready for execution or queued behind an answered prompt.",
      },
      on: {
        START_WORK: {
          target: "running",
          guard: "matchesExpectedRev",
          actions: "toRunning",
          description: "Start active execution on planned card.",
        },
        WAIT_ON_OWNER: {
          target: "waiting",
          guard: "matchesExpectedRev",
          actions: "toWaiting",
          description: "Card requires an owner action/approval before work begins.",
        },
        OPEN_QUESTION: {
          target: "open",
          guard: "matchesExpectedRev",
          actions: "toOpen",
          description: "Card has an open question menu awaiting owner decision.",
        },
        BLOCK: {
          target: "blocked",
          guard: "matchesExpectedRev",
          actions: "toBlocked",
          description: "Planned card is blocked.",
        },
        CLEAR_QUEUED_BADGE: {
          guard: "matchesExpectedRev",
          actions: "clearQueuedBadge",
          description: "Clear queued badge once work picks up or resets.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Mark planned card complete.",
        },
      },
    },
    running: {
      tags: ["active"],
      meta: {
        description: "Worker or pane is actively executing this card.",
      },
      on: {
        WAIT_ON_OWNER: {
          target: "waiting",
          guard: "matchesExpectedRev",
          actions: "toWaiting",
          description: "Pause execution waiting on a concrete owner step.",
        },
        OPEN_QUESTION: {
          target: "open",
          guard: "matchesExpectedRev",
          actions: "toOpen",
          description: "Pause execution with an open question menu.",
        },
        BLOCK: {
          target: "blocked",
          guard: "matchesExpectedRev",
          actions: "toBlocked",
          description: "Card hit a blocker during execution.",
        },
        MARK_PARTIAL: {
          target: "partial",
          guard: "matchesExpectedRev",
          actions: "toPartial",
          description: "Worker paused with partial progress saved.",
        },
        CLEAR_QUEUED_BADGE: {
          guard: "matchesExpectedRev",
          actions: "clearQueuedBadge",
          description: "Clear 📨 queued badge now that live turn consumed the answer.",
        },
        UPDATE_PANE_LIVENESS: {
          actions: "updatePaneLiveness",
          description: "Sync live job pane status.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Work verified and completed.",
        },
      },
    },
    waiting: {
      tags: ["needs-you"],
      meta: {
        description: "Waiting on a concrete owner action with a live owner step.",
      },
      on: {
        ANSWER_MENU: [
          {
            target: "running",
            guard: and(["matchesExpectedRev", "hasLiveJobPane"]),
            actions: "atomicAnswerMenuToRunning",
            description: "Atomically clear menu/action, set queuedBadge, bump rev, and resume running pane.",
          },
          {
            target: "planned",
            guard: "matchesExpectedRev",
            actions: "atomicAnswerMenuToPlanned",
            description: "Atomically clear menu/action, set queuedBadge, bump rev, and queue as planned.",
          },
        ],
        CANCEL_MENU: {
          target: "planned",
          guard: "matchesExpectedRev",
          actions: "atomicCancelMenu",
          description: "Atomically clear menu/action and queuedBadge, bump rev, and exit Needs You.",
        },
        BLOCK: {
          target: "blocked",
          guard: "matchesExpectedRev",
          actions: "toBlocked",
          description: "Waiting card became blocked.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Owner completed card directly.",
        },
      },
    },
    open: {
      tags: ["needs-you"],
      meta: {
        description: "Card has an open question menu awaiting owner choice.",
      },
      on: {
        ANSWER_MENU: [
          {
            target: "running",
            guard: and(["matchesExpectedRev", "hasLiveJobPane"]),
            actions: "atomicAnswerMenuToRunning",
            description: "Atomically clear open question menu/action, set queuedBadge, bump rev, and resume running.",
          },
          {
            target: "planned",
            guard: "matchesExpectedRev",
            actions: "atomicAnswerMenuToPlanned",
            description: "Atomically clear open question menu/action, set queuedBadge, bump rev, and queue.",
          },
        ],
        CANCEL_MENU: {
          target: "planned",
          guard: "matchesExpectedRev",
          actions: "atomicCancelMenu",
          description: "Atomically dismiss open menu, clear action/queuedBadge, and bump rev.",
        },
        BLOCK: {
          target: "blocked",
          guard: "matchesExpectedRev",
          actions: "toBlocked",
          description: "Open question escalated to blocked.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Card closed as done.",
        },
      },
    },
    blocked: {
      tags: ["blocked"],
      meta: {
        description: "Card is blocked by another card, external dependency, or owner-facing blocked receipt.",
      },
      on: {
        ANSWER_MENU: [
          {
            target: "running",
            guard: and(["matchesExpectedRev", "hasLiveJobPane"]),
            actions: "atomicAnswerMenuToRunning",
            description: "Owner answered blocked question menu; atomically clear menu/action, set queuedBadge, bump rev.",
          },
          {
            target: "planned",
            guard: "matchesExpectedRev",
            actions: "atomicAnswerMenuToPlanned",
            description: "Owner answered blocked question menu; atomically clear menu/action, set queuedBadge, bump rev.",
          },
        ],
        CANCEL_MENU: {
          target: "planned",
          guard: "matchesExpectedRev",
          actions: "atomicCancelMenu",
          description: "Atomically clear blocked menu/action and bump rev.",
        },
        UNBLOCK: {
          target: "planned",
          guard: "matchesExpectedRev",
          actions: "unblockToPlanned",
          description: "All blockers resolved; move back to planned.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Blocked card superseded or completed.",
        },
      },
    },
    partial: {
      tags: ["paused"],
      meta: {
        description: "Partial work completed and checkpointed; ready to resume or re-plan.",
      },
      on: {
        START_WORK: {
          target: "running",
          guard: "matchesExpectedRev",
          actions: "toRunning",
          description: "Resume partial card execution.",
        },
        PLAN: {
          target: "planned",
          guard: "matchesExpectedRev",
          actions: "toPlanned",
          description: "Re-queue partial card into planned.",
        },
        WAIT_ON_OWNER: {
          target: "waiting",
          guard: "matchesExpectedRev",
          actions: "toWaiting",
          description: "Partial card now waits on owner input.",
        },
        COMPLETE: {
          target: "done",
          guard: "matchesExpectedRev",
          actions: "toDone",
          description: "Mark partial card finished.",
        },
      },
    },
    done: {
      tags: ["done"],
      meta: {
        description: "Card is complete; all menus, actions, and queued badges cleared. Supports explicit REOPEN.",
      },
      on: {
        REOPEN: {
          target: "backlog",
          guard: "matchesExpectedRev",
          actions: "reopenToBacklog",
          description: "Reopen a previously completed card into backlog.",
        },
      },
    },
  },
});
