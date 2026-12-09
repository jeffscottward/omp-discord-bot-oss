import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  hasPoisonedAntigravityTosSession,
  isAntigravityProviderOrModel,
  isAntigravityStandaloneTosNotice,
  observeTurnFromOffset,
  rollbackPoisonedTurn,
  TurnStreamObserver,
} from "../../src/core/session-store.ts";
import {
  ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
  detectAntigravityDisabledFailure,
  isAntigravityDisabledError,
  isAntigravityModel,
  resetSession,
  runOmp,
  sessionDir,
  stopRun,
  type RunOmpAttemptOutcome,
  type RunResult,
  type RunTarget,
} from "../../src/jobs/omp.ts";
import { checkAnthropicQuotaAvailable, hasUsableAnthropicQuota, type UsageJson } from "../../src/providers/usage.ts";

function makeResult(overrides: Partial<RunResult> = {}): RunResult {
  return {
    ok: false,
    timedOut: false,
    idle: false,
    cancelled: false,
    code: 1,
    stdout: "",
    stderrTail: "",
    durationMs: 120,
    model: "antigravity-cli/gemini-4-neon",
    requestedModel: "antigravity-cli/gemini-4-neon",
    fallbackEvents: [],
    startedAt: Date.now(),
    ...overrides,
  };
}

describe("Antigravity disabled-account / ToS error matcher", () => {
  test("recognizes Antigravity models and providers", () => {
    expect(isAntigravityModel("antigravity-cli/gemini-4-neon")).toBe(true);
    expect(isAntigravityModel("antigravity-cli/gemini-4-neon:xhigh")).toBe(true);
    expect(isAntigravityModel("antigravity-cli/claude-opus-5-5")).toBe(true);
    expect(isAntigravityModel("google-antigravity/gemini-4-neon")).toBe(true);
    expect(isAntigravityModel("antigravity-cli")).toBe(true);
    expect(isAntigravityModel("anthropic/claude-opus-5-5")).toBe(false);
    expect(isAntigravityModel("venice/zai-org-glm-5-2")).toBe(false);
    expect(isAntigravityModel(undefined)).toBe(false);
    expect(isAntigravityModel("")).toBe(false);
  });

  test("matches disabled-account and Terms-of-Service errors on Antigravity models", () => {
    const errors = [
      "This service has been disabled in this account for violation of Terms of Service",
      '403 {"error":{"code":403,"message":"This service has been disabled in this account for violation of Terms of Service"}}',
      "Error: account temporarily disabled",
      "Your Google account has been temporarily disabled.",
      "Request denied due to violation of Terms of Service.",
    ];
    for (const err of errors) {
      expect(isAntigravityDisabledError(err, "antigravity-cli/gemini-4-neon")).toBe(true);
      expect(isAntigravityDisabledError(err, "antigravity-cli/claude-opus-5-5")).toBe(true);
      expect(isAntigravityDisabledError(err, "google-antigravity/gemini-4-neon")).toBe(true);
    }
  });

  test("rejects non-Antigravity models and unrelated errors", () => {
    const tosErr = "This service has been disabled in this account for violation of Terms of Service";
    expect(isAntigravityDisabledError(tosErr, "anthropic/claude-opus-5-5")).toBe(false);
    expect(isAntigravityDisabledError(tosErr, "venice/zai-org-glm-5-2")).toBe(false);
    expect(isAntigravityDisabledError(tosErr, undefined)).toBe(false);
    expect(isAntigravityDisabledError(tosErr, null)).toBe(false);
    expect(
      isAntigravityDisabledError(
        "Refusal (reasoning_extraction): This request was blocked as it seems to violate Anthropic's Terms of Service restrictions",
        "anthropic/claude-opus-5-5",
      ),
    ).toBe(false);

    for (const other of [
      "",
      "   ",
      "Antigravity CLI requires sign-in. Run /login antigravity-cli.",
      "429 rate limit exceeded",
      "503 Service Unavailable",
      "invalid_grant: token expired",
    ]) {
      expect(isAntigravityDisabledError(other, "antigravity-cli/gemini-4-neon")).toBe(false);
    }
  });
});

