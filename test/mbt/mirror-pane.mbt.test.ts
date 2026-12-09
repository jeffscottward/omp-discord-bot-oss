import { describe, expect, test } from "bun:test";
import {
  mirrorPaneMachine,
  type MirrorPaneEvent,
} from "../../src/machines/mirror-pane.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: mirrorPaneMachine", () => {
  test("exhaustively verifies pane attach, 90s verify timeout fallback, transient health retries, channel promote sync, and archive", () => {
    const events: MirrorPaneEvent[] = [
      { type: "BIND_THREAD", paneId: "pane-1", threadId: "th-1" },
      { type: "PROMOTE", channelId: "ch-promoted-1" },
      { type: "RECREATE_CHANNEL", channelId: "ch-promoted-2" },
      { type: "DEMOTE_TO_THREAD" },
      { type: "PANE_BUSY" },
      { type: "PANE_IDLE" },
      { type: "QUEUE_PROMPT", promptId: "p-1" },
      { type: "DELIVER_PROMPT", promptId: "p-1" },
      { type: "START_VERIFY" },
      { type: "DELIVERY_VERIFIED" },
      { type: "VERIFY_TIMEOUT_90S" },
      { type: "FALLBACK_COMPLETE" },
      { type: "HEALTH_ERROR", error: "herdr-timeout" },
      { type: "HEALTH_RETRY" },
      { type: "HEALTH_RECOVERED" },
      { type: "HEALTH_RETRY_EXHAUSTED" },
      { type: "PANE_RECOVERED" },
      { type: "ARCHIVE" },
    ];

    const report = runMbtSuite({
      name: "mirrorPane",
      machine: mirrorPaneMachine,
      minEdgeCoverage: 0.9,
      scenarios: [
        {
          name: "full-mirror-pane-lifecycle",
          input: {
            paneId: "pane-1",
            threadId: null,
            promotedChannelId: null,
            maxHealthRetries: 2,
          },
          events,
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              hr: s.context.healthRetryCount,
              qch: s.context.queueChannelId,
            }),
          limit: 3000,
          useValueOnlyForSimplePaths: true,
          maxSimplePaths: 300,
        },
      ],
      assertState: {
        "active.channelBinding.promotedChannel": (snap) => {
          expect(snap.context.promotedChannelId).toBeTruthy();
          expect(snap.context.queueChannelId).toBe(
            snap.context.promotedChannelId,
          );
        },
        "active.channelBinding.threadOnly": (snap) => {
          expect(snap.context.queueChannelId).toBe(snap.context.threadId);
        },
        "active.deliveryLifecycle.fallbackRun": (snap) => {
          expect(snap.context.fallbackCount).toBeGreaterThanOrEqual(1);
        },
        "active.deliveryLifecycle.paneGone": (snap) => {
          expect(snap.context.healthRetryCount).toBeGreaterThanOrEqual(
            snap.context.maxHealthRetries,
          );
        },
      },
      assertInvariants: (snap, ctx) => {
        expect(snap.context.healthRetryCount).toBeGreaterThanOrEqual(0);
        expect(snap.context.verifiedCount).toBeGreaterThanOrEqual(0);
        expect(snap.context.fallbackCount).toBeGreaterThanOrEqual(0);
        if (
          ctx.event?.type === "PROMOTE" ||
          ctx.event?.type === "RECREATE_CHANNEL"
        ) {
          expect(snap.context.queueChannelId).toBe(ctx.event.channelId ?? null);
        }
        if (ctx.event?.type === "VERIFY_TIMEOUT_90S") {
          const active = snap.value as Record<string, Record<string, string>>;
          expect(active.active?.deliveryLifecycle).toBe("fallbackRun");
        }
        if (
          ctx.event?.type === "HEALTH_RECOVERED" ||
          ctx.event?.type === "PANE_RECOVERED"
        ) {
          expect(snap.context.pendingPromptId).toBeNull();
          expect(snap.context.healthRetryCount).toBe(0);
          expect(snap.context.lastError).toBeNull();
        }
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });
});
