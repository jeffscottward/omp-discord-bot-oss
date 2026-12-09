import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalIsolatedTag,
  canonicalMakerOf,
  canonicalRunModel,
  isPooledProvider,
  isResumeAllowedForModel,
  needsIsolationOverlay,
  parseModelSpec,
  resolveTurnModel,
  sessionKeyForModel,
  shouldEmitThinkingFlag,
} from "../../src/core/model-resolver.ts";
import {
  fileByteSize,
  newestSessionFile,
  observeTurnFromOffset,
  parseSessionEntry,
  readLastSessionThinking,
  TurnStreamObserver,
} from "../../src/core/session-store.ts";
import { ctxOfFile, lastUsage, newestSession } from "../../src/jobs/ctxmeter.ts";
import { currentFile, listSessions, summarizeSession } from "../../src/jobs/ompsession.ts";
import {
  containsSecret,
  redact,
  redactString,
  redactText,
  redactValue,
  refreshSecretValues,
} from "../../src/security/redact.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("RC-1 & RC-2: pooled Antigravity resolution vs isolated providers", () => {
  test("default antigravity-cli/gemini-4-neon:xhigh resolves as pooled without overlay or isolation", () => {
    const parsed = parseModelSpec("antigravity-cli/gemini-4-neon:xhigh");
    expect(parsed).toEqual({
      raw: "antigravity-cli/gemini-4-neon:xhigh",
      model: "antigravity-cli/gemini-4-neon",
      provider: "antigravity-cli",
      modelId: "gemini-4-neon",
      thinking: "xhigh",
    });

    expect(isPooledProvider("antigravity-cli/gemini-4-neon:xhigh")).toBe(true);
    expect(canonicalIsolatedTag("antigravity-cli/gemini-4-neon:xhigh")).toBeNull();
    expect(needsIsolationOverlay("antigravity-cli/gemini-4-neon:xhigh")).toBe(false);
    expect(sessionKeyForModel("dev", "antigravity-cli/gemini-4-neon:xhigh")).toBe("dev");

    const run = canonicalRunModel(undefined, "antigravity-cli/gemini-4-neon:xhigh");
    expect(run).toEqual({
      model: "antigravity-cli/gemini-4-neon",
      thinking: "xhigh",
      source: "config-default",
    });

    const resolved = resolveTurnModel({
      channelId: "ch-test",
      configuredDefault: "antigravity-cli/gemini-4-neon:xhigh",
    });
    expect(resolved.requestedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(resolved.requestedThinking).toBe("xhigh");
    expect(resolved.source).toBe("config-default");
    expect(resolved.isolationTag).toBeNull();
    expect(resolved.sessionKeySuffix).toBe("");
    expect(resolved.useOverlay).toBe(false);
  });

  test("explicit /models antigravity-cli/gemini-4-neon never triggers veniceOverlay, --thinking off, or -antigravity-cli isolation", () => {
    const resolved = resolveTurnModel({
      channelId: "ch-test",
      channelOverride: "antigravity-cli/gemini-4-neon",
      configuredDefault: "antigravity-cli/gemini-4-neon:xhigh",
    });
    expect(resolved.requestedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(resolved.requestedThinking).not.toBe("off");
    expect(resolved.isolationTag).toBeNull();
    expect(resolved.sessionKeySuffix).toBe("");
    expect(resolved.useOverlay).toBe(false);

    expect(shouldEmitThinkingFlag("xhigh", [])).toBe(true);
    expect(shouldEmitThinkingFlag("xhigh", ["--thinking", "low"])).toBe(false);
    expect(shouldEmitThinkingFlag("xhigh", ["--thinking=high"])).toBe(false);
  });

  test("venice and unrestricted models remain isolated with overlay and thinking=off", () => {
    expect(isPooledProvider("venice/deepseek-v4-1-flash-1017")).toBe(false);
    expect(canonicalIsolatedTag("venice/deepseek-v4-1-flash-1017")).toBe("venice");
    expect(needsIsolationOverlay("venice/deepseek-v4-1-flash-1017")).toBe(true);
    expect(sessionKeyForModel("dev", "venice/deepseek-v4-1-flash-1017")).toBe("dev-venice");

    const resolved = resolveTurnModel({
      channelId: "ch-test",
      channelOverride: "venice/deepseek-v4-1-flash-1017",
      modeThinking: "xhigh",
    });
    expect(resolved.requestedModel).toBe("venice/deepseek-v4-1-flash-1017");
    expect(resolved.isolationTag).toBe("venice");
    expect(resolved.useOverlay).toBe(true);
    expect(resolved.requestedThinking).toBe("off");
    expect(resolved.warnings.length).toBeGreaterThan(0);
  });
});

