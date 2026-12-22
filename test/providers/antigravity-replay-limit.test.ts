import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasAntigravityReplayLimitSession, rollbackPoisonedTurn } from "../../src/core/session-store.ts";
import {
  ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
  detectAntigravityReplayLimitFailure,
  replayLimitRotationNotice,
  runOmp,
  type RunOmpAttemptOutcome,
  type RunResult,
  type RunTarget,
} from "../../src/jobs/omp.ts";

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

const REPLAY_ERR =
  "Antigravity CLI conversation replay is 192428 bytes, above the 150000-byte limit. Compact the conversation or start a new session; the prompt was not sent.";

function makeResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    ok: false,
    timedOut: false,
    idle: false,
    cancelled: false,
    code: 1,
    stdout: "",
    stderrTail: "",
    durationMs: 150,
    model: "antigravity-cli/gemini-4-neon",
    requestedModel: "antigravity-cli/gemini-4-neon",
    fallbackEvents: [],
    startedAt: Date.now(),
    ...overrides,
  };
}

describe("hasAntigravityReplayLimitSession", () => {
  test("returns true when trailing assistant entry failed with Antigravity replay limit (ignoring session_exit)", () => {
    const dir = makeTempDir("ag-replay-ss-");
    const file = join(dir, "session.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity-cli", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: "ok" }] },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity-cli", model: "gemini-4-neon", stopReason: "error", errorMessage: REPLAY_ERR, content: [] },
        }),
        JSON.stringify({ type: "custom", customType: "session_exit" }),
      ].join("\n") + "\n",
    );
    expect(hasAntigravityReplayLimitSession(file)).toBe(true);
  });

  test("returns false after a subsequent clean assistant reply or on unrelated errors", () => {
    const dir = makeTempDir("ag-replay-clean-");
    const recovered = join(dir, "recovered.jsonl");
    writeFileSync(
      recovered,
      [
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "antigravity-cli", model: "gemini-4-neon", stopReason: "error", errorMessage: REPLAY_ERR, content: [] },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "assistant", provider: "anthropic", model: "claude-opus-5-5", stopReason: "stop", content: [{ type: "text", text: "continued" }] },
        }),
      ].join("\n") + "\n",
    );
    expect(hasAntigravityReplayLimitSession(recovered)).toBe(false);

    const otherErr = join(dir, "other.jsonl");
    writeFileSync(
      otherErr,
      `${JSON.stringify({
        type: "message",
        message: { role: "assistant", provider: "antigravity-cli", model: "gemini-4-neon", stopReason: "error", errorMessage: "429 rate limit", content: [] },
      })}\n`,
    );
    expect(hasAntigravityReplayLimitSession(otherErr)).toBe(false);
    expect(hasAntigravityReplayLimitSession(undefined)).toBe(false);
  });
});

describe("detectAntigravityReplayLimitFailure", () => {
  test("parses bytes and limit from lastErrorMessage, stderrTail, or stdout", () => {
    const fromSession = detectAntigravityReplayLimitFailure(makeResult(), REPLAY_ERR, "antigravity-cli/gemini-4-neon");
    expect(fromSession).toEqual({ error: REPLAY_ERR, bytes: 192428, limit: 150000 });

    const fromStdout = detectAntigravityReplayLimitFailure(makeResult({ stdout: `Working...\n${REPLAY_ERR}` }));
    expect(fromStdout?.bytes).toBe(192428);
    expect(fromStdout?.limit).toBe(150000);

    const fromStderr = detectAntigravityReplayLimitFailure(makeResult({ stderrTail: REPLAY_ERR }));
    expect(fromStderr?.bytes).toBe(192428);
  });

  test("ignores successful turns, tool-bearing turns, cancelled/timed-out turns, and non-Antigravity models", () => {
    expect(detectAntigravityReplayLimitFailure(makeResult({ ok: true, stdout: REPLAY_ERR }))).toBeNull();
    expect(detectAntigravityReplayLimitFailure(makeResult({ toolCalls: 1, stderrTail: REPLAY_ERR }))).toBeNull();
    expect(detectAntigravityReplayLimitFailure(makeResult({ cancelled: true, stderrTail: REPLAY_ERR }))).toBeNull();
    expect(detectAntigravityReplayLimitFailure(makeResult({ timedOut: true, stderrTail: REPLAY_ERR }))).toBeNull();
    expect(
      detectAntigravityReplayLimitFailure(
        makeResult({ model: "anthropic/claude-opus-5-5", requestedModel: "anthropic/claude-opus-5-5", stderrTail: REPLAY_ERR }),
      ),
    ).toBeNull();
  });
});

describe("replayLimitRotationNotice", () => {
  test("formats stack, firstmate, and generic notices", () => {
    const stackNotice = replayLimitRotationNotice("stack-machines", { bytes: 192428, limit: 150000 });
    expect(stackNotice).toContain("stack-machines");
    expect(stackNotice).toContain("150000-byte");
    expect(stackNotice).toContain("192428 bytes");
    expect(stackNotice).toContain("~/.local/state/fm-stacks/machines.md");
    expect(stackNotice).toContain("fm board --stack machines");

    const fmNotice = replayLimitRotationNotice("firstmate", { bytes: 210000, limit: 150000 });
    expect(fmNotice).toContain("`fm`");

    const genericNotice = replayLimitRotationNotice("1450000000369098752", {});
    expect(genericNotice).toContain("150000-byte");
    expect(genericNotice).toContain("Prior session log is kept in session history.");
  });
});

