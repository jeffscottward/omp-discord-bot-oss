import { describe, expect, test } from "bun:test";
import { routeMessage, routerConfig, type Judge } from "../../src/router/router.ts";

// Card fm-clean-channel G3: a judge failure keeps the owner message (not tracked, not deleted) and alerts once.
const cfg = routerConfig({ judgeTimeoutMs: 50, stacks: [{ name: "discord", keywords: ["discordbot"] }, { name: "infra", keywords: ["serverthing"] }] });
const text = "please look at the weekly plan for the garden project soon";

describe("routeMessage judgeFailed", () => {
  test("HTTP error (e.g. 402) → judgeFailed, still the fallback stack", async () => {
    const judge: Judge = async () => {
      throw new Error("HTTP 402");
    };
    const d = await routeMessage(text, {}, cfg, judge);
    expect(d.by).toBe("fallback");
    expect(d.judgeFailed).toContain("402");
  });
  test("timeout → judgeFailed", async () => {
    // Never settles: the router's own 50 ms judge timeout is the behaviour under test.
    const judge: Judge = () => Promise.withResolvers<null>().promise;
    expect((await routeMessage(text, {}, cfg, judge)).judgeFailed).toBe("judge timeout");
  });
  test("no answer or low confidence is not a failure", async () => {
    expect((await routeMessage(text, {}, cfg, async () => null)).judgeFailed).toBeUndefined();
    expect((await routeMessage(text, {}, cfg, async () => ({ stack: "discord", confidence: 0.1 }))).judgeFailed).toBeUndefined();
  });
});