describe("hasUsableAnthropicQuota", () => {
  test("returns true when at least one Anthropic account is usable for Opus 5.5", () => {
    const usage: UsageJson = {
      reports: [
        {
          provider: "anthropic",
          limits: [
            { label: "Claude 5 Hour", status: "exhausted", amount: { usedFraction: 1 } },
            { label: "Claude 7 Day", status: "ok", amount: { usedFraction: 0.4 } },
          ],
        },
        {
          provider: "anthropic",
          limits: [
            { label: "Claude 5 Hour", status: "ok", amount: { usedFraction: 0.25 } },
            { label: "Claude 7 Day (Fable)", status: "exhausted", amount: { usedFraction: 1 } },
          ],
        },
      ],
    };
    expect(hasUsableAnthropicQuota(usage, "anthropic/claude-opus-5-5")).toBe(true);
    expect(hasUsableAnthropicQuota(usage, "anthropic/claude-fable-5-2")).toBe(false);
  });

  test("matches Python quota parity: status ok with usedFraction 1 still counts usable until status exhausted or limitReached", () => {
    expect(
      hasUsableAnthropicQuota({
        reports: [
          {
            provider: "anthropic",
            limits: [{ label: "Claude 5 Hour", status: "ok", amount: { usedFraction: 1 } }],
          },
        ],
      }),
    ).toBe(true);
  });

  test("checkAnthropicQuotaAvailable returns false on missing binary or invalid JSON", async () => {
    expect(await checkAnthropicQuotaAvailable("/nonexistent/omp-bin-xyz")).toBe(false);
    expect(await checkAnthropicQuotaAvailable("/bin/echo")).toBe(false);
  });

  test("returns false when all Anthropic accounts are exhausted, limitReached, or missing", () => {
    expect(hasUsableAnthropicQuota({ reports: [] })).toBe(false);
    expect(hasUsableAnthropicQuota(null)).toBe(false);
    expect(
      hasUsableAnthropicQuota({
        reports: [
          {
            provider: "anthropic",
            metadata: { limitReached: true },
            limits: [{ label: "Claude 5 Hour", status: "ok", amount: { usedFraction: 0.5 } }],
          },
          {
            provider: "anthropic",
            limits: [{ label: "Claude 5 Hour", status: "exhausted", amount: { usedFraction: 1 } }],
          },
        ],
      }),
    ).toBe(false);
  });
});

