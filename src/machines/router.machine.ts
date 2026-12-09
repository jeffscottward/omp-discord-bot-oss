/**
 * Live XState v5 statechart for the FIRSTMATE message router.
 * Replaces the doc-only docs/router/router.machine.ts with an executable, inspectable,
 * MBT-verifiable state machine covering validation, fast-light path, deterministic rules,
 * financial guard, open-job matching, Claude + JEV backup judge chain, and dispatch targets.
 */
import { assign, setup } from "xstate";

export type RouterDispatchTarget =
  | "stackThread"
  | "firstmateGeneral"
  | "mirrorPane"
  | "forwardedToJob"
  | "fastLight"
  | "sandboxed"
  | null;

export interface RouterMachineContext {
  messageId: string;
  channelId: string;
  text: string;
  isOwner: boolean;
  isBot: boolean;
  isCommand: boolean;
  isSandboxedChannel: boolean;
  isMirrorChannel: boolean;
  answeringFirstmate: boolean;
  hasInheritedStack: boolean;
  isFinancial: boolean;
  fastEligible: boolean;
  fastSkipReason: string | null;
  matchedRuleStack: string | null;
  matchedJobChannelId: string | null;
  judgeConfidence: number | null;
  judgeStack: string | null;
  targetStack: string | null;
  dispatchTarget: RouterDispatchTarget;
  dropReason: string | null;
  error: string | null;
}

export interface RouterMachineInput {
  messageId?: string;
  channelId?: string;
  text?: string;
  isOwner?: boolean;
  isBot?: boolean;
  isCommand?: boolean;
  isSandboxedChannel?: boolean;
  isMirrorChannel?: boolean;
  answeringFirstmate?: boolean;
  hasInheritedStack?: boolean;
  isFinancial?: boolean;
}

export type RouterMachineEvent =
  | {
      type: "MESSAGE_RECEIVED";
      messageId?: string;
      channelId?: string;
      text?: string;
      isOwner?: boolean;
      isBot?: boolean;
      isCommand?: boolean;
      isSandboxedChannel?: boolean;
      isMirrorChannel?: boolean;
      answeringFirstmate?: boolean;
      hasInheritedStack?: boolean;
      isFinancial?: boolean;
    }
  | { type: "DROP"; reason?: string }
  | { type: "HANDLE_COMMAND" }
  | { type: "DISPATCH_SANDBOXED" }
  | { type: "ROUTE_MIRROR" }
  | { type: "PROCEED_TO_OPEN_ANSWER" }
  | { type: "ANSWER_FIRSTMATE" }
  | { type: "CONTINUE_FAST_CHECK" }
  | { type: "FAST_ELIGIBLE" }
  | { type: "FAST_SKIPPED"; reason?: string }
  | { type: "FAST_FALLBACK_TO_ROUTER"; reason?: string }
  | { type: "RULE_MATCHED"; stack?: string; isFinancial?: boolean }
  | { type: "RULE_NO_MATCH"; isFinancial?: boolean }
  | { type: "FINANCIAL_BLOCKED_TO_STACK"; stack?: string }
  | { type: "FINANCIAL_PASS" }
  | { type: "OPEN_JOB_MATCHED"; jobChannelId?: string; stack?: string }
  | { type: "OPEN_JOB_NO_MATCH" }
  | { type: "CLAUDE_JUDGE_CONFIDENT"; stack?: string; confidence?: number }
  | { type: "CLAUDE_JUDGE_UNCERTAIN"; confidence?: number; reason?: string }
  | { type: "JEV_JUDGE_CONFIDENT"; stack?: string; confidence?: number }
  | { type: "JEV_JUDGE_UNCERTAIN"; confidence?: number; reason?: string }
  | { type: "FALLBACK_TO_FIRSTMATE" }
  | { type: "DISPATCH_OK" }
  | { type: "DISPATCH_ERROR"; error?: string };

