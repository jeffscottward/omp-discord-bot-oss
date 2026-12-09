import { describe, expect, test } from "bun:test";
import {
  outboundDeliveryMachine,
  type OutboundDeliveryEvent,
} from "../../src/machines/outbound-delivery.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: outboundDeliveryMachine", () => {
  test("exhaustively verifies redaction, media, multi-chunk split, 429 retry, fm-guard chrome, and temp cleanup", () => {
    const commonEvents: OutboundDeliveryEvent[] = [
      { type: "REDACTED" },
      { type: "MEDIA_READY", mediaAttachments: 2 },
      { type: "SKIP_MEDIA" },
      { type: "CHUNKS_READY", totalChunks: 3 },
      { type: "CHUNK_SENT" },
      { type: "RATE_LIMITED", retryAfterMs: 1200 },
      { type: "BACKOFF_ELAPSED" },
      { type: "RATE_LIMIT_EXHAUSTED", error: "429-exhausted" },
      { type: "SEND_OK" },
      { type: "APPLY_FIRSTMATE_CHROME" },
      { type: "APPLY_EDIT_IN_PLACE" },
      { type: "APPLY_STANDARD_CHROME" },
      { type: "CHROME_DONE" },
      { type: "CLEANUP_DONE" },
      { type: "DELIVERY_ERROR", error: "discord-error" },
    ];

    const report = runMbtSuite({
      name: "outboundDelivery",
      machine: outboundDeliveryMachine,
      minEdgeCoverage: 0.95,
      scenarios: [
        {
          name: "firstmate-protected-channel",
          events: [
            {
              type: "BEGIN_DELIVERY",
              deliveryId: "del-fm",
              channelId: "ch-fm",
              inFirstmate: true,
            },
            ...commonEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              sc: s.context.sentChunks,
              rl: s.context.rateLimitRetries,
              err: s.context.error !== null,
              fm: s.context.inFirstmate,
            }),
          limit: 2500,
          maxSimplePaths: 250,
        },
        {
          name: "standard-non-firstmate-channel",
          events: [
            {
              type: "BEGIN_DELIVERY",
              deliveryId: "del-std",
              channelId: "ch-work",
              inFirstmate: false,
            },
            ...commonEvents,
          ],
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              sc: s.context.sentChunks,
              rl: s.context.rateLimitRetries,
              err: s.context.error !== null,
              fm: s.context.inFirstmate,
            }),
          limit: 2500,
          maxSimplePaths: 250,
        },
      ],
      assertState: {
        "finalizingWorkingChrome.editInPlaceStripButtons": (snap) => {
          expect(snap.context.inFirstmate).toBe(true);
          expect(snap.context.chromeFinalizedMode).toBe(
            "editInPlaceStripButtons",
          );
        },
        "finalizingWorkingChrome.editingInPlace": (snap) => {
          expect(snap.context.chromeFinalizedMode).toBe(
            "editInPlaceStripButtons",
          );
        },
        "finalizingWorkingChrome.deleteWorkingNotice": (snap) => {
          expect(snap.context.inFirstmate).toBe(false);
          expect(snap.context.chromeFinalizedMode).toBe("deleteWorkingNotice");
        },
        delivered: (snap) => {
          expect(snap.context.redacted).toBe(true);
          expect(snap.context.tempFilesCleaned).toBe(true);
          expect(snap.context.error).toBeNull();
        },
        failed: (snap) => {
          expect(snap.context.tempFilesCleaned).toBe(true);
          expect(snap.context.error).toBeTruthy();
        },
      },
      assertInvariants: (snap) => {
        // fm-guard invariant: FIRSTMATE channels NEVER delete working notices
        if (snap.context.inFirstmate) {
          expect(snap.context.chromeFinalizedMode).not.toBe(
            "deleteWorkingNotice",
          );
        }
        // Secret-redaction invariant: once past redacting (unless failed during redacting), redacted === true
        const postRedactionStates: Record<string, true> = {
          renderingMedia: true,
          splitting: true,
          sending: true,
          backoffWait: true,
          delivered: true,
        };
        if (
          typeof snap.value === "string" &&
          postRedactionStates[snap.value]
        ) {
          expect(snap.context.redacted).toBe(true);
        }
        expect(snap.context.sentChunks).toBeGreaterThanOrEqual(0);
        expect(snap.context.rateLimitRetries).toBeGreaterThanOrEqual(0);
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });
});