describe("RC-1 & RC-3: offset-scoped turn observation ignores pre-run Venice history", () => {
  test("observeTurnFromOffset & TurnStreamObserver ignore pre-run Venice entries and report Neon then live fallback", () => {
    const dir = makeTempDir("mto-turn-");
    const file = join(dir, "2026-11-23_sess.jsonl");

    // Prior turn in the same file used Venice with thinking=off.
    const preRun = [
      JSON.stringify({ type: "session", cwd: dir, timestamp: "2026-11-23T10:00:00Z" }),
      JSON.stringify({ type: "model_change", model: "venice/deepseek-v4-1-flash-1017" }),
      JSON.stringify({ type: "thinking_level_change", thinkingLevel: "off" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "venice",
          model: "deepseek-v4-1-flash-1017",
          content: [{ type: "text", text: "old venice reply" }],
          usage: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(file, preRun);

    const startOffset = fileByteSize(file);
    expect(startOffset).toBeGreaterThan(0);

    const request = {
      model: "antigravity-cli/gemini-4-neon",
      thinking: "xhigh",
    };

    // Before the new turn writes anything, observer reports NO stale Venice model or thinking!
    const observer = new TurnStreamObserver(file, startOffset, request);
    const initial = observer.poll();
    expect(initial.hasTurnData).toBe(false);
    expect(initial.observedModel).toBeUndefined();
    expect(initial.observedThinking).toBeUndefined();
    expect(initial.fallbackEvents).toEqual([]);

    // effectiveModel / effectiveThinking combine observed ?? requested -> Working immediately shows Neon + xhigh.
    expect(initial.effectiveModel).toBe("antigravity-cli/gemini-4-neon");
    expect(initial.effectiveThinking).toBe("xhigh");

    // Append new turn's thinking_level_change + Neon assistant chunk (split across two writes to test partial lines).
    const neonLine1 = JSON.stringify({ thinkingLevel: "xhigh", type: "thinking_level_change" }) + "\n";
    const neonLine2 =
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon",
          content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { i: "Inspect config" } }],
          usage: { input: 1000, output: 120, cacheRead: 200, cacheWrite: 50 },
        },
      }) + "\n";

    appendFileSync(file, neonLine1 + neonLine2.slice(0, 40));
    const midPartial = observer.poll();
    expect(midPartial.observedThinking).toBe("xhigh");
    expect(midPartial.observedModel).toBeUndefined(); // partial line buffered safely
    expect(midPartial.effectiveModel).toBe("antigravity-cli/gemini-4-neon");

    appendFileSync(file, neonLine2.slice(40));
    const afterNeon = observer.poll();
    expect(afterNeon.hasTurnData).toBe(true);
    expect(afterNeon.observedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(afterNeon.observedThinking).toBe("xhigh");
    expect(afterNeon.fallbackEvents).toEqual([]);
    expect(afterNeon.toolCalls).toBe(1);

    // Now simulate a mid-turn retry.fallbackChains switch to anthropic/claude-opus-5-5.
    const fallbackLine =
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "finished on opus fallback" }],
          usage: { input: 2000, output: 300, cacheRead: 500, cacheWrite: 0 },
        },
      }) + "\n";
    appendFileSync(file, fallbackLine);

    const afterFallback = observer.poll();
    expect(afterFallback.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(afterFallback.effectiveModel).toBe("anthropic/claude-opus-5-5");
    expect(afterFallback.fallbackEvents.length).toBeGreaterThanOrEqual(1);
    expect(afterFallback.fallbackEvents[afterFallback.fallbackEvents.length - 1]?.to).toBe("anthropic/claude-opus-5-5");

    // One-shot observeTurnFromOffset produces the exact same end-of-turn truth.
    const finalObs = observeTurnFromOffset(file, startOffset, request);
    expect(finalObs.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(finalObs.observedThinking).toBe("xhigh");
    expect(finalObs.fallbackEvents.length).toBeGreaterThanOrEqual(1);
  });

  test("M6: mid-turn model_change after non-error assistant updates observedModel and emits model-switch without duplicate on subsequent assistant", () => {
    const dir = makeTempDir("mto-m6-");
    const file = join(dir, "2026-11-23_midturn.jsonl");
    writeFileSync(file, "");

    const request = { model: "antigravity-cli/gemini-4-neon", thinking: "high" };
    const observer = new TurnStreamObserver(file, 0, request);

    // 1. Non-error assistant message on Neon
    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        timestamp: 1_700_000_001_000,
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon",
          content: [{ type: "text", text: "step 1" }],
        },
      }) + "\n",
    );
    const afterStep1 = observer.poll();
    expect(afterStep1.observedModel).toBe("antigravity-cli/gemini-4-neon");
    expect(afterStep1.fallbackEvents).toEqual([]);

    // 2. Mid-turn model_change to anthropic/claude-opus-5-5 (before any opus assistant message yet!)
    appendFileSync(
      file,
      JSON.stringify({
        type: "model_change",
        timestamp: 1_700_000_002_000,
        model: "anthropic/claude-opus-5-5",
      }) + "\n",
    );
    const afterModelChange = observer.poll();
    expect(afterModelChange.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(afterModelChange.effectiveModel).toBe("anthropic/claude-opus-5-5");
    expect(afterModelChange.fallbackEvents).toEqual([
      {
        from: "antigravity-cli/gemini-4-neon",
        to: "anthropic/claude-opus-5-5",
        reason: "model-switch",
        at: 1_700_000_002_000,
      },
    ]);

    // 3. Subsequent non-error assistant on opus must NOT duplicate the model-switch event
    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        timestamp: 1_700_000_003_000,
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-opus-5-5",
          content: [{ type: "text", text: "step 2 on opus" }],
        },
      }) + "\n",
    );
    const afterStep2 = observer.poll();
    expect(afterStep2.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(afterStep2.fallbackEvents).toHaveLength(1);

    // One-shot observeTurnFromOffset agrees identically
    const oneShot = observeTurnFromOffset(file, 0, request);
    expect(oneShot.observedModel).toBe("anthropic/claude-opus-5-5");
    expect(oneShot.fallbackEvents).toEqual(afterStep2.fallbackEvents);
  });
});