describe("runOmp Antigravity replay-limit auto-rotation", () => {
  test("rolls back failed turn and retries once on a fresh session with handoff notice", async () => {
    const dir = makeTempDir("ag-replay-run-");
    const sessionFile = join(dir, "2026-12-10_old.jsonl");
    const goodPrefix = `${JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "prior" }] } })}\n`;
    const badSuffix = `${JSON.stringify({ type: "message", message: { role: "assistant", stopReason: "error", errorMessage: REPLAY_ERR, content: [] } })}\n`;
    writeFileSync(sessionFile, goodPrefix + badSuffix);
    const startOffset = Buffer.byteLength(goodPrefix, "utf8");
    const endSize = Buffer.byteLength(goodPrefix + badSuffix, "utf8");

    const calls: { prompt: string; target: RunTarget }[] = [];
    const res = await runOmp(
      "stack-machines",
      dir,
      "Check rig status",
      { channelId: "1450000000369098752", model: "antigravity-cli/gemini-4-neon" },
      {
        runAttempt: async (_key, _cwd, prompt, target): Promise<RunOmpAttemptOutcome> => {
          calls.push({ prompt, target });
          if (calls.length === 1) {
            return {
              result: makeResult({
                stdout: `Working...\n${REPLAY_ERR}`,
                durationMs: 1700,
                sessionFile,
                startOffset,
              }),
              lastErrorMessage: REPLAY_ERR,
              lastErrorModel: "antigravity-cli/gemini-4-neon",
              sessionEndSize: endSize,
            };
          }
          return {
            result: makeResult({
              ok: true,
              code: 0,
              stdout: "Rig status is healthy.",
              durationMs: 2300,
              sessionFile: join(dir, "2026-12-13_new.jsonl"),
              startOffset: 0,
            }),
          };
        },
        rollbackSession: (opts) => rollbackPoisonedTurn({ ...opts, sessionDir: dir }),
      },
    );

    expect(calls).toHaveLength(2);
    expect(calls[0]!.target.fresh).toBeUndefined();
    expect(calls[1]!.target.fresh).toBe(true);
    expect(calls[1]!.target.resumeFile).toBeUndefined();
    expect(calls[1]!.prompt).toContain("Session auto-rotated");
    expect(calls[1]!.prompt).toContain("~/.local/state/fm-stacks/machines.md");
    expect(calls[1]!.prompt).toContain("Check rig status");
    expect(readFileSync(sessionFile, "utf8")).toBe(goodPrefix);
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe("Rig status is healthy.");
    expect(res.durationMs).toBe(4000);
    expect(res.antigravityReplayLimitRotated).toEqual({
      bytes: 192428,
      limit: 150000,
      prevFile: sessionFile,
    });
  });

  test("does not retry when already fresh, proactively rotated, or pinned to resumeFile, and merges replay error into stderrTail", async () => {
    for (const [target, effectiveFresh] of [
      [{ channelId: "c1", fresh: true }, false],
      [{ channelId: "c2", resumeFile: "/tmp/pinned.jsonl" }, false],
      [{ channelId: "c3" }, true],
    ] as [RunTarget, boolean][]) {
      let attempts = 0;
      const res = await runOmp(
        "stack-machines",
        "/tmp",
        "huge prompt",
        target,
        {
          runAttempt: async () => {
            attempts += 1;
            return {
              result: makeResult({ stdout: `Working...\n${REPLAY_ERR}`, stderrTail: "" }),
              lastErrorMessage: REPLAY_ERR,
              lastErrorModel: "antigravity-cli/gemini-4-neon",
              ...(effectiveFresh ? { effectiveFresh: true } : {}),
            };
          },
          rollbackSession: () => "skipped",
        },
      );
      expect(attempts).toBe(1);
      expect(res.ok).toBe(false);
      expect(res.stderrTail).toContain("150000-byte limit");
      expect(res.antigravityReplayLimitRotated).toBeUndefined();
    }
  });

  test("composes with Antigravity disabled-account fallback if the rotated fresh session hits a ToS error", async () => {
    const calls: RunTarget[] = [];
    const res = await runOmp(
      "stack-machines",
      "/tmp",
      "Check rig",
      { channelId: "1450000000369098752", model: "antigravity-cli/gemini-4-neon" },
      {
        runAttempt: async (_k, _c, _p, target): Promise<RunOmpAttemptOutcome> => {
          calls.push(target);
          if (calls.length === 1) {
            return {
              result: makeResult({ durationMs: 100, stderrTail: REPLAY_ERR }),
              lastErrorMessage: REPLAY_ERR,
              lastErrorModel: "antigravity-cli/gemini-4-neon",
            };
          }
          if (calls.length === 2) {
            return {
              result: makeResult({
                durationMs: 200,
                stderrTail: "This service has been disabled in this account for violation of Terms of Service",
              }),
              lastErrorMessage: "This service has been disabled in this account for violation of Terms of Service",
              lastErrorModel: "antigravity-cli/gemini-4-neon",
            };
          }
          return {
            result: makeResult({
              ok: true,
              code: 0,
              stdout: "Recovered via Anthropic",
              model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
              durationMs: 300,
            }),
          };
        },
        rollbackSession: () => "skipped",
        checkAnthropicQuota: async () => true,
      },
    );

    expect(calls).toHaveLength(3);
    expect(calls[1]!.fresh).toBe(true);
    expect(calls[2]!.model).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(calls[2]!.fresh).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.durationMs).toBe(600);
    expect(res.antigravityReplayLimitRotated?.bytes).toBe(192428);
    expect(res.antigravityDisabledFallback?.to).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
  });
});
