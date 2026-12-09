/**
 * FIRSTMATE router XState v5 exports and documentation harness (card fm-router).
 *
 * Canonical live statecharts live in `src/machines/router.machine.ts` and
 * `src/machines/queue-orchestrator.machine.ts` (registered in `src/machines/registry.ts`
 * and visualized live via `GET /statecharts`). This module re-exports the live
 * canonical `routerMachine` (rendered to `docs/router/router-chart.svg` by
 * `scripts/render-router-chart.ts`) and provides the rule-driven `messageMachine`
 * and `stackMachine` harnesses exercised by `test/router-machine.test.ts`.
 */
import { assign, createActor, fromPromise, setup } from "xstate";
import {
  DEFAULT_ROUTER,
  GENERAL,
  ruleRoute,
  type RouteDecision,
  type RouterConfig,
} from "../../src/router/router.ts";
import {
  createInitialRouterContext,
  routerMachine,
  type RouterDispatchTarget,
  type RouterMachineContext,
  type RouterMachineEvent,
  type RouterMachineInput,
} from "../../src/machines/router.machine.ts";
import { queueOrchestratorMachine } from "../../src/machines/queue-orchestrator.machine.ts";

export {
  createInitialRouterContext,
  queueOrchestratorMachine,
  routerMachine,
  type RouterDispatchTarget,
  type RouterMachineContext,
  type RouterMachineEvent,
  type RouterMachineInput,
};

export interface LiveRouterDriveInput {
  text: string;
  cfg?: RouterConfig;
  answering?: boolean;
  inherited?: string;
  isFinancial?: boolean;
  judge?: (text: string) => Promise<{ stack: string; confidence: number } | null>;
}

export interface LiveRouterDriveResult {
  finalState: string;
  dispatchTarget: RouterDispatchTarget;
  targetStack: string | null;
  by: RouteDecision["by"];
  context: RouterMachineContext;
}

/**
 * Drives the live canonical `routerMachine` with real deterministic `ruleRoute` rules
 * and an optional judge callback, returning the final routed state and dispatch target.
 */
export async function driveLiveRouter(input: LiveRouterDriveInput): Promise<LiveRouterDriveResult> {
  const cfg = input.cfg ?? DEFAULT_ROUTER;
  const actor = createActor(routerMachine, {
    input: {
      messageId: "doc-msg",
      channelId: "firstmate",
      text: input.text,
      isOwner: true,
      isBot: false,
      answeringFirstmate: Boolean(input.answering),
      hasInheritedStack: Boolean(input.inherited),
      isFinancial: Boolean(input.isFinancial),
    },
  }).start();

  actor.send({
    type: "MESSAGE_RECEIVED",
    text: input.text,
    isOwner: true,
    isBot: false,
    answeringFirstmate: Boolean(input.answering),
    hasInheritedStack: Boolean(input.inherited),
    isFinancial: Boolean(input.isFinancial),
  });
  actor.send({ type: "PROCEED_TO_OPEN_ANSWER" });

  let by: RouteDecision["by"] = "fallback";

  if (input.answering && !input.inherited) {
    by = "inherit";
    actor.send({ type: "ANSWER_FIRSTMATE" });
    actor.send({ type: "DISPATCH_OK" });
  } else {
    actor.send({ type: "CONTINUE_FAST_CHECK" });
    actor.send({ type: "FAST_SKIPPED", reason: "rule_and_judge_flow" });

    const ruleRes = ruleRoute(input.text, { inherited: input.inherited }, cfg);
    if (ruleRes.decision) {
      by = ruleRes.decision.by;
      actor.send({
        type: "RULE_MATCHED",
        stack: ruleRes.decision.stack,
        isFinancial: Boolean(input.isFinancial),
      });
      if (input.isFinancial) {
        actor.send({ type: "FINANCIAL_BLOCKED_TO_STACK", stack: ruleRes.decision.stack });
      }
      actor.send({ type: "DISPATCH_OK" });
    } else {
      actor.send({ type: "RULE_NO_MATCH", isFinancial: Boolean(input.isFinancial) });
      if (input.isFinancial) {
        by = "fallback";
        actor.send({
          type: "FINANCIAL_BLOCKED_TO_STACK",
          stack: cfg.fallback || "trading",
        });
        actor.send({ type: "DISPATCH_OK" });
      } else {
        actor.send({ type: "FINANCIAL_PASS" });
        actor.send({ type: "OPEN_JOB_NO_MATCH" });

        const judged = input.judge ? await input.judge(input.text) : null;
        const confident =
          judged !== null &&
          judged.confidence >= cfg.judgeMinConfidence &&
          cfg.stacks.some((s) => s.name === judged.stack);

        if (confident && judged) {
          by = "judge";
          actor.send({
            type: "CLAUDE_JUDGE_CONFIDENT",
            stack: judged.stack,
            confidence: judged.confidence,
          });
          actor.send({ type: "DISPATCH_OK" });
        } else {
          actor.send({ type: "CLAUDE_JUDGE_UNCERTAIN", confidence: judged?.confidence ?? 0 });
          actor.send({ type: "JEV_JUDGE_UNCERTAIN", confidence: judged?.confidence ?? 0 });
          by = "fallback";
          actor.send({ type: "FALLBACK_TO_FIRSTMATE" });
          actor.send({ type: "DISPATCH_OK" });
        }
      }
    }
  }

  const snap = actor.getSnapshot();
  actor.stop();
  return {
    finalState: typeof snap.value === "string" ? snap.value : JSON.stringify(snap.value),
    dispatchTarget: snap.context.dispatchTarget,
    targetStack: snap.context.targetStack,
    by,
    context: snap.context,
  };
}

