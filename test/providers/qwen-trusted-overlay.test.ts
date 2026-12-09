// Integration note for the 2026-11-29 talk https://youtu.be/O_zcc6Xl12g (all roles on the local model):
// the Qwen trusted overlay must keep every role on the unrestricted model and must never carry a
// retry.fallbackChains block. A fallback chain is how the global claude-quota-failover moves live
// sessions to a cloud model; on a Qwen trusted turn that would leak the transcript off the rig.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { QWEN_OVERLAY } from "../../src/jobs/omp";

const text = () => readFileSync(QWEN_OVERLAY, "utf8");
const parsed = () => Bun.YAML.parse(text()) as Record<string, unknown>;

describe("qwen trusted overlay", () => {
  test("has no retry.fallbackChains block", () => {
    const retry = (parsed().retry ?? {}) as Record<string, unknown>;
    expect(retry.fallbackChains ?? null).toBeNull();
  });

  test("keeps every model role on the local unrestricted model", () => {
    const roles = (parsed().modelRoles ?? {}) as Record<string, string>;
    for (const [role, model] of Object.entries(roles)) {
      expect([role, model.startsWith("unrestricted/")]).toEqual([role, true]);
    }
  });
});