describe("session-store trailing error observation", () => {
  test("captures trailing assistant errorMessage and clears it after a subsequent success", () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-disabled-ss-"));
    try {
      const f1 = join(dir, "err.jsonl");
      writeFileSync(
        f1,
        `${JSON.stringify({
          type: "message",
          timestamp: "2026-12-03T01:00:00.000Z",
          message: {
            role: "assistant",
            provider: "antigravity-cli",
            model: "gemini-4-neon",
            stopReason: "error",
            errorMessage: "403 This service has been disabled in this account for violation of Terms of Service",
            content: [],
          },
        })}\n`,
      );
      const obs1 = observeTurnFromOffset(f1, 0, { model: "antigravity-cli/gemini-4-neon" });
      expect(obs1.lastErrorMessage).toContain("disabled in this account");
      expect(obs1.lastErrorModel).toBe("antigravity-cli/gemini-4-neon");

      const f2 = join(dir, "recovered.jsonl");
      writeFileSync(
        f2,
        [
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-03T01:00:00.000Z",
            message: {
              role: "assistant",
              provider: "antigravity-cli",
              model: "gemini-4-neon",
              stopReason: "error",
              errorMessage: "account temporarily disabled",
              content: [],
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-03T01:00:05.000Z",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-opus-5-5",
              stopReason: "stop",
              content: [{ type: "text", text: "done" }],
            },
          }),
        ].join("\n") + "\n",
      );
      const obs2 = observeTurnFromOffset(f2, 0, { model: "antigravity-cli/gemini-4-neon" });
      expect(obs2.lastErrorMessage).toBeUndefined();
      expect(obs2.lastErrorModel).toBeUndefined();

      // Consecutive errors: second error without errorMessage must clear previous errorMessage (no cross-attribution)
      const f3 = join(dir, "consecutive-err.jsonl");
      writeFileSync(
        f3,
        [
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-03T01:00:00.000Z",
            message: {
              role: "assistant",
              provider: "anthropic",
              model: "claude-opus-5-5",
              stopReason: "error",
              errorMessage: "violation of Terms of Service",
              content: [],
            },
          }),
          JSON.stringify({
            type: "message",
            timestamp: "2026-12-03T01:00:05.000Z",
            message: {
              role: "assistant",
              provider: "antigravity-cli",
              model: "gemini-4-neon",
              stopReason: "aborted",
              content: [],
            },
          }),
        ].join("\n") + "\n",
      );
      const obs3 = observeTurnFromOffset(f3, 0, { model: "antigravity-cli/gemini-4-neon" });
      expect(obs3.lastErrorMessage).toBeUndefined();
      expect(obs3.lastErrorModel).toBe("antigravity-cli/gemini-4-neon");

      // TurnStreamObserver resets lastErrorMessage/lastErrorModel on file truncation
      const f4 = join(dir, "trunc.jsonl");
      writeFileSync(
        f4,
        JSON.stringify({
          type: "message",
          timestamp: "2026-12-03T01:00:00.000Z",
          message: {
            role: "assistant",
            provider: "antigravity-cli",
            model: "gemini-4-neon",
            stopReason: "error",
            errorMessage: "account temporarily disabled",
            content: [],
          },
        }) + "\n",
      );
      const tailer = new TurnStreamObserver(f4, 0, { model: "antigravity-cli/gemini-4-neon" });
      expect(tailer.poll().lastErrorMessage).toBe("account temporarily disabled");
      writeFileSync(f4, "");
      const afterTrunc = tailer.poll();
      expect(afterTrunc.truncated).toBe(true);
      expect(afterTrunc.lastErrorMessage).toBeUndefined();
      expect(afterTrunc.lastErrorModel).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runOmp automatic fallback to anthropic/claude-opus-5-5", () => {
  test("switches to anthropic/claude-opus-5-5 and retries when stderr shows Antigravity ToS disabled error and Anthropic has quota", async () => {
    const calls: RunTarget[] = [];
    const checkedModels: string[] = [];
    const res = await runOmp(
      "ch-1",
      "/tmp",
      "fix bug",
      { channelId: "c-ag-1", model: "antigravity-cli/gemini-4-neon" },
      {
        checkAnthropicQuota: async (m) => {
          checkedModels.push(m);
          return true;
        },
        runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
          calls.push(t);
          if (calls.length === 1) {
            return {
              result: makeResult({
                stderrTail: "403 This service has been disabled in this account for violation of Terms of Service",
                durationMs: 100,
              }),
            };
          }
          return {
            result: makeResult({
              ok: true,
              code: 0,
              stdout: "fixed cleanly on Opus 5.5",
              stderrTail: "",
              durationMs: 250,
              model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
              observedModel: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
              requestedModel: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            }),
          };
        },
      },
    );

    expect(checkedModels).toEqual([ANTIGRAVITY_DISABLED_FALLBACK_MODEL]);
    expect(calls.map((c) => c.model)).toEqual(["antigravity-cli/gemini-4-neon", ANTIGRAVITY_DISABLED_FALLBACK_MODEL]);
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe("fixed cleanly on Opus 5.5");
    expect(res.model).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(res.durationMs).toBe(350);
    expect(res.antigravityDisabledFallback?.from).toBe("antigravity-cli/gemini-4-neon");
    expect(res.antigravityDisabledFallback?.to).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(res.fallbackEvents?.[0]).toMatchObject({
      from: "antigravity-cli/gemini-4-neon",
      to: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
      reason: "error-fallback",
    });
  });

  test("triggers fallback when session JSONL ends with 'account temporarily disabled' even if exit code was 0 with empty stdout", async () => {
    const calls: RunTarget[] = [];
    const res = await runOmp(
      "ch-2",
      "/tmp",
      "hello",
      { channelId: "c-ag-2", model: "antigravity-cli/gemini-4-neon" },
      {
        checkAnthropicQuota: async () => true,
        runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
          calls.push(t);
          if (calls.length === 1) {
            return {
              result: makeResult({ ok: true, code: 0, stdout: "", stderrTail: "" }),
              lastErrorMessage: "Error: account temporarily disabled",
              lastErrorModel: "antigravity-cli/gemini-4-neon",
            };
          }
          return {
            result: makeResult({
              ok: true,
              code: 0,
              stdout: "hello from Claude",
              model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
              observedModel: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            }),
          };
        },
      },
    );

    expect(calls.length).toBe(2);
    expect(calls[1]!.model).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe("hello from Claude");
  });

  test("does NOT switch when Anthropic quota is unavailable", async () => {
    const calls: RunTarget[] = [];
    const res = await runOmp(
      "ch-3",
      "/tmp",
      "hello",
      { channelId: "c-ag-3", model: "antigravity-cli/gemini-4-neon" },
      {
        checkAnthropicQuota: async () => false,
        runAttempt: async (_k, _cwd, _p, t): Promise<RunOmpAttemptOutcome> => {
          calls.push(t);
          return {
            result: makeResult({
              stderrTail: "This service has been disabled in this account for violation of Terms of Service",
            }),
          };
        },
      },
    );

    expect(calls.length).toBe(1);
    expect(res.ok).toBe(false);
    expect(res.antigravityDisabledFallback).toBeUndefined();
  });

  test("does NOT check quota or retry for non-Antigravity models, cancelled runs, or timed-out runs", async () => {
    let quotaCalls = 0;
    const res1 = await runOmp(
      "ch-4",
      "/tmp",
      "hello",
      { channelId: "c-ag-4", model: "anthropic/claude-opus-5-5" },
      {
        checkAnthropicQuota: async () => {
          quotaCalls++;
          return true;
        },
        runAttempt: async () => ({
          result: makeResult({
            model: "anthropic/claude-opus-5-5",
            requestedModel: "anthropic/claude-opus-5-5",
            stderrTail: "violation of Terms of Service",
          }),
        }),
      },
    );
    expect(res1.ok).toBe(false);
    expect(quotaCalls).toBe(0);

    expect(
      detectAntigravityDisabledFailure(
        makeResult({ cancelled: true, stderrTail: "account temporarily disabled" }),
      ),
    ).toBeNull();
    expect(
      detectAntigravityDisabledFailure(
        makeResult({ timedOut: true, stderrTail: "account temporarily disabled" }),
      ),
    ).toBeNull();
  });

  test("respects user cancellation during Anthropic quota check", async () => {
    let attempts = 0;
    const ch = "c-ag-cancel";
    const res = await runOmp(
      "ch-5",
      "/tmp",
      "hello",
      { channelId: ch, model: "antigravity-cli/gemini-4-neon" },
      {
        checkAnthropicQuota: async () => {
          stopRun(ch);
          return true;
        },
        runAttempt: async () => {
          attempts++;
          return {
            result: makeResult({ stderrTail: "account temporarily disabled" }),
          };
        },
      },
    );
    expect(attempts).toBe(1);
    expect(res.cancelled).toBe(true);
    expect(res.ok).toBe(false);
  });

  test("preserves chronological fallbackEvents ordering, propagates abort signal and retry failures, and avoids stdout false positives", async () => {
    expect(
      detectAntigravityDisabledFailure(
        makeResult({
          stdout: "code snippet mentioning temporarily disabled",
          stderrTail: "503 Service Unavailable",
        }),
      ),
    ).toBeNull();

    let sawSignal: AbortSignal | undefined;
    let call = 0;
    const res = await runOmp(
      "ch-6",
      "/tmp",
      "hello",
      { channelId: "c-ag-chrono", model: "antigravity-cli/gemini-4-neon" },
      {
        checkAnthropicQuota: async (_m, signal) => {
          sawSignal = signal;
          return true;
        },
        runAttempt: async () => {
          call++;
          if (call === 1) {
            return {
              result: makeResult({
                stderrTail: "account temporarily disabled",
                fallbackEvents: [{ from: "antigravity-cli/gemini-4-neon", to: "antigravity-cli/claude-opus-5-5", reason: "model-switch", at: 1 }],
              }),
            };
          }
          return {
            result: makeResult({
              ok: false,
              code: 1,
              stderrTail: "529 overloaded",
              model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
              fallbackEvents: [{ from: ANTIGRAVITY_DISABLED_FALLBACK_MODEL, to: "anthropic/claude-sonnet-5-5", reason: "error-fallback", at: 3 }],
            }),
          };
        },
      },
    );
    expect(sawSignal).toBeDefined();
    expect(res.ok).toBe(false);
    expect(res.stderrTail).toBe("529 overloaded");
    expect(res.fallbackEvents?.map((e) => e.reason)).toEqual(["model-switch", "error-fallback", "error-fallback"]);
    expect(res.fallbackEvents?.[1]?.to).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
  });
});

