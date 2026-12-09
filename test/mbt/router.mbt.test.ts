import { describe, expect, test } from "bun:test";
import { createActor } from "xstate";
import {
  routerMachine,
  type RouterMachineEvent,
} from "../../src/machines/router.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: routerMachine", () => {
  test("exhaustively verifies all routing paths, strict ingress guards, and invariants", () => {
    const routingEvents: RouterMachineEvent[] = [
      { type: "DROP", reason: "paused-or-bot" },
      { type: "HANDLE_COMMAND" },
      { type: "DISPATCH_SANDBOXED" },
      { type: "ROUTE_MIRROR" },
      { type: "PROCEED_TO_OPEN_ANSWER" },
      { type: "ANSWER_FIRSTMATE" },
      { type: "CONTINUE_FAST_CHECK" },
      { type: "FAST_ELIGIBLE" },
      { type: "FAST_SKIPPED", reason: "multi-step" },
      { type: "FAST_FALLBACK_TO_ROUTER", reason: "tool-needed" },
      { type: "RULE_MATCHED", stack: "work", isFinancial: false },
      { type: "RULE_MATCHED", stack: "firstmate", isFinancial: false },
      { type: "RULE_MATCHED", stack: "finance", isFinancial: true },
      { type: "RULE_NO_MATCH", isFinancial: false },
      { type: "FINANCIAL_BLOCKED_TO_STACK", stack: "finance" },
      { type: "FINANCIAL_BLOCKED_TO_STACK", stack: "general" },
      { type: "FINANCIAL_BLOCKED_TO_STACK", stack: "firstmate" },
      { type: "FINANCIAL_PASS" },
      { type: "OPEN_JOB_MATCHED", jobChannelId: "ch-job-1", stack: "work" },
      { type: "OPEN_JOB_NO_MATCH" },
      { type: "CLAUDE_JUDGE_CONFIDENT", stack: "work", confidence: 0.92 },
      { type: "CLAUDE_JUDGE_CONFIDENT", stack: "general", confidence: 0.91 },
      { type: "CLAUDE_JUDGE_CONFIDENT", stack: "firstmate", confidence: 0.9 },
      { type: "CLAUDE_JUDGE_UNCERTAIN", confidence: 0.45, reason: "timeout" },
      { type: "JEV_JUDGE_CONFIDENT", stack: "ops", confidence: 0.88 },
      { type: "JEV_JUDGE_CONFIDENT", stack: "firstmate", confidence: 0.87 },
      { type: "JEV_JUDGE_UNCERTAIN", confidence: 0.3, reason: "below-threshold" },
      { type: "FALLBACK_TO_FIRSTMATE" },
      { type: "DISPATCH_OK" },
      { type: "DISPATCH_ERROR", error: "dispatch-boom" },
    ];

    const report = runMbtSuite({
      name: "router",
      machine: routerMachine,
      minEdgeCoverage: 0.95,
      scenarios: [
        {
          name: "standard-owner-routing",
          events: [
            {
              type: "MESSAGE_RECEIVED",
              messageId: "m-owner",
              channelId: "ch-fm",
              text: "hello",
              isOwner: true,
              isBot: false,
              isCommand: false,
              isSandboxedChannel: false,
              isMirrorChannel: false,
              answeringFirstmate: false,
              hasInheritedStack: false,
              isFinancial: false,
            },
            ...routingEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              d: s.context.dispatchTarget,
              fin: s.context.isFinancial,
              inh: s.context.hasInheritedStack,
            }),
          limit: 3000,
          maxSimplePaths: 300,
        },
        {
          name: "command-ingress",
          events: [
            {
              type: "MESSAGE_RECEIVED",
              messageId: "m-cmd",
              channelId: "ch-fm",
              text: "/status",
              isOwner: true,
              isBot: false,
              isCommand: true,
              isSandboxedChannel: false,
              isMirrorChannel: false,
            },
            { type: "HANDLE_COMMAND" },
            { type: "DISPATCH_SANDBOXED" },
            { type: "ROUTE_MIRROR" },
          ],
          limit: 500,
          maxSimplePaths: 50,
        },
        {
          name: "sandboxed-ingress",
          events: [
            {
              type: "MESSAGE_RECEIVED",
              messageId: "m-sandbox",
              channelId: "ch-sandbox",
              text: "sandbox msg",
              isOwner: true,
              isBot: false,
              isCommand: false,
              isSandboxedChannel: true,
              isMirrorChannel: false,
            },
            { type: "HANDLE_COMMAND" },
            { type: "DISPATCH_SANDBOXED" },
            { type: "ROUTE_MIRROR" },
            { type: "DISPATCH_OK" },
            { type: "DISPATCH_ERROR", error: "sandbox-err" },
          ],
          limit: 500,
          maxSimplePaths: 50,
        },
        {
          name: "mirror-ingress",
          events: [
            {
              type: "MESSAGE_RECEIVED",
              messageId: "m-mirror",
              channelId: "ch-mirror",
              text: "mirror prompt",
              isOwner: true,
              isBot: false,
              isCommand: false,
              isSandboxedChannel: false,
              isMirrorChannel: true,
            },
            { type: "HANDLE_COMMAND" },
            { type: "DISPATCH_SANDBOXED" },
            { type: "ROUTE_MIRROR" },
            { type: "DISPATCH_OK" },
            { type: "DISPATCH_ERROR", error: "mirror-err" },
          ],
          limit: 500,
          maxSimplePaths: 50,
        },
        {
          name: "bot-echo-dropped",
          events: [
            {
              type: "MESSAGE_RECEIVED",
              messageId: "m-bot",
              channelId: "ch-fm",
              text: "bot echo",
              isOwner: false,
              isBot: true,
              isCommand: true,
              isSandboxedChannel: true,
              isMirrorChannel: true,
            },
            { type: "DROP" },
            { type: "HANDLE_COMMAND" },
            { type: "DISPATCH_SANDBOXED" },
            { type: "ROUTE_MIRROR" },
          ],
          limit: 500,
          maxSimplePaths: 50,
        },
        {
          name: "inherited-stack-blocks-answer-firstmate",
          input: {
            isOwner: true,
            isBot: false,
            hasInheritedStack: true,
            isFinancial: true,
          },
          events: [
            {
              type: "MESSAGE_RECEIVED",
              messageId: "m-inh",
              channelId: "ch-fm",
              text: "voice transcript",
              isOwner: true,
              isBot: false,
              hasInheritedStack: true,
              isFinancial: true,
            },
            { type: "PROCEED_TO_OPEN_ANSWER" },
            { type: "ANSWER_FIRSTMATE" },
            { type: "CONTINUE_FAST_CHECK" },
            { type: "FAST_SKIPPED", reason: "voice" },
            { type: "RULE_NO_MATCH", isFinancial: true },
            { type: "FINANCIAL_BLOCKED_TO_STACK", stack: "finance" },
            { type: "DISPATCH_OK" },
            { type: "DISPATCH_ERROR", error: "routing-err" },
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              d: s.context.dispatchTarget,
              inh: s.context.hasInheritedStack,
            }),
          limit: 1000,
          maxSimplePaths: 100,
        },
      ],
      assertState: {
        "dispatching.firstmateGeneral": (snap) => {
          expect(snap.context.dispatchTarget).toBe("firstmateGeneral");
        },
        "dispatching.stackThread": (snap) => {
          expect(snap.context.dispatchTarget).toBe("stackThread");
        },
        "dispatching.mirrorPane": (snap) => {
          expect(snap.context.dispatchTarget).toBe("mirrorPane");
        },
        "dispatching.forwardedToJob": (snap) => {
          expect(snap.context.dispatchTarget).toBe("forwardedToJob");
        },
        dispatchingFastLight: (snap) => {
          expect(snap.context.fastEligible).toBe(true);
        },
        dispatched: (snap) => {
          expect(snap.context.dispatchTarget).not.toBeNull();
          expect(snap.context.error).toBeNull();
        },
        errored: (snap) => {
          expect(snap.context.error).toBeTruthy();
        },
        dropped: (snap) => {
          expect(snap.context.dispatchTarget).toBeNull();
        },
        commandHandled: (snap) => {
          expect(snap.context.dispatchTarget).toBeNull();
          expect(snap.context.error).toBeNull();
        },
      },
      assertInvariants: (snap, ctx) => {
        // Bot messages must NEVER bypass ingress guards into command/sandboxed/mirror
        if (snap.context.isBot) {
          expect(snap.value).not.toBe("commandHandled");
          expect(snap.value).not.toBe("sandboxedDispatch");
          expect(snap.value).not.toEqual({ dispatching: "mirrorPane" });
        }
        // Guard invariant: when hasInheritedStack is true, ANSWER_FIRSTMATE must not jump directly to firstmateGeneral
        if (
          ctx.event?.type === "ANSWER_FIRSTMATE" &&
          snap.context.hasInheritedStack
        ) {
          expect(snap.value).toEqual("checkingOpenAnswer");
        }
        // Final state consistency
        if (snap.status === "done") {
          expect(["dropped", "commandHandled", "dispatched", "errored"]).toContain(
            snap.value as string,
          );
        }
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });

  test("negative-guard checks reject invalid ingress transitions and handle routing DISPATCH_ERROR", () => {
    // Plain owner message (not command, not sandboxed, not mirror, no drop reason)
    const a = createActor(routerMachine, { input: {} }).start();
    a.send({
      type: "MESSAGE_RECEIVED",
      messageId: "m1",
      channelId: "ch-fm",
      text: "hi",
      isOwner: true,
      isBot: false,
      isCommand: false,
      isSandboxedChannel: false,
      isMirrorChannel: false,
    });
    expect(a.getSnapshot().value).toBe("validating");

    a.send({ type: "HANDLE_COMMAND" });
    expect(a.getSnapshot().value).toBe("validating");
    a.send({ type: "DISPATCH_SANDBOXED" });
    expect(a.getSnapshot().value).toBe("validating");
    a.send({ type: "ROUTE_MIRROR" });
    expect(a.getSnapshot().value).toBe("validating");
    a.send({ type: "DROP" }); // no reason, isOwner=true, isBot=false -> rejected!
    expect(a.getSnapshot().value).toBe("validating");

    // Routing failure cleanly transitions from routing.* to errored
    a.send({ type: "PROCEED_TO_OPEN_ANSWER" });
    a.send({ type: "CONTINUE_FAST_CHECK" });
    a.send({ type: "FAST_SKIPPED", reason: "test" });
    expect(a.getSnapshot().value).toEqual({ routing: "ruleEval" });
    a.send({ type: "DISPATCH_ERROR", error: "judge-crash" });
    expect(a.getSnapshot().value).toBe("errored");
    expect(a.getSnapshot().context.error).toBe("judge-crash");
    a.stop();

    // Bot message cannot enter command/sandboxed/mirror even with flags set, but CAN be dropped without reason
    const b = createActor(routerMachine, { input: {} }).start();
    b.send({
      type: "MESSAGE_RECEIVED",
      isOwner: false,
      isBot: true,
      isCommand: true,
      isSandboxedChannel: true,
      isMirrorChannel: true,
    });
    b.send({ type: "HANDLE_COMMAND" });
    b.send({ type: "DISPATCH_SANDBOXED" });
    b.send({ type: "ROUTE_MIRROR" });
    expect(b.getSnapshot().value).toBe("validating");
    b.send({ type: "DROP" });
    expect(b.getSnapshot().value).toBe("dropped");
    b.stop();
  });
});
