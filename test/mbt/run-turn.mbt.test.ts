import { describe, expect, test } from "bun:test";
import {
  runTurnMachine,
  type RunTurnMachineEvent,
} from "../../src/machines/run-turn.machine.ts";
import { runMbtSuite } from "./mbt-harness.ts";

describe("MBT: runTurnMachine", () => {
  test("exhaustively verifies model resolution, stale-venice prevention, fallback, non-zero exit, timeout, cancel, and error paths", () => {
    const NEON = "antigravity-cli/gemini-4-neon";
    const VENICE = "venice/deepseek-v4-1-flash-1017";
    const CLAUDE = "anthropic/claude-opus-4-6";

    const pooledEvents: RunTurnMachineEvent[] = [
      {
        type: "START_TURN",
        runId: "r-neon",
        jobId: "j-1",
        channelId: "ch-1",
        sessionKey: "sess-pooled",
        isolationTag: null,
      },
      {
        type: "MODEL_RESOLVED",
        requestedModel: NEON,
        requestedThinking: "xhigh",
        modelSource: "pooled-default",
      },
      { type: "RESOLVE_FAILED", error: "resolver-error" },
      { type: "LOCK_ACQUIRED", sessionFile: "/tmp/s.jsonl", startOffset: 128 },
      { type: "LOCK_FAILED", error: "lock-timeout" },
      { type: "SPAWNED", sessionFile: "/tmp/s.jsonl", startOffset: 128 },
      { type: "OBSERVE_MODEL", model: NEON },
      { type: "OBSERVE_THINKING", thinking: "xhigh" },
      {
        type: "FALLBACK_DETECTED",
        fromModel: NEON,
        toModel: CLAUDE,
        reason: "rate-limit",
      },
      { type: "TOOL_CALL", toolName: "bash" },
      { type: "HEARTBEAT_TICK" },
      { type: "IDLE_TIMEOUT" },
      { type: "HARD_TIMEOUT" },
      { type: "CANCEL" },
      {
        type: "PROCESS_EXIT",
        exitCode: 0,
        observedModel: NEON,
        observedThinking: "xhigh",
      },
      { type: "PROCESS_ERROR", error: "spawn-enoent" },
      {
        type: "FINAL_OBSERVED",
        observedModel: NEON,
        observedThinking: "xhigh",
      },
      { type: "DELIVERED" },
      { type: "DELIVERY_FAILED", error: "discord-500" },
    ];

    const staleVeniceEvents: RunTurnMachineEvent[] = [
      {
        type: "START_TURN",
        runId: "r-venice-stale",
        jobId: "j-2",
        channelId: "ch-2",
        sessionKey: "sess-isolated-venice",
        isolationTag: "isolated:venice",
      },
      {
        type: "MODEL_RESOLVED",
        requestedModel: VENICE,
        requestedThinking: "low",
        modelSource: "isolated-resume",
      },
      { type: "LOCK_ACQUIRED", sessionFile: "/tmp/venice.jsonl", startOffset: 512 },
      { type: "SPAWNED", sessionFile: "/tmp/venice.jsonl", startOffset: 512 },
      { type: "OBSERVE_MODEL", model: NEON },
      { type: "OBSERVE_THINKING", thinking: "xhigh" },
      {
        type: "PROCESS_EXIT",
        exitCode: 0,
        observedModel: NEON,
        observedThinking: "xhigh",
      },
      {
        type: "FINAL_OBSERVED",
        observedModel: NEON,
        observedThinking: "xhigh",
      },
      { type: "DELIVERED" },
    ];

    const nonZeroExitEvents: RunTurnMachineEvent[] = [
      {
        type: "START_TURN",
        runId: "r-nonzero",
        jobId: "j-3",
        channelId: "ch-3",
        sessionKey: "sess-nonzero",
      },
      {
        type: "MODEL_RESOLVED",
        requestedModel: NEON,
        requestedThinking: "high",
        modelSource: "default",
      },
      { type: "LOCK_ACQUIRED", sessionFile: "/tmp/nz.jsonl", startOffset: 0 },
      { type: "SPAWNED", sessionFile: "/tmp/nz.jsonl", startOffset: 0 },
      {
        type: "PROCESS_EXIT",
        exitCode: 1,
        observedModel: NEON,
        observedThinking: "high",
      },
      {
        type: "FINAL_OBSERVED",
        observedModel: NEON,
        observedThinking: "high",
      },
      { type: "DELIVERED" },
      { type: "DELIVERY_FAILED", error: "exit 1" },
    ];

    const report = runMbtSuite({
      name: "runTurn",
      machine: runTurnMachine,
      minEdgeCoverage: 0.95,
      scenarios: [
        {
          name: "pooled-neon-default-full-lifecycle",
          events: pooledEvents,
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              obs: s.context.observedModel,
              obsT: s.context.observedThinking,
              fb: s.context.fallbackCount > 0,
              tc: s.context.toolCalls > 0,
            }),
          limit: 2500,
          maxSimplePaths: 250,
        },
        {
          name: "stale-venice-overridden-by-neon-and-isolated-venice-resume",
          events: staleVeniceEvents,
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              req: s.context.requestedModel,
              obs: s.context.observedModel,
            }),
          limit: 1000,
          maxSimplePaths: 100,
        },
        {
          name: "non-zero-exit-code-never-completes",
          events: nonZeroExitEvents,
          serializeState: (s) =>
            JSON.stringify({
              v: s.value,
              code: s.context.exitCode,
              err: s.context.error !== null,
            }),
          limit: 1000,
          maxSimplePaths: 100,
        },
      ],
      assertState: {
        cancelled: (snap) => {
          expect(snap.context.cancelRequested).toBe(true);
        },
        failed: (snap) => {
          expect(snap.context.error).toBeTruthy();
        },
        completed: (snap) => {
          expect(snap.context.error).toBeNull();
          expect(snap.context.exitCode).toBe(0);
          expect(snap.context.effectiveDisplayModel).toBeTruthy();
        },
      },
      assertInvariants: (snap) => {
        // Independent oracle for effective display invariant (never calling machine's own helper)
        const expectedModel =
          snap.context.observedModel !== null
            ? snap.context.observedModel
            : snap.context.requestedModel;
        const expectedThinking =
          snap.context.observedThinking !== null
            ? snap.context.observedThinking
            : snap.context.requestedThinking;
        expect(snap.context.effectiveDisplayModel).toBe(expectedModel);
        expect(snap.context.effectiveDisplayThinking).toBe(expectedThinking);
        if (snap.context.observedModel === NEON) {
          expect(snap.context.effectiveDisplayModel).toBe(NEON);
          expect(snap.context.effectiveDisplayModel).not.toContain("venice");
        }
        // Non-zero process exit must never enter completed
        if (snap.context.exitCode !== null && snap.context.exitCode !== 0) {
          expect(snap.value).not.toBe("completed");
        }
        expect(snap.context.fallbackCount).toBeGreaterThanOrEqual(0);
        expect(snap.context.toolCalls).toBeGreaterThanOrEqual(0);
      },
    });

    expect(report.totalPathsExecuted).toBeGreaterThan(20);
  });
});
