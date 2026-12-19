import { expect, test } from "bun:test";
import { ruleRoute, routeMessage, DEFAULT_STACKS } from "../../src/router/router.ts";
const cfg = { stacks: DEFAULT_STACKS.map((s) => ({ ...s, channelIds: s.name === "trading" ? ["T"] : [] })), fallback: "firstmate", judgeMinConfidence: 0.7, judgeTimeoutMs: 100 } as any;
test("vertex word beats card area", () => { expect(ruleRoute("Why is the trading card vertex phases not in the vertex stack", { cardAreas: ["trading"] } as any, cfg).decision?.stack).toBe("vertex"); });
test("vertex beats financial tie", async () => { expect((await routeMessage("trading card vertex phases, buy 10 shares", {} as any, cfg)).stack).toBe("vertex"); });
test("vertex beats inherit and channel", () => { expect(ruleRoute("vertex portfolio url?", { inherited: "trading", channelId: "T" } as any, cfg).decision?.stack).toBe("vertex"); });
test("stack prefix still wins", () => { expect(ruleRoute("stack:trading vertex stuff", {} as any, cfg).decision?.stack).toBe("trading"); });
test("no vertex word unchanged", () => { expect(ruleRoute("copy trading trade", { inherited: "trading" } as any, cfg).decision?.stack).toBe("trading"); });
