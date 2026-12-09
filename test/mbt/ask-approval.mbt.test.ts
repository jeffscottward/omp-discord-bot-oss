import { describe, expect, test } from "bun:test";
import { createActor } from "xstate";
import {
  askApprovalMachine,
  type AskApprovalEvent,
} from "../../src/machines/ask-approval.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: askApprovalMachine", () => {
  test("exhaustively verifies ask/approval/secret lifecycles, auto-decide repeat cap, atomic close, and fm-guard chrome", () => {
    const baseEvents: AskApprovalEvent[] = [
      { type: "ROUTE_AUTO_DECIDE" },
      { type: "ROUTE_AWAITING_OWNER" },
      { type: "AUTO_DECIDE_COMPLETE", choice: "A" },
      { type: "AUTO_DECIDE_ESCALATE" },
      { type: "WARNED_ACCEPT_AUTO", choice: "A" },
      { type: "WARNED_ESCALATE_OWNER" },
      { type: "OWNER_ANSWER", choice: "B", answeredVia: "button" },
      { type: "CANCEL" },
      { type: "SUPERSEDE" },
      { type: "EXPIRE" },
      { type: "CHROME_FINALIZED" },
    ];

    const report = runMbtSuite({
      name: "askApproval",
      machine: askApprovalMachine,
      minEdgeCoverage: 0.95,
      scenarios: [
        {
          name: "first-auto-attempt-fm-protected",
          events: [
            {
              type: "OPEN",
              setId: "ask-1",
              channelId: "ch-fm",
              cardId: "card-1",
              kind: "ask",
              isHardGate: false,
              autoRepeatCount: 0,
              fmGuardProtected: true,
            },
            ...baseEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              out: s.context.pendingOutcome,
              rep: s.context.autoRepeatCount,
              fm: s.context.fmGuardProtected,
            }),
          limit: 2000,
          maxSimplePaths: 200,
        },
        {
          name: "second-auto-attempt-repeat-warned-non-fm",
          events: [
            {
              type: "OPEN",
              setId: "ask-2",
              channelId: "ch-work",
              cardId: "card-2",
              kind: "approval",
              isHardGate: false,
              autoRepeatCount: 1,
              fmGuardProtected: false,
            },
            ...baseEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              out: s.context.pendingOutcome,
              rep: s.context.autoRepeatCount,
              fm: s.context.fmGuardProtected,
            }),
          limit: 2000,
          maxSimplePaths: 200,
        },
        {
          name: "secret-kind-escalates-independently",
          events: [
            {
              type: "OPEN",
              setId: "ask-secret",
              channelId: "ch-fm",
              cardId: "card-3",
              kind: "secret",
              isHardGate: false,
              autoRepeatCount: 0,
              fmGuardProtected: true,
            },
            ...baseEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              out: s.context.pendingOutcome,
              esc: s.context.escalatedToOwner,
            }),
          limit: 1000,
          maxSimplePaths: 100,
        },
        {
          name: "hard-gate-escalates-independently",
          events: [
            {
              type: "OPEN",
              setId: "ask-hard-gate",
              channelId: "ch-work",
              cardId: "card-4",
              kind: "approval",
              isHardGate: true,
              autoRepeatCount: 0,
              fmGuardProtected: false,
            },
            ...baseEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              out: s.context.pendingOutcome,
              esc: s.context.escalatedToOwner,
            }),
          limit: 1000,
          maxSimplePaths: 100,
        },
        {
          name: "repeat-cap-2-escalates-independently",
          events: [
            {
              type: "OPEN",
              setId: "ask-repeat-cap",
              channelId: "ch-fm",
              cardId: "card-5",
              kind: "ask",
              isHardGate: false,
              autoRepeatCount: 2,
              fmGuardProtected: true,
            },
            ...baseEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              out: s.context.pendingOutcome,
              esc: s.context.escalatedToOwner,
            }),
          limit: 1000,
          maxSimplePaths: 100,
        },
      ],
      assertState: {
        answered: (snap) => {
          expect(snap.context.closed).toBe(true);
          expect(snap.context.pendingOutcome).toBe("answered");
        },
        autoAnswered: (snap) => {
          expect(snap.context.closed).toBe(true);
          expect(snap.context.pendingOutcome).toBe("autoAnswered");
          expect(snap.context.autoRepeatCount).toBeLessThanOrEqual(2);
        },
        cancelled: (snap) => {
          expect(snap.context.closed).toBe(true);
          expect(snap.context.pendingOutcome).toBe("cancelled");
        },
        superseded: (snap) => {
          expect(snap.context.closed).toBe(true);
          expect(snap.context.pendingOutcome).toBe("superseded");
        },
        expired: (snap) => {
          expect(snap.context.closed).toBe(true);
          expect(snap.context.pendingOutcome).toBe("expired");
        },
      },
      assertInvariants: (snap, ctx) => {
        // fm-guard invariant: protected channels NEVER use deleteMessage chrome
        if (snap.context.fmGuardProtected) {
          expect(snap.context.chromeMode).not.toBe("deleteMessage");
        }
        // Hard-gate, secret, or repeatCap asks NEVER enter autoDeciding
        if (snap.context.isHardGate || snap.context.kind === "secret") {
          expect(snap.value).not.toBe("autoDeciding");
        }
        // No split-brain: closed is true in finalizingChrome and all final states, false before
        const closedStates: Record<string, true> = {
          finalizingChrome: true,
          answered: true,
          autoAnswered: true,
          cancelled: true,
          superseded: true,
          expired: true,
        };
        if (closedStates[snap.value as string]) {
          expect(snap.context.closed).toBe(true);
        } else {
          expect(snap.context.closed).toBe(false);
        }
        // Repeat-loop guard: ROUTE_AUTO_DECIDE when autoRepeatCount >= 2 must not enter autoDeciding
        if (
          ctx.event?.type === "ROUTE_AUTO_DECIDE" &&
          snap.context.autoRepeatCount >= 2
        ) {
          expect(snap.value).not.toBe("autoDeciding");
        }
        // WARNED_ACCEPT_AUTO must never double-increment autoRepeatCount past 2
        if (ctx.event?.type === "WARNED_ACCEPT_AUTO") {
          expect(snap.context.autoRepeatCount).toBe(2);
          expect(snap.context.answeredVia).toBe("auto-warned");
        }
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });

  test("WARNED_ACCEPT_AUTO does not double-increment autoRepeatCount and each escalation trigger blocks auto-decide independently", () => {
    // 1) No double-increment on WARNED_ACCEPT_AUTO
    const warnActor = createActor(askApprovalMachine, { input: {} }).start();
    warnActor.send({
      type: "OPEN",
      setId: "w1",
      channelId: "ch-1",
      kind: "ask",
      isHardGate: false,
      autoRepeatCount: 1,
    });
    warnActor.send({ type: "ROUTE_AUTO_DECIDE" });
    warnActor.send({ type: "AUTO_DECIDE_COMPLETE", choice: "A" });
    expect(warnActor.getSnapshot().value).toBe("repeatWarned");
    expect(warnActor.getSnapshot().context.autoRepeatCount).toBe(2);
    warnActor.send({ type: "WARNED_ACCEPT_AUTO", choice: "A" });
    expect(warnActor.getSnapshot().value).toBe("finalizingChrome");
    expect(warnActor.getSnapshot().context.autoRepeatCount).toBe(2);
    expect(warnActor.getSnapshot().context.answeredVia).toBe("auto-warned");
    warnActor.send({ type: "CHROME_FINALIZED" });
    expect(warnActor.getSnapshot().value).toBe("autoAnswered");
    warnActor.stop();

    // 2) Independent escalation triggers
    for (const openEv of [
      { type: "OPEN" as const, kind: "secret" as const, isHardGate: false, autoRepeatCount: 0 },
      { type: "OPEN" as const, kind: "ask" as const, isHardGate: true, autoRepeatCount: 0 },
      { type: "OPEN" as const, kind: "ask" as const, isHardGate: false, autoRepeatCount: 2 },
    ]) {
      const a = createActor(askApprovalMachine, { input: {} }).start();
      a.send(openEv);
      a.send({ type: "ROUTE_AUTO_DECIDE" });
      expect(a.getSnapshot().value).toBe("classifying");
      a.send({ type: "ROUTE_AWAITING_OWNER" });
      expect(a.getSnapshot().value).toBe("awaitingOwner");
      expect(a.getSnapshot().context.escalatedToOwner).toBe(true);
      a.stop();
    }
  });
});
