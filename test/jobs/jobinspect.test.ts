import { describe, expect, test } from "bun:test";
import { formatJobInspect, jobInspectId, parseJobInspectId } from "../../src/jobs/jobinspect.ts";

describe("jobinspect", () => {
  test("encodes and parses channel and card inspect custom ids safely", () => {
    expect(parseJobInspectId(jobInspectId({ kind: "channel", id: "1450000000578813952" }))).toEqual({ kind: "channel", id: "1450000000578813952" });
    expect(parseJobInspectId(jobInspectId({ kind: "card", id: "job-live-status" }))).toEqual({ kind: "card", id: "job-live-status" });
    expect(parseJobInspectId("ji:card:../etc")).toBeNull();
    expect(parseJobInspectId("other:ch:123")).toBeNull();
  });

  test("formats rich ephemeral Boat inspect response with redaction and Discord length cap", () => {
    const out = formatJobInspect(
      {
        title: "job-live-status",
        cardId: "job-channel-live-status-and-stack-subqueue",
        paneId: "wB:p3QH",
        host: "boat",
        sandboxId: "bx_akz8bzfw",
        state: "working",
        startedAt: 1_796_000_000_000,
        model: "antigravity-cli/gemini-4-neon",
        thinking: "high",
        stepsCount: 14,
        lastTool: { tool: "bash", intent: "Run tests", done: false, ts: 1_796_000_200_000 },
        recentSteps: [
          { ts: 1_796_000_100_000, label: "read · Read mirror.ts" },
          { ts: 1_796_000_200_000, label: "bash · Run tests" },
        ],
        subagents: [{ name: "goldfish-review", model: "anthropic/claude-opus-5-5", done: false, lastTool: "read", running: true, calls: 4, lastWrite: 1_796_000_200_000 }],
        filesWritten: ["src/mirror.ts", "src/panestop.ts", "src/stackqueue.ts"],
        logExcerpt: "running bun test...\nTOKEN=ghp_1234567890abcdefghijklmnopqrstuvwxyz\n30 pass",
      },
      1_796_000_240_000,
    );

    expect(out.length).toBeLessThanOrEqual(1950);
    expect(out).toContain("🔍 **Inspect: job-live-status**");
    expect(out).toContain("⛵ Machine: boat");
    expect(out).toContain("`bx_akz8bzfw`");
    expect(out).toContain("`antigravity-cli/gemini-4-neon`");
    expect(out).toContain("🧠 Reasoning: high");
    expect(out).toContain("src/mirror.ts");
    expect(out).toContain("goldfish-review");
    expect(out).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwxyz");
  });
});
