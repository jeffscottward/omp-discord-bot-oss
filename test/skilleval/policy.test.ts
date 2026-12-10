import { describe, expect, test } from "bun:test";
import {
  detectModelFamily,
  pickDefaultGraderModel,
  validateCrossModel,
  validateModelPolicy,
  verifyRuntimeCrossModel,
} from "../../src/skilleval/policy.ts";

describe("skilleval/policy", () => {
  test("detectModelFamily resolves maker-first across proxy transports and thinking suffixes", () => {
    expect(detectModelFamily("antigravity-cli/gemini-4-neon")).toBe("google");
    expect(detectModelFamily("antigravity-cli/gemini-4-neon:high")).toBe("google");
    expect(detectModelFamily("anthropic/claude-opus-5-5")).toBe("anthropic");
    expect(detectModelFamily("antigravity-cli/claude-opus-5-5")).toBe("anthropic");
    expect(detectModelFamily("openai/gpt-5.2")).toBe("openai");
    expect(detectModelFamily("   ")).toBe("unknown");
    expect(detectModelFamily("mystery-provider/mystery-model-99")).toBe("unknown");
  });

  test("validateModelPolicy enforces explicit provider/model and subscription allowlist", () => {
    expect(validateModelPolicy("antigravity-cli/gemini-4-neon", "subject").family).toBe("google");
    expect(validateModelPolicy("anthropic/claude-opus-5-5:low", "grader").family).toBe("anthropic");

    // Rejects bare model without provider
    expect(() => validateModelPolicy("claude-opus-5-5", "subject")).toThrow(/provider\/model/);
    // Rejects paid/disallowed providers by default (fail-closed allowlist)
    for (const bad of [
      "openrouter/anthropic/claude-opus-5-5",
      "venice/llama-3.3",
      "nous/anthropic/claude-opus-5.5",
      "openai/gpt-5.2",
      "openai-codex/gpt-5",
      "bedrock/anthropic/claude-3",
    ]) {
      expect(() => validateModelPolicy(bad, "grader")).toThrow(/Disallowed grader provider/);
    }
    // Allows paid provider only when explicitly opted in, still failing closed on unknown maker
    expect(validateModelPolicy("openrouter/anthropic/claude-opus-5-5", "grader", { allowPaidProvider: true }).family).toBe("anthropic");
    expect(() => validateModelPolicy("custom/unrecognized-xyz", "proposer", { allowPaidProvider: true })).toThrow(/Unrecognized proposer model family/);
  });

  test("validateCrossModel blocks same maker even across different proxy transports", () => {
    const ok = validateCrossModel("antigravity-cli/gemini-4-neon", "anthropic/claude-opus-5-5");
    expect(ok).toEqual({ subjectFamily: "google", graderFamily: "anthropic", sameFamilyOverride: false });

    // Proxy transport trap: antigravity-cli/claude-* is STILL anthropic maker!
    expect(() =>
      validateCrossModel("anthropic/claude-opus-5-5", "antigravity-cli/claude-opus-5-5"),
    ).toThrow(/Cross-model grading required/);

    expect(() =>
      validateCrossModel("antigravity-cli/gemini-4-neon", "antigravity-cli/gemini-4-neon"),
    ).toThrow(/Cross-model grading required/);

    // Explicit override records sameFamilyOverride: true
    const overridden = validateCrossModel(
      "anthropic/claude-opus-5-5",
      "antigravity-cli/claude-opus-5-5",
      { allowSameFamily: true },
    );
    expect(overridden.sameFamilyOverride).toBe(true);
  });

  test("verifyRuntimeCrossModel catches silent failover to same family, paid provider, or missing identity", () => {
    expect(verifyRuntimeCrossModel(undefined, "anthropic/claude-opus-5-5").ok).toBe(true);
    expect(
      verifyRuntimeCrossModel(undefined, "anthropic/claude-opus-5-5", { requireRuntimeModels: true }).ok,
    ).toBe(false);
    expect(verifyRuntimeCrossModel("antigravity-cli/gemini-4-neon", "anthropic/claude-opus-5-5").ok).toBe(true);

    const same = verifyRuntimeCrossModel("anthropic/claude-opus-5-5", "antigravity-cli/claude-opus-5-5");
    expect(same.ok).toBe(false);
    expect(same.error).toMatch(/Runtime failover violated cross-model/);

    const paid = verifyRuntimeCrossModel("antigravity-cli/gemini-4-neon", "openrouter/anthropic/claude-opus-5-5");
    expect(paid.ok).toBe(false);
    expect(paid.error).toMatch(/provider policy/);

    const unk = verifyRuntimeCrossModel("weird/unknown-x", "anthropic/claude-opus-5-5", { allowPaidProvider: true });
    expect(unk.ok).toBe(false);
    expect(unk.error).toMatch(/Unrecognized subject model family/);

    expect(
      verifyRuntimeCrossModel("anthropic/claude-opus-5-5", "anthropic/claude-opus-5-5", { allowSameFamily: true }).ok,
    ).toBe(true);
  });

  test("pickDefaultGraderModel picks opposite subscription maker", () => {
    expect(pickDefaultGraderModel("antigravity-cli/gemini-4-neon")).toBe("anthropic/claude-opus-5-5");
    expect(pickDefaultGraderModel("anthropic/claude-opus-5-5")).toBe("antigravity-cli/gemini-4-neon");
    expect(pickDefaultGraderModel("antigravity-cli/claude-opus-5-5")).toBe("antigravity-cli/gemini-4-neon");
  });
});
