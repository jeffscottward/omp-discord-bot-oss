import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  ANTIGRAVITY_PINNED_MODELS,
  ANTHROPIC_FALLBACK_MODEL,
  DEFAULT_NEON_MODEL,
  FABLE_MODEL_ID,
  MODEL_PRIORITY_PATH,
  UNIFIED_MODEL_PRIORITY,
} from "../../src/providers/model-priority.ts";
import { allowedModel, FABLE_MODEL, UNRESTRICTED_MODEL } from "../../src/providers/models.ts";
import { ANTIGRAVITY_DISABLED_FALLBACK_MODEL } from "../../src/jobs/omp.ts";
import { LABEL, MODEL_ID, PROVIDER } from "../../src/providers/unrestricted.ts";

describe("shared model-priority config (P1-3)", () => {
  test("TS consumers match config/model-priority.json exactly", () => {
    const raw = JSON.parse(readFileSync(MODEL_PRIORITY_PATH, "utf8")) as {
      defaultNeonModel: string;
      anthropicFallback: string;
      fableModel: string;
      unifiedPriority: string[];
      antigravityPinned: string[];
    };
    expect(DEFAULT_NEON_MODEL).toBe(raw.defaultNeonModel);
    expect(ANTHROPIC_FALLBACK_MODEL).toBe(raw.anthropicFallback);
    expect(ANTIGRAVITY_DISABLED_FALLBACK_MODEL).toBe(raw.anthropicFallback);
    expect(FABLE_MODEL_ID).toBe(raw.fableModel);
    expect(FABLE_MODEL).toBe(raw.fableModel);
    expect([...UNIFIED_MODEL_PRIORITY]).toEqual(raw.unifiedPriority);
    expect([...ANTIGRAVITY_PINNED_MODELS]).toEqual(raw.antigravityPinned);
    expect(UNIFIED_MODEL_PRIORITY[0]).toBe(DEFAULT_NEON_MODEL);
    expect(UNIFIED_MODEL_PRIORITY.at(-1)).toBe(ANTHROPIC_FALLBACK_MODEL);
  });

  test("retired unrestricted.sh model selector remains rejected by allowedModel()", () => {
    expect(PROVIDER).toBe("unrestricted");
    expect(MODEL_ID).toBe("qwen3.8-27b-uncensored");
    expect(LABEL).toContain("qwen");
    expect(UNRESTRICTED_MODEL).toBe(`${PROVIDER}/${MODEL_ID}`);
    expect(allowedModel(UNRESTRICTED_MODEL)).toBe(false);
  });
});