export type MessageContext = {
  text: string;
  cfg: RouterConfig;
  decision: RouteDecision | null;
  candidates: string[];
  outcome?: "done" | "failed";
};

export type MessageEvent =
  | { type: "OWNER_MESSAGE"; text: string; answering?: boolean; inherited?: string }
  | { type: "START" }
  | { type: "DONE" }
  | { type: "FAIL" }
  | { type: "CANCEL" };

export const messageMachine = setup({
  types: {
    context: {} as MessageContext,
    events: {} as MessageEvent,
    input: {} as { cfg?: RouterConfig },
  },
  actors: {
    /** The JEV judge (OpenRouter decisions API). Tests provide a stub. */
    judge: fromPromise<{ stack: string; confidence: number } | null, { text: string }>(async () => null),
  },
  guards: {
    answersFirstmate: ({ event }) =>
      event.type === "OWNER_MESSAGE" && Boolean(event.answering) && !event.inherited,
    ruleMatched: ({ context }) => context.decision !== null,
    toGeneral: ({ context }) => context.decision?.stack === GENERAL,
    confident: ({ context, event }) => {
      const rawOut = "output" in event ? event.output : undefined;
      if (!rawOut || typeof rawOut !== "object") return false;
      const stack = "stack" in rawOut && typeof rawOut.stack === "string" ? rawOut.stack : "";
      const confidence =
        "confidence" in rawOut && typeof rawOut.confidence === "number" ? rawOut.confidence : -1;
      return (
        confidence >= context.cfg.judgeMinConfidence &&
        context.cfg.stacks.some((s) => s.name === stack)
      );
    },
  },
  delays: { judgeTimeout: ({ context }) => context.cfg.judgeTimeoutMs },
}).createMachine({
  id: "fmRouterMessage",
  context: ({ input }) => ({
    text: "",
    cfg: input?.cfg ?? DEFAULT_ROUTER,
    decision: null,
    candidates: [],
  }),
  initial: "idle",
  states: {
    idle: {
      on: {
        OWNER_MESSAGE: [
          // A reply or menu answer to FIRSTMATE's own message stays with FIRSTMATE.
          {
            guard: "answersFirstmate",
            target: "general",
            actions: assign({
              text: ({ event }) => event.text,
              decision: {
                stack: GENERAL,
                by: "inherit",
                confidence: 1,
                detail: "answers FIRSTMATE",
              },
            }),
          },
          {
            target: "routing",
            actions: assign(({ event, context }) => {
              const r = ruleRoute(event.text, { inherited: event.inherited }, context.cfg);
              return { text: event.text, decision: r.decision, candidates: r.candidates };
            }),
          },
        ],
      },
    },
    routing: {
      initial: "rules",
      states: {
        /** forced prefix -> inherited -> channel -> card area -> keywords */
        rules: {
          always: [{ guard: "ruleMatched", target: "#fmRouterMessage.decided" }, { target: "judge" }],
        },
        judge: {
          invoke: {
            src: "judge",
            input: ({ context }) => ({ text: context.text }),
            onDone: [
              {
                guard: "confident",
                target: "#fmRouterMessage.decided",
                actions: assign({
                  decision: ({ event }) => ({
                    stack: event.output!.stack,
                    by: "judge" as const,
                    confidence: event.output!.confidence,
                    detail: "judge",
                  }),
                }),
              },
              { target: "fallback" },
            ],
            onError: { target: "fallback" },
          },
          after: { judgeTimeout: { target: "fallback" } },
        },
        fallback: {
          entry: assign({
            decision: ({ context }) => ({
              stack: context.cfg.fallback,
              by: "fallback" as const,
              confidence: 0,
              detail: "no confident route",
            }),
          }),
          always: { target: "#fmRouterMessage.decided" },
        },
      },
    },
    decided: { always: [{ guard: "toGeneral", target: "general" }, { target: "dispatch" }] },
    /** Router note under the owner's message, copy into the stack's thread. */
    dispatch: { always: { target: "queued" } },
    /** FIRSTMATE's own session (the mirrored pane's side session). */
    general: { always: { target: "queued" } },
    /** Waits for its stack (serial) and a free parallel slot. */
    queued: { on: { START: "running", CANCEL: "stopped" } },
    running: {
      on: {
        DONE: { target: "reported", actions: assign({ outcome: "done" }) },
        FAIL: { target: "reported", actions: assign({ outcome: "failed" }) },
        CANCEL: "stopped",
      },
    },
    /** Report up: router note ✅/❌, FIRSTMATE board, stacks.json, /health. */
    reported: { type: "final" },
    stopped: { type: "final" },
  },
});