describe("Exit-0 standalone Antigravity ToS detection and session poisoning protection (card ux-audit-d)", () => {
  const TOS_BANNER =
    "\n⚠ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.\n";

  test("isAntigravityStandaloneTosNotice matches exact banner only and rejects prose", () => {
    expect(isAntigravityStandaloneTosNotice(TOS_BANNER)).toBe(true);
    expect(
      isAntigravityStandaloneTosNotice(
        "⚠️ This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
      ),
    ).toBe(true);
    expect(
      isAntigravityStandaloneTosNotice(
        "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.",
      ),
    ).toBe(true);
    expect(isAntigravityStandaloneTosNotice("Users saw: " + TOS_BANNER.trim())).toBe(false);
    expect(isAntigravityStandaloneTosNotice(TOS_BANNER.trim() + " Extra explanation.")).toBe(false);
    expect(isAntigravityStandaloneTosNotice("account temporarily disabled")).toBe(false);
    expect(isAntigravityStandaloneTosNotice("")).toBe(false);
  });

  test("isAntigravityProviderOrModel recognizes antigravity-acp api alongside providers", () => {
    expect(isAntigravityProviderOrModel(undefined, "gemini-4-neon", "antigravity-acp")).toBe(true);
    expect(isAntigravityProviderOrModel("antigravity-cli", "gemini-4-neon")).toBe(true);
    expect(isAntigravityProviderOrModel(undefined, "google-antigravity/gemini-4-neon:low")).toBe(true);
    expect(isAntigravityProviderOrModel("anthropic", "claude-opus-5-5", "anthropic-messages")).toBe(false);
    expect(isAntigravityProviderOrModel(undefined, undefined, undefined)).toBe(false);
  });

  test("detectAntigravityDisabledFailure catches exit-0 standalone ToS stdout and rejects prose or tool-using turns", () => {
    const detected = detectAntigravityDisabledFailure(
      makeResult({ ok: true, code: 0, stdout: TOS_BANNER, toolCalls: 0 }),
    );
    expect(detected).toContain("violation of Terms of Service");

    // Zero false positives on prose mentioning the banner
    expect(
      detectAntigravityDisabledFailure(
        makeResult({ ok: true, code: 0, stdout: "Here is why you saw: " + TOS_BANNER.trim(), toolCalls: 0 }),
      ),
    ).toBeNull();

    // Never retry exit-0 turns that already ran tools
    expect(
      detectAntigravityDisabledFailure(
        makeResult({ ok: true, code: 0, stdout: TOS_BANNER, toolCalls: 1 }),
      ),
    ).toBeNull();

    // Session-level standalone ToS caught when stdout is empty, cleared when clean stdout exists
    expect(
      detectAntigravityDisabledFailure(
        makeResult({ ok: true, code: 0, stdout: "", toolCalls: 0, model: undefined, requestedModel: undefined }),
        undefined,
        undefined,
        TOS_BANNER.trim(),
        "antigravity-cli/gemini-4-neon",
      ),
    ).toContain("violation of Terms of Service");
    expect(
      detectAntigravityDisabledFailure(
        makeResult({ ok: true, code: 0, stdout: "Clean final answer", toolCalls: 0 }),
        undefined,
        undefined,
        TOS_BANNER.trim(),
        "antigravity-cli/gemini-4-neon",
      ),
    ).toBeNull();
  });

  test("observeTurnFromOffset and TurnStreamObserver track, clear, and truncation-reset standalone ToS", () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-tos-obs-"));
    try {
      const f = join(dir, "session.jsonl");
      const tosLine = JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          api: "antigravity-acp",
          model: "gemini-4-neon",
          stopReason: "stop",
          content: [{ type: "text", text: TOS_BANNER }],
        },
      });
      const pinLine = JSON.stringify({ type: "credential_pin", provider: "antigravity-cli", hash: "abc" });
      const exitLine = JSON.stringify({ type: "custom", customType: "session_exit", data: { reason: "dispose", kind: "normal" } });
      writeFileSync(f, tosLine + "\n" + pinLine + "\n" + exitLine + "\n");

      const obs1 = observeTurnFromOffset(f, 0);
      expect(obs1.lastStandaloneTosMessage).toContain("violation of Terms of Service");
      expect(obs1.lastStandaloneTosModel).toBe("antigravity-cli/gemini-4-neon");
      expect(hasPoisonedAntigravityTosSession(f)).toBe(true);

      // Stream observer picks it up, then resets it when file is truncated/replaced with a clean turn
      const stream = new TurnStreamObserver(f, 0);
      expect(stream.poll().lastStandaloneTosMessage).toContain("violation of Terms of Service");

      const cleanLine = JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-5",
          stopReason: "stop",
          content: [{ type: "text", text: "Recovered cleanly." }],
        },
      });
      // Appending a clean reply clears trailing standalone ToS and marks session healthy
      writeFileSync(f, tosLine + "\n" + pinLine + "\n" + cleanLine + "\n");
      const obs2 = observeTurnFromOffset(f, 0);
      expect(obs2.lastStandaloneTosMessage).toBeUndefined();
      expect(hasPoisonedAntigravityTosSession(f)).toBe(false);

      // Truncating to shorter clean file resets TurnStreamObserver ToS state
      writeFileSync(f, cleanLine + "\n");
      const polled = stream.poll();
      expect(polled.truncated).toBe(true);
      expect(polled.lastStandaloneTosMessage).toBeUndefined();

      // Messages with tool_use or non-text/thinking blocks are never treated as standalone ToS
      const toolUseLine = JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          api: "antigravity-acp",
          model: "gemini-4-neon",
          stopReason: "stop",
          content: [
            { type: "text", text: TOS_BANNER },
            { type: "tool_use", name: "bash" },
          ],
        },
      });
      writeFileSync(f, toolUseLine + "\n");
      expect(observeTurnFromOffset(f, 0).lastStandaloneTosMessage).toBeUndefined();
      expect(hasPoisonedAntigravityTosSession(f)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rollbackPoisonedTurn safely truncates existing sessions, unlinks new sessions, and fails closed on unsafe inputs", () => {
    const root = mkdtempSync(join(tmpdir(), "ag-tos-rb-"));
    try {
      const sDir = join(root, "chan");
      const siblingDir = join(root, "chan2");
      mkdirSync(sDir);
      mkdirSync(siblingDir);

      // 1. Truncate existing session at startOffset > 0
      const existing = join(sDir, "a.jsonl");
      const prior = JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }) + "\n";
      const poisoned =
        JSON.stringify({
          type: "message",
          message: { role: "assistant", api: "antigravity-acp", model: "gemini-4-neon", stopReason: "stop", content: [{ type: "text", text: TOS_BANNER }] },
        }) +
        "\n" +
        JSON.stringify({ type: "credential_pin", provider: "antigravity-cli", hash: "bad" }) +
        "\n";
      writeFileSync(existing, prior + poisoned);
      const priorBytes = Buffer.byteLength(prior);
      const totalBytes = Buffer.byteLength(prior + poisoned);

      // Concurrent write guard (expectedSize mismatch) skips
      expect(rollbackPoisonedTurn({ sessionFile: existing, sessionDir: sDir, startOffset: priorBytes, expectedSize: totalBytes - 1 })).toBe("skipped");
      // Mid-line startOffset skips
      expect(rollbackPoisonedTurn({ sessionFile: existing, sessionDir: sDir, startOffset: priorBytes - 2 })).toBe("skipped");
      // Exact match truncates cleanly back to prior
      expect(rollbackPoisonedTurn({ sessionFile: existing, sessionDir: sDir, startOffset: priorBytes, expectedSize: totalBytes })).toBe("truncated");
      expect(readFileSync(existing, "utf8")).toBe(prior);

      // 2. Unlink newly-created session at startOffset === 0
      const created = join(sDir, "new.jsonl");
      writeFileSync(created, poisoned);
      const createdSize = Buffer.byteLength(poisoned);
      // Never unlink when resumeFile is set
      expect(rollbackPoisonedTurn({ sessionFile: created, sessionDir: sDir, startOffset: 0, resumeFile: created })).toBe("skipped");
      expect(existsSync(created)).toBe(true);
      // Never treat undefined or negative startOffset as 0
      expect(rollbackPoisonedTurn({ sessionFile: created, sessionDir: sDir, startOffset: undefined })).toBe("skipped");
      expect(rollbackPoisonedTurn({ sessionFile: created, sessionDir: sDir, startOffset: -1 })).toBe("skipped");
      expect(rollbackPoisonedTurn({ sessionFile: created, sessionDir: sDir, startOffset: 0, expectedSize: createdSize })).toBe("unlinked");
      expect(existsSync(created)).toBe(false);

      // 3. Reject sibling-prefix escape and symlink escape
      const siblingFile = join(siblingDir, "sib.jsonl");
      writeFileSync(siblingFile, poisoned);
      expect(rollbackPoisonedTurn({ sessionFile: siblingFile, sessionDir: sDir, startOffset: 0 })).toBe("skipped");
      expect(existsSync(siblingFile)).toBe(true);

      const linkPath = join(sDir, "escape.jsonl");
      symlinkSync(siblingFile, linkPath);
      expect(rollbackPoisonedTurn({ sessionFile: linkPath, sessionDir: sDir, startOffset: 0 })).toBe("skipped");
      expect(existsSync(siblingFile)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("runOmp rolls back exit-0 standalone ToS turn before Anthropic retry and fails closed when Anthropic quota is exhausted", async () => {
    const events: string[] = [];
    const retryTargets: RunTarget[] = [];
    const res = await runOmp(
      "ch-tos-exit0",
      "/tmp",
      "hello",
      { channelId: "c-tos-exit0", model: "antigravity-cli/gemini-4-neon" },
      {
        rollbackSession: (opts) => {
          events.push("rollback:" + opts.startOffset);
          return "truncated";
        },
        checkAnthropicQuota: async () => {
          events.push("quota");
          return true;
        },
        runAttempt: async (_k, _c, _p, t): Promise<RunOmpAttemptOutcome> => {
          retryTargets.push(t);
          if (retryTargets.length === 1) {
            return {
              result: makeResult({
                ok: true,
                code: 0,
                stdout: TOS_BANNER,
                toolCalls: 0,
                sessionFile: "/tmp/fake.jsonl",
                startOffset: 128,
              }),
              lastStandaloneTosMessage: TOS_BANNER.trim(),
              lastStandaloneTosModel: "antigravity-cli/gemini-4-neon",
              sessionEndSize: 400,
            };
          }
          return {
            result: makeResult({
              ok: true,
              code: 0,
              stdout: "Anthropic succeeded cleanly.",
              model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
            }),
          };
        },
      },
    );
    expect(events).toEqual(["rollback:128", "quota"]);
    expect(retryTargets.length).toBe(2);
    expect(retryTargets[1]?.model).toBe(ANTIGRAVITY_DISABLED_FALLBACK_MODEL);
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe("Anthropic succeeded cleanly.");

    // When Anthropic quota is 0: rollback STILL runs and exit-0 ToS returns ok=false, empty stdout, no unlinked sessionFile
    const noQuotaEvents: string[] = [];
    const noQuotaRes = await runOmp(
      "ch-tos-noq",
      "/tmp",
      "hello",
      { channelId: "c-tos-noq", model: "antigravity-cli/gemini-4-neon" },
      {
        rollbackSession: () => {
          noQuotaEvents.push("unlinked");
          return "unlinked";
        },
        checkAnthropicQuota: async () => false,
        runAttempt: async (): Promise<RunOmpAttemptOutcome> => ({
          result: makeResult({
            ok: true,
            code: 0,
            stdout: TOS_BANNER,
            toolCalls: 0,
            sessionFile: "/tmp/new-poison.jsonl",
            startOffset: 0,
          }),
        }),
      },
    );
    expect(noQuotaEvents).toEqual(["unlinked"]);
    expect(noQuotaRes.ok).toBe(false);
    expect(noQuotaRes.stdout).toBe("");
    expect(noQuotaRes.stderrTail).toContain("violation of Terms of Service");
    expect(noQuotaRes.sessionFile).toBeUndefined();
  });

  test("runOmp falls back to fresh: true on Anthropic retry if rollback was skipped on a still-poisoned session", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ag-tos-skip-"));
    try {
      const poisonedFile = join(dir, "still-poisoned.jsonl");
      writeFileSync(
        poisonedFile,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            api: "antigravity-acp",
            model: "gemini-4-neon",
            stopReason: "stop",
            content: [{ type: "text", text: TOS_BANNER }],
          },
        }) + "\n",
      );
      const targets: RunTarget[] = [];
      const res = await runOmp(
        "ch-tos-skip",
        "/tmp",
        "hello",
        { channelId: "c-tos-skip", model: "antigravity-cli/gemini-4-neon", resumeFile: poisonedFile },
        {
          rollbackSession: () => "skipped",
          checkAnthropicQuota: async () => true,
          runAttempt: async (_k, _c, _p, t): Promise<RunOmpAttemptOutcome> => {
            targets.push(t);
            if (targets.length === 1) {
              return {
                result: makeResult({
                  ok: true,
                  code: 0,
                  stdout: TOS_BANNER,
                  toolCalls: 0,
                  sessionFile: poisonedFile,
                  startOffset: 0,
                }),
              };
            }
            return {
              result: makeResult({
                ok: true,
                code: 0,
                stdout: "Fresh retry worked.",
                model: ANTIGRAVITY_DISABLED_FALLBACK_MODEL,
              }),
            };
          },
        },
      );
      expect(res.ok).toBe(true);
      expect(targets.length).toBe(2);
      expect(targets[1]?.fresh).toBe(true);
      expect(targets[1]?.resumeFile).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles bare-model antigravity-acp error turns, !quotaOk stderr preservation, symlinked parents, startOffset=0 size guard, and same-ms resetSession", async () => {
    const root = mkdtempSync(join(tmpdir(), "ag-tos-edge-"));
    try {
      // 1. stopReason=error + api=antigravity-acp + bare model + standalone ToS body -> observeTurnFromOffset -> detectAntigravityDisabledFailure
      const f = join(root, "err-bare.jsonl");
      writeFileSync(
        f,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            api: "antigravity-acp",
            model: "gemini-4-neon",
            stopReason: "error",
            errorMessage: "request failed",
            content: [{ type: "text", text: TOS_BANNER }],
          },
        }) + "\n",
      );
      const obs = observeTurnFromOffset(f, 0);
      expect(obs.lastErrorModel).toBe("antigravity-cli/gemini-4-neon");
      expect(obs.lastStandaloneTosModel).toBe("antigravity-cli/gemini-4-neon");
      expect(
        detectAntigravityDisabledFailure(
          makeResult({ ok: false, code: 1, model: undefined, requestedModel: undefined }),
          obs.lastErrorMessage,
          obs.lastErrorModel,
          obs.lastStandaloneTosMessage,
          obs.lastStandaloneTosModel,
        ),
      ).toContain("violation of Terms of Service");

      // Non-object content element fails closed
      const badContent = join(root, "bad-content.jsonl");
      writeFileSync(
        badContent,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            api: "antigravity-acp",
            model: "gemini-4-neon",
            stopReason: "stop",
            content: ["not-an-object", { type: "text", text: TOS_BANNER }],
          },
        }) + "\n",
      );
      expect(observeTurnFromOffset(badContent, 0).lastStandaloneTosMessage).toBeUndefined();

      // 2. !quotaOk with unrelated stderr warning still preserves disabledErr and clears stdout
      const noq = await runOmp(
        "ch-tos-warn",
        "/tmp",
        "hello",
        { channelId: "c-tos-warn", model: "antigravity-cli/gemini-4-neon" },
        {
          rollbackSession: () => "truncated",
          checkAnthropicQuota: async () => false,
          runAttempt: async (): Promise<RunOmpAttemptOutcome> => ({
            result: makeResult({
              ok: true,
              code: 0,
              stdout: TOS_BANNER,
              stderrTail: "DeprecationWarning: minor",
              toolCalls: 0,
            }),
          }),
        },
      );
      expect(noq.ok).toBe(false);
      expect(noq.stdout).toBe("");
      expect(noq.stderrTail).toContain("DeprecationWarning: minor");
      expect(noq.stderrTail).toContain("violation of Terms of Service");

      // 3. rollbackPoisonedTurn: startOffset===0 expectedSize mismatch, symlinked parent dir, startOffset>0 symlink
      const sDir = join(root, "sdir");
      const outDir = join(root, "out");
      mkdirSync(sDir);
      mkdirSync(outDir);
      const freshFile = join(sDir, "fresh.jsonl");
      writeFileSync(freshFile, "line1\n");
      expect(rollbackPoisonedTurn({ sessionFile: freshFile, sessionDir: sDir, startOffset: 0, expectedSize: 999 })).toBe("skipped");
      expect(existsSync(freshFile)).toBe(true);

      const outTarget = join(outDir, "victim.jsonl");
      writeFileSync(outTarget, "keep\npoison\n");
      const symParent = join(sDir, "sub");
      symlinkSync(outDir, symParent);
      expect(rollbackPoisonedTurn({ sessionFile: join(symParent, "victim.jsonl"), sessionDir: sDir, startOffset: 5 })).toBe("skipped");
      const symFile = join(sDir, "sym.jsonl");
      symlinkSync(outTarget, symFile);
      expect(rollbackPoisonedTurn({ sessionFile: symFile, sessionDir: sDir, startOffset: 5 })).toBe("skipped");
      expect(readFileSync(outTarget, "utf8")).toBe("keep\npoison\n");

      // 4. resetSession back-to-back in the same millisecond does not throw EEXIST
      const key = "ux-audit-d-reset-" + Date.now();
      const d = sessionDir(key);
      try {
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "1.jsonl"), "a\n");
        resetSession(key);
        mkdirSync(d, { recursive: true });
        writeFileSync(join(d, "2.jsonl"), "b\n");
        resetSession(key);
        expect(existsSync(d)).toBe(false);
      } finally {
        // Clean up the test key's archived directories
        const parent = join(d, "..");
        for (const name of require("node:fs").readdirSync(parent)) {
          if (name.startsWith(key)) rmSync(join(parent, name), { recursive: true, force: true });
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
