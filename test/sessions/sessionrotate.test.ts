import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSessionLock } from "../../src/jobs/ompsession.ts";
import { stopRun, waitSessionFreeOrCancel } from "../../src/jobs/omp.ts";
import {
  DEFAULT_AUTO_ROTATE_MAX_TOKENS,
  autoRotateThreshold,
  isAutoRotateKey,
  isContinuationText,
  planSessionRotation,
  recordSessionRotation,
} from "../../src/jobs/sessionrotate.ts";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function writeSessionUsage(dir: string, filename: string, usage: Record<string, number>, model = "claude-opus-5-5"): string {
  const file = join(dir, filename);
  writeFileSync(
    file,
    JSON.stringify({
      type: "message",
      timestamp: "2026-11-24T19:00:00Z",
      message: { role: "assistant", provider: "anthropic", model, stopReason: "stop", usage },
    }) + "\n",
  );
  return file;
}

describe("autoRotateThreshold", () => {
  test("returns default when unset or non-numeric, disables on <= 0", () => {
    expect(autoRotateThreshold({})).toBe(DEFAULT_AUTO_ROTATE_MAX_TOKENS);
    expect(autoRotateThreshold({ OMP_AUTO_ROTATE_MAX_TOKENS: "" })).toBe(DEFAULT_AUTO_ROTATE_MAX_TOKENS);
    expect(autoRotateThreshold({ OMP_AUTO_ROTATE_MAX_TOKENS: "abc" })).toBe(DEFAULT_AUTO_ROTATE_MAX_TOKENS);
    expect(autoRotateThreshold({ OMP_AUTO_ROTATE_MAX_TOKENS: "0" })).toBe(0);
    expect(autoRotateThreshold({ OMP_AUTO_ROTATE_MAX_TOKENS: "-5" })).toBe(0);
    expect(autoRotateThreshold({ OMP_AUTO_ROTATE_MAX_TOKENS: "150000" })).toBe(150_000);
  });
});

describe("isAutoRotateKey", () => {
  test("matches firstmate, stack-*, and symmetric isolated variants; rejects ad-hoc and pane keys", () => {
    expect(isAutoRotateKey("firstmate")).toBe(true);
    expect(isAutoRotateKey("firstmate-venice")).toBe(true);
    expect(isAutoRotateKey("firstmate-qwen")).toBe(true);
    expect(isAutoRotateKey("stack-discord")).toBe(true);
    expect(isAutoRotateKey("stack-vertex-qwen")).toBe(true);
    expect(isAutoRotateKey("stack-infra")).toBe(true);

    expect(isAutoRotateKey("1450000001027604480")).toBe(false);
    expect(isAutoRotateKey("side-1450000000943718400")).toBe(false);
    expect(isAutoRotateKey("mirror-1450000000025165824")).toBe(false);
    expect(isAutoRotateKey("firstmate.old-123")).toBe(false);
    expect(isAutoRotateKey("stack-")).toBe(false);
  });
});

describe("isContinuationText", () => {
  test("detects continue / auto-retry continuation prompts", () => {
    expect(isContinuationText("continue")).toBe(true);
    expect(isContinuationText("  Continue from where you stopped. The last run failed.")).toBe(true);
    expect(isContinuationText("check status of trading stack")).toBe(false);
    expect(isContinuationText("continued work on PR")).toBe(false);
  });
});