/** One stack: a serial queue. `busy` holds one job; more jobs wait in `waiting`. */
export const stackMachine = setup({
  types: {
    context: {} as { waiting: number; done: number; failed: number },
    events: {} as { type: "ENQUEUE" } | { type: "SLOT" } | { type: "JOB_DONE" } | { type: "JOB_FAILED" },
  },
  guards: { hasWaiting: ({ context }) => context.waiting > 0 },
}).createMachine({
  id: "stack",
  context: { waiting: 0, done: 0, failed: 0 },
  initial: "idle",
  states: {
    idle: {
      on: {
        ENQUEUE: {
          target: "ready",
          actions: assign({ waiting: ({ context }) => context.waiting + 1 }),
        },
      },
    },
    /** Has work; waits for a free parallel slot (maxParallelStacks). */
    ready: {
      on: {
        ENQUEUE: { actions: assign({ waiting: ({ context }) => context.waiting + 1 }) },
        SLOT: {
          target: "busy",
          actions: assign({ waiting: ({ context }) => context.waiting - 1 }),
        },
      },
    },
    busy: {
      on: {
        ENQUEUE: { actions: assign({ waiting: ({ context }) => context.waiting + 1 }) },
        JOB_DONE: [
          {
            guard: "hasWaiting",
            target: "ready",
            actions: assign({ done: ({ context }) => context.done + 1 }),
          },
          { target: "idle", actions: assign({ done: ({ context }) => context.done + 1 }) },
        ],
        // Failure isolation: a failed job ends; the next job of this stack still runs.
        JOB_FAILED: [
          {
            guard: "hasWaiting",
            target: "ready",
            actions: assign({ failed: ({ context }) => context.failed + 1 }),
          },
          { target: "idle", actions: assign({ failed: ({ context }) => context.failed + 1 }) },
        ],
      },
    },
  },
});