describe("RC-6: key-order-independent JSON thinking parsing & offset boundary", () => {
  test("parseSessionEntry and readLastSessionThinking handle arbitrary JSON key order", () => {
    const dir = makeTempDir("mto-think-");
    const file = join(dir, "session.jsonl");

    const reordered1 = JSON.stringify({ thinkingLevel: "low", type: "thinking_level_change" });
    const reordered2 = JSON.stringify({ configured: "auto", thinkingLevel: "xhigh", type: "thinking_level_change" });

    expect(parseSessionEntry(reordered1)).toMatchObject({
      kind: "thinking_level_change",
      thinkingLevel: "low",
      formatted: "low",
    });
    expect(parseSessionEntry(reordered2)).toMatchObject({
      kind: "thinking_level_change",
      thinkingLevel: "xhigh",
      configured: "auto",
      formatted: "xhigh (auto)",
    });

    writeFileSync(file, `${reordered1}\n`);
    const offset = fileByteSize(file);
    // Nothing written after offset -> current turn has no thinking_level_change yet.
    expect(observeTurnFromOffset(file, offset).observedThinking).toBeUndefined();

    appendFileSync(file, `${reordered2}\n`);
    expect(readLastSessionThinking(file)).toBe("xhigh (auto)");
    expect(observeTurnFromOffset(file, offset).observedThinking).toBe("xhigh (auto)");
  });
});

