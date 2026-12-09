import { describe, expect, test } from "bun:test";
import {
  cardLifecycleMachine,
  computeNeedsYouGroup,
  type CardLifecycleEvent,
} from "../../src/machines/card-lifecycle.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: cardLifecycleMachine", () => {
  test("exhaustively verifies all 8 card states, CAS rev checks, Needs-You predicate, and owner answer clearing", () => {
    const events: CardLifecycleEvent[] = [
      { type: "PLAN" },
      { type: "START_WORK", jobPaneLive: true },
      { type: "WAIT_ON_OWNER", hasOpenMenu: true, hasAction: true },
      { type: "OPEN_QUESTION", hasOpenMenu: true, hasAction: true },
      { type: "BLOCK", blockedByCount: 1, hasOpenMenu: true, hasAction: false },
      { type: "MARK_PARTIAL", hasAction: false },
      { type: "ANSWER_MENU", jobPaneLive: true },
      { type: "ANSWER_MENU", jobPaneLive: false },
      { type: "CANCEL_MENU" },
      { type: "CLEAR_QUEUED_BADGE" },
      { type: "UPDATE_PANE_LIVENESS", jobPaneLive: false },
      { type: "UNBLOCK" },
      { type: "COMPLETE" },
      { type: "REOPEN" },
      { type: "PLAN", expectedRev: 9999 },
      { type: "COMPLETE", expectedRev: 9999 },
    ];

    const report = runMbtSuite({
      name: "cardLifecycle",
      machine: cardLifecycleMachine,
      minEdgeCoverage: 0.9,
      scenarios: [
        {
          name: "all-8-states-and-cas",
          input: {
            cardId: "card-mbt-1",
            rev: 1,
            hasOpenMenu: false,
            hasAction: false,
            queuedBadge: false,
            jobPaneLive: false,
            blockedByCount: 0,
          },
          events,
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              menu: s.context.hasOpenMenu,
              act: s.context.hasAction,
              qb: s.context.queuedBadge,
              live: s.context.jobPaneLive,
              ny: s.context.needsYouGroup,
            }),
          limit: 3000,
          useValueOnlyForSimplePaths: true,
          maxSimplePaths: 800,
        },
        {
          name: "queued-badge-clear-partial-resume-and-reopen",
          input: {
            cardId: "card-mbt-2",
            rev: 1,
            hasOpenMenu: false,
            hasAction: false,
            queuedBadge: true,
            jobPaneLive: true,
            blockedByCount: 0,
          },
          events: [
            { type: "PLAN" },
            { type: "START_WORK", jobPaneLive: true },
            { type: "WAIT_ON_OWNER", hasOpenMenu: true, hasAction: true },
            { type: "ANSWER_MENU", jobPaneLive: true },
            { type: "ANSWER_MENU", jobPaneLive: false },
            { type: "CLEAR_QUEUED_BADGE" },
            { type: "MARK_PARTIAL", hasAction: false },
            { type: "COMPLETE" },
            { type: "REOPEN" },
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              qb: s.context.queuedBadge,
              rev: Math.min(s.context.rev, 5),
            }),
          limit: 1500,
          maxSimplePaths: 300,
        },
      ],
      assertState: {
        backlog: (snap) => {
          expect(snap.context.status).toBe("backlog");
          expect(snap.context.needsYouGroup).toBeNull();
        },
        planned: (snap) => {
          expect(snap.context.status).toBe("planned");
          expect(snap.context.needsYouGroup).toBeNull();
        },
        running: (snap) => {
          expect(snap.context.status).toBe("running");
          expect(snap.context.needsYouGroup).toBeNull();
        },
        partial: (snap) => {
          expect(snap.context.status).toBe("partial");
          expect(snap.context.needsYouGroup).toBeNull();
        },
        done: (snap) => {
          expect(snap.context.status).toBe("done");
          expect(snap.context.needsYouGroup).toBeNull();
        },
        waiting: (snap) => {
          expect(snap.context.status).toBe("waiting");
        },
        open: (snap) => {
          expect(snap.context.status).toBe("open");
        },
        blocked: (snap) => {
          expect(snap.context.status).toBe("blocked");
        },
      },
      assertInvariants: (snap, ctx) => {
        expect(snap.context.needsYouGroup).toBe(
          computeNeedsYouGroup(snap.context),
        );
        expect(snap.context.rev).toBeGreaterThanOrEqual(1);
        if (
          ctx.event?.type === "ANSWER_MENU" ||
          ctx.event?.type === "CANCEL_MENU"
        ) {
          expect(snap.context.hasOpenMenu).toBe(false);
          expect(snap.context.needsYouGroup).toBeNull();
          expect(snap.context.blockedByCount).toBe(0);
        }
        if (
          ctx.event?.type === "COMPLETE" &&
          ctx.event.expectedRev === 9999
        ) {
          expect(snap.value).not.toBe("done");
        }
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });
});