describe("planSessionRotation", () => {
  test("rotates stack session once context meets or exceeds threshold", () => {
    const dir = makeTempDir("rot-stack-");
    const prev = writeSessionUsage(dir, "2026-11-24T10-00-00Z_s1.jsonl", {
      input: 100,
      output: 500,
      cacheRead: 195_000,
      cacheWrite: 1_000,
    });
    const plan = planSessionRotation({
      key: "stack-discord",
      sessionDir: dir,
      maxTokens: 180_000,
      explicitFresh: false,
      stackName: "discord",
      stackMemoryPath: "/tmp/fm-stacks/discord.md",
    });
    expect(plan.rotate).toBe(true);
    if (plan.rotate) {
      expect(plan.prevFile).toBe(prev);
      expect(plan.prevUsed).toBe(196_100);
      expect(plan.prevModel).toBe("anthropic/claude-opus-5-5");
      expect(plan.notice).toContain("/tmp/fm-stacks/discord.md");
      expect(plan.notice).toContain("fm board --stack discord");
    }
  });

  test("rotates firstmate side session with fm tracker handoff notice", () => {
    const dir = makeTempDir("rot-fm-");
    writeSessionUsage(dir, "2026-11-24T10-00-00Z_fm.jsonl", {
      input: 10_000,
      output: 500,
      cacheRead: 220_000,
      cacheWrite: 0,
    });
    const plan = planSessionRotation({
      key: "firstmate",
      sessionDir: dir,
      maxTokens: 180_000,
      explicitFresh: false,
    });
    expect(plan.rotate).toBe(true);
    if (plan.rotate) {
      expect(plan.notice).toContain("firstmate");
      expect(plan.notice).toContain("`fm`");
    }
  });

  test("uses Gemini contextTokens rather than inflated cumulative cacheRead", () => {
    const dir = makeTempDir("rot-gemini-");
    // Cumulative cacheRead is 3.08M, but actual contextTokens is only 119K (< 180K) -> must NOT rotate!
    writeSessionUsage(
      dir,
      "2026-11-24T10-00-00Z_g1.jsonl",
      { input: 150_000, output: 10_000, cacheRead: 3_080_000, cacheWrite: 0, contextTokens: 119_000 },
      "gemini-4-neon",
    );
    const below = planSessionRotation({
      key: "stack-vertex",
      sessionDir: dir,
      maxTokens: 180_000,
      explicitFresh: false,
      stackName: "vertex",
    });
    expect(below).toEqual({ rotate: false, reason: "below-threshold" });
  });

  test("respects disabled, non-router, explicitFresh, skipAutoRotate, and pinned resumeFile guards", () => {
    const dir = makeTempDir("rot-guards-");
    const prev = writeSessionUsage(dir, "2026-11-24T10-00-00Z_s1.jsonl", {
      input: 100,
      output: 100,
      cacheRead: 300_000,
      cacheWrite: 0,
    });
    expect(planSessionRotation({ key: "stack-infra", sessionDir: dir, maxTokens: 0, explicitFresh: false })).toEqual({
      rotate: false,
      reason: "disabled",
    });
    expect(planSessionRotation({ key: "side-12345", sessionDir: dir, maxTokens: 180_000, explicitFresh: false })).toEqual({
      rotate: false,
      reason: "not-router-key",
    });
    expect(planSessionRotation({ key: "stack-infra", sessionDir: dir, maxTokens: 180_000, explicitFresh: true })).toEqual({
      rotate: false,
      reason: "already-fresh",
    });
    expect(
      planSessionRotation({ key: "stack-infra", sessionDir: dir, maxTokens: 180_000, explicitFresh: false, skipAutoRotate: true }),
    ).toEqual({
      rotate: false,
      reason: "continuation-or-restored",
    });
    expect(
      planSessionRotation({ key: "stack-infra", sessionDir: dir, maxTokens: 180_000, explicitFresh: false, resumeFile: prev }),
    ).toEqual({
      rotate: false,
      reason: "pinned-resume",
    });
  });
});

describe("recordSessionRotation", () => {
  test("appends nonsecret JSONL telemetry line", () => {
    const dir = makeTempDir("rot-log-");
    const ok = recordSessionRotation(dir, {
      at: "2026-11-24T20:00:00.000Z",
      key: "stack-infra",
      prevUsed: 240_000,
      maxTokens: 180_000,
      prevModel: "anthropic/claude-opus-5-5",
    });
    expect(ok).toBe(true);
    const lines = readFileSync(join(dir, "session-rotations.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      at: "2026-11-24T20:00:00.000Z",
      key: "stack-infra",
      prevUsed: 240_000,
      maxTokens: 180_000,
      prevModel: "anthropic/claude-opus-5-5",
    });
  });
});

describe("waitSessionFreeOrCancel", () => {
  test("returns false when stopRun cancels during an in-flight session lock", async () => {
    const key = `rot-cancel-${Date.now()}`;
    const chan = `chan-${Date.now()}`;
    let releaseLock!: () => void;
    const held = withSessionLock(
      key,
      () =>
        new Promise<void>((res) => {
          releaseLock = res;
        }),
    );
    await Promise.resolve();
    const waitPromise = waitSessionFreeOrCancel(key, chan);
    await Promise.resolve();
    expect(stopRun(chan)).toBe(true);
    releaseLock();
    await held;
    expect(await waitPromise).toBe(false);
    // Cleanly allows subsequent waits on the same channel
    expect(await waitSessionFreeOrCancel(key, chan)).toBe(true);
  });
});