describe("RC-8: /resume inside an isolated Venice session is allowed safely", () => {
  test("isResumeAllowedForModel allows isolated resumes inside matching session dir and rejects escapes", () => {
    const root = makeTempDir("mto-resume-");
    const veniceDir = join(root, "dev-venice");
    const pooledDir = join(root, "dev");
    mkdirSync(veniceDir, { recursive: true });
    mkdirSync(pooledDir, { recursive: true });

    const veniceFile = join(veniceDir, "2026-11-23_v1.jsonl");
    const pooledFile = join(pooledDir, "2026-11-23_p1.jsonl");
    writeFileSync(veniceFile, "{}\n");
    writeFileSync(pooledFile, "{}\n");

    // Same isolated Venice dir + Venice model -> ALLOWED (fixes RC-8).
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", veniceFile, veniceDir, "dev-venice")).toBe(true);

    // Venice model trying to resume a pooled session file -> REJECTED.
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", pooledFile, veniceDir, "dev-venice")).toBe(false);
    expect(isResumeAllowedForModel("venice/deepseek-v4-1-flash-1017", pooledFile, pooledDir, "dev")).toBe(false);

    // Pooled Neon model -> ALLOWED.
    expect(isResumeAllowedForModel("antigravity-cli/gemini-4-neon:xhigh", pooledFile, pooledDir, "dev")).toBe(true);
  });
});

describe("RC-9: canonicalMakerOf resolves all providers cleanly", () => {
  test("handles Antigravity Neon, Venice, Nous, Local-Coder, Anthropic, OpenAI, OpenRouter", () => {
    expect(canonicalMakerOf("antigravity-cli/gemini-4-neon:xhigh")).toBe("google");
    expect(canonicalMakerOf("venice/deepseek-v4-1-flash-1017")).toBe("venice");
    expect(canonicalMakerOf("nous/hermes-4-70b")).toBe("nous");
    expect(canonicalMakerOf("local-coder/qwen3-32b")).toBe("local");
    expect(canonicalMakerOf("anthropic/claude-opus-5-5:high")).toBe("anthropic");
    expect(canonicalMakerOf("openai-codex/gpt-5.4")).toBe("openai");
    expect(canonicalMakerOf("openrouter/moonshot-k2")).toBe("openrouter");
    expect(canonicalMakerOf("nous/qwen/qwen3-coder")).toBeUndefined();
  });
});

