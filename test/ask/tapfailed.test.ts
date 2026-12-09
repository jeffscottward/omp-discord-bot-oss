import { describe, expect, test } from "bun:test";
import { MessageFlags } from "discord.js";
import { tapFailed } from "../../src/ask/tapfailed.ts";

function fake(state: { replied?: boolean; deferred?: boolean; repliable?: boolean }) {
  const calls: Array<[string, { content: string; flags: number }]> = [];
  return {
    calls,
    i: { ...state, isRepliable: () => state.repliable !== false, reply: async (b: any) => void calls.push(["reply", b]), followUp: async (b: any) => void calls.push(["followUp", b]) },
  };
}

describe("tapFailed", () => {
  test("unanswered tap gets an ephemeral reply with the reason", async () => {
    const { i, calls } = fake({});
    const logs: string[] = [];
    await tapFailed(i, "dump-button", new Error("fm-guard: FIRSTMATE delete blocked"), (s) => logs.push(s));
    expect(calls[0]![0]).toBe("reply");
    expect(calls[0]![1].content).toContain("delete blocked");
    expect(calls[0]![1].flags).toBe(MessageFlags.Ephemeral);
    expect(logs[0]).toContain("dump-button error");
  });
  test("deferred tap gets an ephemeral followUp", async () => {
    const { i, calls } = fake({ deferred: true });
    await tapFailed(i, "x", new Error("boom"), () => {});
    expect(calls[0]![0]).toBe("followUp");
  });
  test("non-repliable interaction only logs", async () => {
    const { i, calls } = fake({ repliable: false });
    await tapFailed(i, "x", new Error("boom"), () => {});
    expect(calls).toEqual([]);
  });
});
