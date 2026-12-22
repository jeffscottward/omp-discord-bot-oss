import { expect, test } from "bun:test";
import { timeLimitContinue } from "../../src/security/policy.ts";

// Owner 2026-10-19: only Qwen + FXplex – dev get the automatic continue after the time limit.
const FX = "1450000000159383552", QWEN_MIRROR = "1450000000163577856", QWEN_PINNED = "1450000000096468992", FM = "1450000000029360128";
test("listed channels, their threads and 🔓-qwen continue; others do not", () => {
  const listed = [FX, QWEN_MIRROR];
  expect(timeLimitContinue(FX, null, listed, [QWEN_PINNED])).toBe(true);
  expect(timeLimitContinue("thread1", QWEN_MIRROR, listed, [QWEN_PINNED])).toBe(true);
  expect(timeLimitContinue(QWEN_PINNED, null, listed, [QWEN_PINNED])).toBe(true);
  expect(timeLimitContinue(FM, null, listed, [QWEN_PINNED])).toBe(false);
  expect(timeLimitContinue("t2", FM, listed, [QWEN_PINNED])).toBe(false);
});
