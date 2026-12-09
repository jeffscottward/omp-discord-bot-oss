import { describe, expect, test } from "bun:test";
import { createActor } from "xstate";
import {
  isFirstmateKeyValue,
  queueOrchestratorMachine,
  type QueueOrchestratorEvent,
} from "../../src/machines/queue-orchestrator.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: queueOrchestratorMachine", () => {
  test("exhaustively verifies concurrency, onDone ordering, triage cleanup, pause/drain/ibkrYield guards", () => {
    const FM_ID = "fm-100";
    const events: QueueOrchestratorEvent[] = [
      { type: "ENQUEUE", key: "work:1", channelId: "ch-work", isTriage: true },
      { type: "START_NEXT", key: "work:1", channelId: "ch-work", isTriage: true },
      {
        type: "START_NEXT",
        key: "allow:1",
        channelId: "ch-allow",
        bypassPause: true,
      },
      { type: "START_NEXT", key: `mirror-${FM_ID}`, channelId: FM_ID },
      { type: "START_NEXT", key: "trading:1", channelId: "ch-trading", isTrading: true },
      { type: "JOB_RUN_FINISHED", key: "work:1" },
      { type: "ON_DONE_COMPLETE", key: "work:1" },
      { type: "JOB_CANCELLED", key: "work:1" },
      { type: "PAUSE_ON", reason: "maintenance" },
      { type: "PAUSE_OFF" },
      { type: "HARD_PAUSE", reason: "emergency" },
      { type: "DRAIN_START", reason: "deploy", ttlMs: 30_000, expiresAt: 1_900_000_030_000 },
      { type: "DRAIN_CLEAR" },
      { type: "DRAIN_EXPIRED" },
      { type: "IBKR_YIELD_START", key: `mirror-${FM_ID}` },
      { type: "IBKR_YIELD_START", key: "work:1", isFirstmateMirror: false },
      { type: "IBKR_YIELD_START" },
      { type: "IBKR_YIELD_END" },
    ];

    const report = runMbtSuite({
      name: "queueOrchestrator",
      machine: queueOrchestratorMachine,
      minEdgeCoverage: 0.9,
      scenarios: [
        {
          name: "parallel-serviceMode-and-scheduler",
          input: {
            allowlistedChannels: ["ch-allow"],
            firstmateChannelId: FM_ID,
            triageActive: false,
          },
          events,
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              p: s.context.pauseReason !== null,
              d: s.context.drainReason !== null,
              y: s.context.ibkrYieldKey !== null,
              od: s.context.pendingOnDoneKey !== null,
              tr: s.context.triageActive,
              q: s.context.queuedCount > 0,
              c: s.context.cancelledCount > 0,
            }),
          limit: 3000,
          useValueOnlyForSimplePaths: true,
          maxSimplePaths: 400,
        },
      ],
      assertState: {
        "serviceMode.active": (snap) => {
          expect(snap.context.pauseReason).toBeNull();
          expect(snap.context.drainReason).toBeNull();
          expect(snap.context.drainExpiresAt).toBeNull();
          expect(snap.context.ibkrYieldKey).toBeNull();
        },
        "serviceMode.maintenancePaused": (snap) => {
          expect(snap.context.pauseReason).toBeTruthy();
        },
        "serviceMode.draining": (snap) => {
          expect(snap.context.drainReason).toBeTruthy();
          expect(snap.context.drainExpiresAt).toBeGreaterThan(0);
        },
        "serviceMode.ibkrYielding": (snap) => {
          expect(snap.context.ibkrYieldKey).toBeTruthy();
        },
        "scheduler.idle": (snap) => {
          expect(snap.context.runningCount).toBe(0);
          expect(snap.context.pendingOnDoneKey).toBeNull();
        },
        "scheduler.running": (snap) => {
          expect(snap.context.runningCount).toBeGreaterThanOrEqual(1);
          expect(snap.context.pendingOnDoneKey).toBeNull();
        },
        "scheduler.finalizingOnDone": (snap) => {
          expect(snap.context.pendingOnDoneKey).toBeTruthy();
        },
      },
      assertInvariants: (snap, ctx) => {
        expect(snap.context.queuedCount).toBeGreaterThanOrEqual(0);
        expect(snap.context.runningCount).toBeGreaterThanOrEqual(0);
        if (
          ctx.event?.type === "JOB_CANCELLED" ||
          ctx.event?.type === "ON_DONE_COMPLETE"
        ) {
          expect(snap.context.triageActive).toBe(false);
        }
        if (ctx.event?.type === "HARD_PAUSE") {
          expect(snap.context.runningCount).toBe(0);
          expect((snap.value as Record<string, string>).serviceMode).toBe(
            "maintenancePaused",
          );
        }
        if (
          ctx.event?.type === "IBKR_YIELD_START" &&
          ctx.event.isFirstmateMirror !== true &&
          !isFirstmateKeyValue(ctx.event.key, FM_ID)
        ) {
          expect((snap.value as Record<string, string>).serviceMode).not.toBe(
            "ibkrYielding",
          );
        }
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });

  test("enforces hyphenated FIRSTMATE keys, IBKR yield polarity, drainExpiresAt wall-clock TTL, and scheduler.idle JOB_CANCELLED", () => {
    const FM_ID = "1234567890";
    expect(isFirstmateKeyValue(FM_ID, FM_ID)).toBe(true);
    expect(isFirstmateKeyValue(`mirror-${FM_ID}`, FM_ID)).toBe(true);
    expect(isFirstmateKeyValue(`voice-${FM_ID}:turn`, FM_ID)).toBe(true);
    expect(isFirstmateKeyValue(`dm-${FM_ID}`, FM_ID)).toBe(true);
    expect(isFirstmateKeyValue("work:1", FM_ID)).toBe(false);
    expect(isFirstmateKeyValue(undefined, FM_ID, undefined)).toBe(false);
    expect(isFirstmateKeyValue("mirror-firstmate", null)).toBe(true);
    expect(isFirstmateKeyValue("mirror:firstmate", null)).toBe(true);

    const actor = createActor(queueOrchestratorMachine, {
      input: { firstmateChannelId: FM_ID, triageActive: true },
    }).start();

    // Bare IBKR_YIELD_START (no key, no explicit flag) is rejected!
    actor.send({ type: "IBKR_YIELD_START" });
    expect((actor.getSnapshot().value as Record<string, string>).serviceMode).toBe("active");

    // Non-FIRSTMATE key is rejected for IBKR_YIELD_START
    actor.send({ type: "IBKR_YIELD_START", key: "work:1" });
    expect((actor.getSnapshot().value as Record<string, string>).serviceMode).toBe("active");

    // Real hyphenated mirror-<fmId> enters ibkrYielding
    actor.send({ type: "IBKR_YIELD_START", key: `mirror-${FM_ID}` });
    expect((actor.getSnapshot().value as Record<string, string>).serviceMode).toBe("ibkrYielding");

    // During ibkrYielding: non-FIRSTMATE non-trading key WAITS
    actor.send({ type: "START_NEXT", key: "work:1", channelId: "ch-work" });
    expect((actor.getSnapshot().value as Record<string, string>).scheduler).toBe("idle");

    // During ibkrYielding: FIRSTMATE key IS ALLOWED to start
    actor.send({ type: "START_NEXT", key: `mirror-${FM_ID}`, channelId: FM_ID });
    expect((actor.getSnapshot().value as Record<string, string>).scheduler).toBe("running");
    actor.send({ type: "JOB_RUN_FINISHED", key: `mirror-${FM_ID}` });
    actor.send({ type: "ON_DONE_COMPLETE", key: `mirror-${FM_ID}` });
    expect((actor.getSnapshot().value as Record<string, string>).scheduler).toBe("idle");

    // During ibkrYielding: trading key IS ALLOWED to start
    actor.send({ type: "START_NEXT", key: "trading:ibkr", isTrading: true });
    expect((actor.getSnapshot().value as Record<string, string>).scheduler).toBe("running");
    actor.send({ type: "JOB_CANCELLED", key: "trading:ibkr" });
    expect((actor.getSnapshot().value as Record<string, string>).scheduler).toBe("idle");

    actor.send({ type: "IBKR_YIELD_END" });
    expect((actor.getSnapshot().value as Record<string, string>).serviceMode).toBe("active");

    // DRAIN_START computes epoch timestamp drainExpiresAt = Date.now() + ttlMs and DRAIN_EXPIRED clears it
    const beforeDrain = Date.now();
    actor.send({ type: "DRAIN_START", reason: "restart", ttlMs: 45_000 });
    const drainingSnap = actor.getSnapshot();
    expect((drainingSnap.value as Record<string, string>).serviceMode).toBe("draining");
    expect(drainingSnap.context.drainTtlMs).toBe(45_000);
    expect(drainingSnap.context.drainExpiresAt).toBeGreaterThanOrEqual(beforeDrain + 45_000);
    actor.send({ type: "DRAIN_EXPIRED" });
    expect((actor.getSnapshot().value as Record<string, string>).serviceMode).toBe("active");
    expect(actor.getSnapshot().context.drainExpiresAt).toBeNull();
    expect(actor.getSnapshot().context.drainTtlMs).toBeNull();

    // scheduler.idle handles JOB_CANCELLED: clears triageActive, decrements queuedCount, increments cancelledCount
    const idleActor = createActor(queueOrchestratorMachine, {
      input: { firstmateChannelId: FM_ID, triageActive: true },
    }).start();
    idleActor.send({ type: "ENQUEUE", key: "q1" });
    expect(idleActor.getSnapshot().context.queuedCount).toBe(1);
    expect(idleActor.getSnapshot().context.triageActive).toBe(true);
    idleActor.send({ type: "JOB_CANCELLED", key: "q1" });
    expect(idleActor.getSnapshot().context.queuedCount).toBe(0);
    expect(idleActor.getSnapshot().context.triageActive).toBe(false);
    expect(idleActor.getSnapshot().context.cancelledCount).toBe(1);

    actor.stop();
    idleActor.stop();
  });
});