export function createInitialRouterContext(input?: RouterMachineInput): RouterMachineContext {
  return {
    messageId: input?.messageId ?? "",
    channelId: input?.channelId ?? "",
    text: input?.text ?? "",
    isOwner: input?.isOwner ?? false,
    isBot: input?.isBot ?? false,
    isCommand: input?.isCommand ?? false,
    isSandboxedChannel: input?.isSandboxedChannel ?? false,
    isMirrorChannel: input?.isMirrorChannel ?? false,
    answeringFirstmate: input?.answeringFirstmate ?? false,
    hasInheritedStack: input?.hasInheritedStack ?? false,
    isFinancial: input?.isFinancial ?? false,
    fastEligible: false,
    fastSkipReason: null,
    matchedRuleStack: null,
    matchedJobChannelId: null,
    judgeConfidence: null,
    judgeStack: null,
    targetStack: null,
    dispatchTarget: null,
    dropReason: null,
    error: null,
  };
}

export const routerMachine = setup({
  types: {
    context: {} as RouterMachineContext,
    events: {} as RouterMachineEvent,
    input: {} as RouterMachineInput | undefined,
  },
  guards: {
    shouldDrop: ({ context, event }) =>
      event.type === "DROP" && (context.isBot || !context.isOwner || Boolean(event.reason)),
    isCommandMessage: ({ context }) => !context.isBot && context.isCommand,
    isSandboxed: ({ context }) => !context.isBot && context.isSandboxedChannel,
    isMirror: ({ context }) => !context.isBot && context.isMirrorChannel,
    isAnsweringFirstmateWithoutInherited: ({ context }) => !context.hasInheritedStack,
    isFinancialRoute: ({ context, event }) =>
      (event.type === "RULE_MATCHED" && Boolean(event.isFinancial)) || context.isFinancial,
    isGeneralTarget: ({ context, event }) => {
      const stack =
        event.type === "CLAUDE_JUDGE_CONFIDENT" ||
        event.type === "JEV_JUDGE_CONFIDENT" ||
        event.type === "RULE_MATCHED" ||
        event.type === "FINANCIAL_BLOCKED_TO_STACK"
          ? event.stack ?? context.targetStack
          : context.targetStack;
      return stack === "general" || stack === "firstmate";
    },
  },
  actions: {
    captureMessage: assign(({ context, event }) => {
      if (event.type !== "MESSAGE_RECEIVED") return context;
      return {
        ...context,
        messageId: event.messageId ?? context.messageId,
        channelId: event.channelId ?? context.channelId,
        text: event.text ?? context.text,
        isOwner: event.isOwner ?? context.isOwner,
        isBot: event.isBot ?? context.isBot,
        isCommand: event.isCommand ?? context.isCommand,
        isSandboxedChannel: event.isSandboxedChannel ?? context.isSandboxedChannel,
        isMirrorChannel: event.isMirrorChannel ?? context.isMirrorChannel,
        answeringFirstmate: event.answeringFirstmate ?? context.answeringFirstmate,
        hasInheritedStack: event.hasInheritedStack ?? context.hasInheritedStack,
        isFinancial: event.isFinancial ?? context.isFinancial,
      };
    }),
    recordDrop: assign(({ context, event }) => ({
      ...context,
      dropReason: event.type === "DROP" ? (event.reason ?? "filtered") : "filtered",
      dispatchTarget: null,
    })),
    markSandboxed: assign(({ context }) => ({
      ...context,
      dispatchTarget: "sandboxed" as const,
      targetStack: "sandboxed",
    })),
    markMirror: assign(({ context }) => ({
      ...context,
      dispatchTarget: "mirrorPane" as const,
      targetStack: "mirror",
    })),
    markFirstmateAnswer: assign(({ context }) => ({
      ...context,
      answeringFirstmate: true,
      targetStack: "general",
      dispatchTarget: "firstmateGeneral" as const,
    })),
    markFastEligible: assign(({ context }) => ({
      ...context,
      fastEligible: true,
      fastSkipReason: null,
      targetStack: "fast-light",
      dispatchTarget: "fastLight" as const,
    })),
    recordFastSkipped: assign(({ context, event }) => ({
      ...context,
      fastEligible: false,
      fastSkipReason:
        event.type === "FAST_SKIPPED" || event.type === "FAST_FALLBACK_TO_ROUTER"
          ? (event.reason ?? "not-eligible")
          : "not-eligible",
      dispatchTarget: null,
    })),
    recordRuleMatch: assign(({ context, event }) => {
      if (event.type !== "RULE_MATCHED") return context;
      const stack = event.stack ?? context.matchedRuleStack ?? "infra";
      return {
        ...context,
        matchedRuleStack: stack,
        targetStack: stack,
        isFinancial: event.isFinancial ?? context.isFinancial,
      };
    }),
    recordRuleNoMatch: assign(({ context, event }) => ({
      ...context,
      matchedRuleStack: null,
      isFinancial: event.type === "RULE_NO_MATCH" ? (event.isFinancial ?? context.isFinancial) : context.isFinancial,
    })),
    recordFinancialStack: assign(({ context, event }) => {
      const stack =
        event.type === "FINANCIAL_BLOCKED_TO_STACK"
          ? (event.stack ?? context.matchedRuleStack ?? "trading")
          : (context.matchedRuleStack ?? "trading");
      return {
        ...context,
        isFinancial: true,
        targetStack: stack,
        dispatchTarget:
          stack === "general" || stack === "firstmate"
            ? ("firstmateGeneral" as const)
            : ("stackThread" as const),
      };
    }),
    recordOpenJobMatch: assign(({ context, event }) => ({
      ...context,
      matchedJobChannelId:
        event.type === "OPEN_JOB_MATCHED" ? (event.jobChannelId ?? "job-channel") : context.matchedJobChannelId,
      targetStack: event.type === "OPEN_JOB_MATCHED" ? (event.stack ?? context.targetStack) : context.targetStack,
      dispatchTarget: "forwardedToJob" as const,
    })),
    recordClaudeJudge: assign(({ context, event }) => {
      if (event.type === "CLAUDE_JUDGE_CONFIDENT") {
        const stack = event.stack ?? "infra";
        return {
          ...context,
          judgeStack: stack,
          judgeConfidence: event.confidence ?? 0.9,
          targetStack: stack,
          dispatchTarget:
            stack === "general" || stack === "firstmate"
              ? ("firstmateGeneral" as const)
              : ("stackThread" as const),
        };
      }
      if (event.type === "CLAUDE_JUDGE_UNCERTAIN") {
        return {
          ...context,
          judgeConfidence: event.confidence ?? 0.2,
        };
      }
      return context;
    }),
    recordJevJudge: assign(({ context, event }) => {
      if (event.type === "JEV_JUDGE_CONFIDENT") {
        const stack = event.stack ?? "infra";
        return {
          ...context,
          judgeStack: stack,
          judgeConfidence: event.confidence ?? 0.85,
          targetStack: stack,
          dispatchTarget:
            stack === "general" || stack === "firstmate"
              ? ("firstmateGeneral" as const)
              : ("stackThread" as const),
        };
      }
      if (event.type === "JEV_JUDGE_UNCERTAIN") {
        return {
          ...context,
          judgeConfidence: event.confidence ?? 0.1,
        };
      }
      return context;
    }),
    recordFallbackFirstmate: assign(({ context }) => ({
      ...context,
      targetStack: "general",
      dispatchTarget: "firstmateGeneral" as const,
    })),
    markStackThreadDispatch: assign(({ context }) => ({
      ...context,
      dispatchTarget: "stackThread" as const,
    })),
    markFirstmateGeneralDispatch: assign(({ context }) => ({
      ...context,
      targetStack: "general",
      dispatchTarget: "firstmateGeneral" as const,
    })),
    recordError: assign(({ context, event }) => ({
      ...context,
      error: event.type === "DISPATCH_ERROR" ? (event.error ?? "dispatch failed") : "router error",
    })),
  },
}).createMachine({
  id: "router",
  context: ({ input }) => createInitialRouterContext(input),
  initial: "idle",
  meta: {
    description: "FIRSTMATE fan-out message router lifecycle from ingress validation through dispatch.",
  },
  states: {
    idle: {
      tags: ["initial"],
      meta: {
        description: "Waiting for an inbound Discord message to enter the router pipeline.",
      },
      on: {
        MESSAGE_RECEIVED: {
          target: "validating",
          actions: "captureMessage",
          description: "Ingest message metadata and begin validation.",
        },
      },
    },
    validating: {
      tags: ["ingress"],
      meta: {
        description: "Validates sender authority, slash/prefix commands, sandboxed channels, and mirror channels.",
      },
      on: {
        DROP: {
          target: "dropped",
          guard: "shouldDrop",
          actions: "recordDrop",
          description: "Drop ignored, bot, or unauthorized messages.",
        },
        HANDLE_COMMAND: {
          target: "commandHandled",
          guard: "isCommandMessage",
          description: "Short-circuit deterministic bot command without routing.",
        },
        DISPATCH_SANDBOXED: {
          target: "sandboxedDispatch",
          guard: "isSandboxed",
          actions: "markSandboxed",
          description: "Route message inside an isolated sandboxed channel.",
        },
        ROUTE_MIRROR: {
          target: "#router.dispatching.mirrorPane",
          guard: "isMirror",
          actions: "markMirror",
          description: "Dispatch directly to a mirrored herdr pane channel.",
        },
        PROCEED_TO_OPEN_ANSWER: {
          target: "checkingOpenAnswer",
          description: "Message passed ingress checks; inspect open FIRSTMATE question state.",
        },
      },
    },
    dropped: {
      type: "final",
      tags: ["terminal", "dropped"],
      meta: {
        description: "Message was dropped during validation (bot echo, non-owner, or filtered channel).",
      },
    },
    commandHandled: {
      type: "final",
      tags: ["terminal", "command"],
      meta: {
        description: "Message was handled synchronously by a built-in command handler.",
      },
    },
    sandboxedDispatch: {
      tags: ["dispatch", "sandboxed"],
      meta: {
        description: "Dispatching message strictly within its sandboxed channel boundary.",
      },
      on: {
        DISPATCH_OK: {
          target: "dispatched",
          description: "Sandboxed dispatch completed successfully.",
        },
        DISPATCH_ERROR: {
          target: "errored",
          actions: "recordError",
          description: "Sandboxed dispatch failed.",
        },
      },
    },
    checkingOpenAnswer: {
      tags: ["routing"],
      meta: {
        description: "Checks whether the owner is answering an open FIRSTMATE question without an inherited stack.",
      },
      on: {
        ANSWER_FIRSTMATE: {
          target: "#router.dispatching.firstmateGeneral",
          guard: "isAnsweringFirstmateWithoutInherited",
          actions: "markFirstmateAnswer",
          description: "Keep reply on FIRSTMATE general stack to answer its open prompt.",
        },
        CONTINUE_FAST_CHECK: {
          target: "checkingFastPath",
          description: "Not an open FIRSTMATE answer; evaluate fast-light eligibility.",
        },
      },
    },
    checkingFastPath: {
      tags: ["fast-path"],
      meta: {
        description: "Evaluates whether message qualifies for the low-latency fast-light lane.",
      },
      on: {
        FAST_ELIGIBLE: {
          target: "dispatchingFastLight",
          actions: "markFastEligible",
          description: "Message passed fast-light safety and complexity gates.",
        },
        FAST_SKIPPED: {
          target: "routing",
          actions: "recordFastSkipped",
          description: "Fast-light skipped; enter full stack routing pipeline.",
        },
      },
    },
    dispatchingFastLight: {
      tags: ["dispatch", "fast-path"],
      meta: {
        description: "Executing or queuing turn on the fast-light lane with fallback to full router.",
      },
      on: {
        DISPATCH_OK: {
          target: "dispatched",
          description: "Fast-light dispatch succeeded.",
        },
        FAST_FALLBACK_TO_ROUTER: {
          target: "routing",
          actions: "recordFastSkipped",
          description: "Fast-light declined or failed preflight; escalate into full router.",
        },
        DISPATCH_ERROR: {
          target: "errored",
          actions: "recordError",
          description: "Fast-light dispatch errored.",
        },
      },
    },
    routing: {
      initial: "ruleEval",
      tags: ["routing"],
      meta: {
        description: "Multi-stage stack routing pipeline: rules, financial guard, open-job match, Claude judge, JEV backup judge, and FIRSTMATE fallback.",
      },
      on: {
        DISPATCH_ERROR: {
          target: "#router.errored",
          actions: "recordError",
          description: "Routing stage failed before dispatch.",
        },
      },
      states: {
        ruleEval: {
          tags: ["routing", "deterministic"],
          meta: {
            description: "Evaluates deterministic stack rules (prefix, reply inheritance, channel, card area, keywords).",
          },
          on: {
            RULE_MATCHED: [
              {
                target: "financialGuard",
                guard: "isFinancialRoute",
                actions: "recordRuleMatch",
                description: "Rule matched a financial-sensitive message; enforce financial guard.",
              },
              {
                target: "#router.dispatching.firstmateGeneral",
                guard: "isGeneralTarget",
                actions: ["recordRuleMatch", "markFirstmateGeneralDispatch"],
                description: "Rule explicitly selected FIRSTMATE general stack.",
              },
              {
                target: "#router.dispatching.stackThread",
                actions: ["recordRuleMatch", "markStackThreadDispatch"],
                description: "Rule matched a domain stack thread.",
              },
            ],
            RULE_NO_MATCH: {
              target: "financialGuard",
              actions: "recordRuleNoMatch",
              description: "No deterministic rule matched; proceed to financial guard before job/judge lookup.",
            },
          },
        },
        financialGuard: {
          tags: ["routing", "safety"],
          meta: {
            description: "Enforces strict routing safeguards for financial/trading topics before external judges or fast lanes.",
          },
          on: {
            FINANCIAL_BLOCKED_TO_STACK: [
              {
                target: "#router.dispatching.firstmateGeneral",
                guard: "isGeneralTarget",
                actions: "recordFinancialStack",
                description: "Financial guard routed safely to FIRSTMATE general.",
              },
              {
                target: "#router.dispatching.stackThread",
                actions: "recordFinancialStack",
                description: "Financial guard pinned message to its safe domain stack thread.",
              },
            ],
            FINANCIAL_PASS: {
              target: "openJobMatch",
              description: "Message cleared financial guard; check active open jobs.",
            },
          },
        },
        openJobMatch: {
          tags: ["routing"],
          meta: {
            description: "Matches inbound follow-ups against currently open stack jobs before calling an LLM judge.",
          },
          on: {
            OPEN_JOB_MATCHED: {
              target: "#router.dispatching.forwardedToJob",
              actions: "recordOpenJobMatch",
              description: "Matched an active open job channel; forward directly.",
            },
            OPEN_JOB_NO_MATCH: {
              target: "claudeJudge",
              description: "No open job matched; consult primary Claude router judge.",
            },
          },
        },
        claudeJudge: {
          tags: ["routing", "judge"],
          meta: {
            description: "Primary Claude router judge classifies ambiguous owner messages into a domain stack.",
          },
          on: {
            CLAUDE_JUDGE_CONFIDENT: [
              {
                target: "#router.dispatching.firstmateGeneral",
                guard: "isGeneralTarget",
                actions: "recordClaudeJudge",
                description: "Claude judge confidently selected FIRSTMATE general.",
              },
              {
                target: "#router.dispatching.stackThread",
                actions: "recordClaudeJudge",
                description: "Claude judge confidently selected a domain stack thread.",
              },
            ],
            CLAUDE_JUDGE_UNCERTAIN: {
              target: "jevBackupJudge",
              actions: "recordClaudeJudge",
              description: "Claude judge timed out or was below confidence threshold; consult JEV backup judge.",
            },
          },
        },
        jevBackupJudge: {
          tags: ["routing", "judge"],
          meta: {
            description: "Backup JEV router judge invoked when primary Claude judge fails or lacks confidence.",
          },
          on: {
            JEV_JUDGE_CONFIDENT: [
              {
                target: "#router.dispatching.firstmateGeneral",
                guard: "isGeneralTarget",
                actions: "recordJevJudge",
                description: "JEV backup judge confidently selected FIRSTMATE general.",
              },
              {
                target: "#router.dispatching.stackThread",
                actions: "recordJevJudge",
                description: "JEV backup judge confidently selected a domain stack thread.",
              },
            ],
            JEV_JUDGE_UNCERTAIN: {
              target: "fallbackFirstmate",
              actions: "recordJevJudge",
              description: "JEV backup judge could not classify confidently; fall back to FIRSTMATE.",
            },
          },
        },
        fallbackFirstmate: {
          tags: ["routing", "fallback"],
          meta: {
            description: "Fallback state assigning unroutable messages safely to FIRSTMATE general stack.",
          },
          on: {
            FALLBACK_TO_FIRSTMATE: {
              target: "#router.dispatching.firstmateGeneral",
              actions: "recordFallbackFirstmate",
              description: "Dispatch fallback message to FIRSTMATE general.",
            },
          },
        },
      },
    },
    dispatching: {
      initial: "stackThread",
      tags: ["dispatch"],
      meta: {
        description: "Final dispatch stage delivering the routed message to its chosen target lane.",
      },
      states: {
        stackThread: {
          tags: ["dispatch"],
          meta: {
            description: "Enqueueing and reporting message onto the target domain stack thread.",
          },
          on: {
            DISPATCH_OK: {
              target: "#router.dispatched",
              description: "Stack thread dispatch succeeded.",
            },
            DISPATCH_ERROR: {
              target: "#router.errored",
              actions: "recordError",
              description: "Stack thread dispatch failed.",
            },
          },
        },
        firstmateGeneral: {
          tags: ["dispatch"],
          meta: {
            description: "Dispatching message onto the FIRSTMATE general orchestrator lane.",
          },
          on: {
            DISPATCH_OK: {
              target: "#router.dispatched",
              description: "FIRSTMATE general dispatch succeeded.",
            },
            DISPATCH_ERROR: {
              target: "#router.errored",
              actions: "recordError",
              description: "FIRSTMATE general dispatch failed.",
            },
          },
        },
        mirrorPane: {
          tags: ["dispatch"],
          meta: {
            description: "Dispatching message into a live mirrored herdr pane.",
          },
          on: {
            DISPATCH_OK: {
              target: "#router.dispatched",
              description: "Mirror pane dispatch succeeded.",
            },
            DISPATCH_ERROR: {
              target: "#router.errored",
              actions: "recordError",
              description: "Mirror pane dispatch failed.",
            },
          },
        },
        forwardedToJob: {
          tags: ["dispatch"],
          meta: {
            description: "Forwarding follow-up message directly into an existing open job channel.",
          },
          on: {
            DISPATCH_OK: {
              target: "#router.dispatched",
              description: "Forward-to-job dispatch succeeded.",
            },
            DISPATCH_ERROR: {
              target: "#router.errored",
              actions: "recordError",
              description: "Forward-to-job dispatch failed.",
            },
          },
        },
      },
    },
    dispatched: {
      type: "final",
      tags: ["terminal", "success"],
      meta: {
        description: "Message was successfully dispatched to its target execution lane.",
      },
    },
    errored: {
      type: "final",
      tags: ["terminal", "error"],
      meta: {
        description: "Routing or dispatch failed with a recorded error.",
      },
    },
  },
});