describe("RC-10: wired src/ompsession.ts, src/ctxmeter.ts, and src/redact.ts", () => {
  test("ompsession.ts delegates newest discovery and canonical JSONL model/thinking parsing", () => {
    const dir = makeTempDir("mto-ompsess-");
    const a = join(dir, "2026-11-23_01_a.jsonl");
    const b = join(dir, "2026-11-23_02_b.jsonl");

    const linesA = [
      JSON.stringify({ type: "session", cwd: "/work/a", timestamp: "2026-11-23T09:00:00Z" }),
      JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "hello a" }] } }),
      JSON.stringify({
        type: "message",
        message: { role: "assistant", provider: "venice", model: "deepseek-v4-1-flash-1017", content: [{ type: "text", text: "ok" }] },
      }),
    ].join("\n") + "\n";

    const linesB = [
      JSON.stringify({ type: "session", cwd: "/work/b", timestamp: "2026-11-23T10:00:00Z" }),
      JSON.stringify({ thinkingLevel: "xhigh", type: "thinking_level_change" }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: "--- owner message ---\nrun neon check\n--- end owner message ---" }],
        },
      }),
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon",
          content: [{ type: "toolCall", name: "bash" }, { type: "text", text: "done" }],
        },
      }),
      // Error assistant message should NOT overwrite the good observed model.
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "venice",
          model: "deepseek-v4-1-flash-1017",
          stopReason: "error",
          content: [{ type: "text", text: "failed" }],
        },
      }),
    ].join("\n") + "\n";

    writeFileSync(a, linesA);
    writeFileSync(b, linesB);

    // Equal mtime tie breaks deterministically by filename descending (b > a).
    const sameTime = new Date(1_700_000_000_000);
    utimesSync(a, sameTime, sameTime);
    utimesSync(b, sameTime, sameTime);

    expect(newestSessionFile(dir)).toBe(b);
    expect(currentFile(dir)).toBe(b);
    expect(newestSession(dir)).toBe(b);

    const listed = listSessions(dir);
    expect(listed.map((s) => s.file)).toEqual([b, a]);

    const summaryB = summarizeSession(b);
    expect(summaryB.title).toBe("run neon check");
    expect(summaryB.model).toBe("antigravity-cli/gemini-4-neon");
    expect(summaryB.thinking).toBe("xhigh");
    expect(summaryB.userMessages).toBe(1);
    expect(summaryB.assistantMessages).toBe(2);
    expect(summaryB.toolCalls).toBe(1);
  });

  test("ctxmeter.ts delegates context usage extraction to session-store with provider-prefixed models", () => {
    const dir = makeTempDir("mto-ctx-");
    const file = join(dir, "2026-11-23_neon.jsonl");
    const jsonl = [
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon:xhigh",
          usage: { input: 100_000, output: 2_000, cacheRead: 250_000, cacheWrite: 50_000 },
        },
      }),
      // Zero-context entry must be ignored in favor of the prior non-zero usage.
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          provider: "antigravity-cli",
          model: "gemini-4-neon",
          usage: { input: 0, output: 10, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    ].join("\n") + "\n";
    writeFileSync(file, jsonl);

    const parsed = lastUsage(jsonl);
    expect(parsed).toEqual({
      used: 400_000,
      model: "antigravity-cli/gemini-4-neon",
    });

    const ctx = ctxOfFile(file, (m) => (m === "antigravity-cli/gemini-4-neon" ? 1_000_000 : undefined));
    expect(ctx).toEqual({
      used: 400_000,
      window: 1_000_000,
      pct: 40,
      model: "antigravity-cli/gemini-4-neon",
    });
  });

  test("src/redact.ts delegates to canonical src/core/redact.ts with legacy hit counts and expanded secret coverage", () => {
    // Legacy PII + hit counts
    const pii = redact("Accounts U1234567 and DU7654321, SSN 123-45-6789");
    expect(pii.text).toBe("Accounts [REDACTED-ACCOUNT] and [REDACTED-ACCOUNT], SSN [REDACTED-SSN]");
    expect(pii.hits["ibkr-account"]).toBe(2);
    expect(pii.hits.ssn).toBe(1);

    // Unified secret rules from src/core/redact.ts now flow through legacy redact()
    const secretSample = [
      "Anthropic sk-ant-api03-abcdefghijklmnop123456",
      "OpenRouter sk-or-v1-abcdefghijklmnop123456",
      "URL https://alice:supersecretpass@example.com/path",
      "Setup https://bot.example/firstmate/setup/tok_abc123XYZ",
      `Header Authorization: Bearer ${["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "signaturepart1234"].join(".")}`,
    ].join("\n");

    const res = redact(secretSample);
    expect(res.text).not.toContain("sk-ant-api03");
    expect(res.text).not.toContain("sk-or-v1");
    expect(res.text).not.toContain("supersecretpass");
    expect(res.text).not.toContain("tok_abc123XYZ");
    expect(res.text).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(res.hits["anthropic-key"]).toBe(1);
    expect(res.hits["openrouter-key"]).toBe(1);
    expect(res.hits["url-credentials"]).toBe(1);
    expect(res.hits["firstmate-setup-url"]).toBe(1);

    // Runtime secret cache + re-exported helpers work seamlessly through src/redact.ts
    refreshSecretValues(["MY_CUSTOM_RUNTIME_SECRET_TOKEN_9988"], { includeKnownSecrets: false, env: {} });
    try {
      expect(containsSecret("leak MY_CUSTOM_RUNTIME_SECRET_TOKEN_9988 here")).toBe(true);
      expect(redactString("leak MY_CUSTOM_RUNTIME_SECRET_TOKEN_9988 here")).toBe("leak [REDACTED-SECRET] here");
      expect(redact("leak MY_CUSTOM_RUNTIME_SECRET_TOKEN_9988 here").hits["runtime-secret"]).toBe(1);
      expect(redactText("ok").redacted).toEqual([]);
      const safeObj = redactValue({ apiKey: ["secret", "val", "12345"].join("-"), note: "Bought 100 AAPL @ $187.25" }) as Record<string, unknown>;
      expect(safeObj.apiKey).toBe("[REDACTED-SECRET]");
      expect(safeObj.note).toBe("Bought 100 AAPL @ $187.25");
      // M2: sk_live_ underscore key redaction + hit counting through src/redact.ts, while prose stays clean
      const stripe = redact(`key ${["sk", "live", "1234567890abcdefghij"].join("_")} author: owner max_tokens: 128000`);
      expect(stripe.text).toBe("key [REDACTED-SECRET] author: owner max_tokens: 128000");
      expect(stripe.hits["api-key"]).toBe(1);
    } finally {
      refreshSecretValues([], { includeKnownSecrets: false, env: {} });
    }
  });
});
