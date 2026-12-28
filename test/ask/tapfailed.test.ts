import { describe, expect, test } from "bun:test";
import { MessageFlags } from "discord.js";
import { ackStored, AnswerTurns, showStored, tapFailed } from "../../src/ask/tapfailed.ts";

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
    await tapFailed(i, "dump-button", new Error("mc-guard: Chief delete blocked"), (s) => logs.push(s));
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

describe("ackStored (2026-12-27: a tap Discord already dropped must not lose the stored answer)", () => {
  const expired = async () => { throw Object.assign(new Error("Unknown interaction"), { code: 10062 }); };
  test("an acknowledged tap does not edit the message a second time", async () => {
    let edits = 0;
    await ackStored(async () => {}, async () => void edits++, "ask", () => {});
    expect(edits).toBe(0);
  });
  test("an expired tap edits the message directly, logs, and lets the caller go on", async () => {
    let edits = 0;
    const logs: string[] = [];
    await ackStored(expired, async () => void edits++, "ask", (s) => logs.push(s));
    expect(edits).toBe(1);
    expect(logs).toEqual(["ask acknowledgement failed, the stored answer still goes on: Unknown interaction"]);
  });
  test("never throws, also when the message is gone", async () => {
    const logs: string[] = [];
    await ackStored(expired, async () => { throw new Error("Unknown Message"); }, "ask", (s) => logs.push(s));
    await ackStored(expired, null, "ask", (s) => logs.push(s));
    expect(logs).toHaveLength(3);
  });
});

describe("showStored", () => {
  const run = async (button: boolean, ackFails: boolean) => {
    const calls: string[] = [];
    const ack = (name: string) => async () => { calls.push(name); if (ackFails) throw new Error("Unknown interaction"); };
    await showStored({ isButton: () => button, update: ack("update"), deferUpdate: ack("defer") }, { edit: async (b: string) => void calls.push(`edit ${b}`) }, "x", "ask", () => {});
    return calls;
  };
  test("button: one update; the message is edited only when the tap expired", async () => {
    expect(await run(true, false)).toEqual(["update"]);
    expect(await run(true, true)).toEqual(["update", "edit x"]);
  });
  test("text box: the message is edited, also when the acknowledgement expired", async () => {
    expect(await run(false, false)).toEqual(["defer", "edit x"]);
    expect(await run(false, true)).toEqual(["defer", "edit x"]);
  });
});

describe("AnswerTurns", () => {
  const q = { id: "a", question: "Start?", options: ["Start it", "Keep parked"], multi: false };
  const closed = { setId: "s1", questions: [q], answers: { a: ["Start it"] }, closedAt: 1_000 };
  const started = () => {
    const t = new AnswerTurns();
    t.start("s1");
    return t;
  };
  test("a turn that was not sent: the next tap is no double tap", () => { const t = started(); t.failed(closed.setId); expect(t.isDoubleTap(closed, 0, 0, 31_000)).toBe(false); });
  test("same option within 60 s of a started turn is a double tap", () => expect(started().isDoubleTap(closed, 0, 0, 31_000)).toBe(true));
  test("another option, a typed answer, a later tap and an unknown set are new answers", () => {
    const t = started();
    expect(t.isDoubleTap(closed, 0, 1, 31_000)).toBe(false);
    expect(t.isDoubleTap(closed, 0, null, 31_000)).toBe(false);
    expect(t.isDoubleTap(closed, 0, 0, 62_000)).toBe(false);
    expect(t.isDoubleTap(null, 0, 0, 31_000)).toBe(false);
    expect(t.isDoubleTap(closed, 1, 0, 31_000)).toBe(false);
  });
  test("a menu closed by a copied answer sent no turn of its own: the tap counts", () => expect(new AnswerTurns().isDoubleTap(closed, 0, 0, 31_000)).toBe(false));
  test("a failed send runs once more; when that works the caller sees no error and the second tap stays ignored", async () => {
    const logged: string[] = [];
    const t = new AnswerTurns((l) => logged.push(l));
    t.start("s1");
    let runs = 0;
    await t.send("s1", async () => { if (++runs === 1) throw new Error("no channel"); });
    expect(runs).toBe(2);
    expect(logged).toEqual(["ask s1: sending the answer failed, trying once more: no channel"]);
    expect(t.isDoubleTap(closed, 0, 0, 31_000)).toBe(true);
  });
  test("a good send runs once", async () => {
    let runs = 0;
    await started().send("s1", async () => { runs++; });
    expect(runs).toBe(1);
  });
  test("after two failed sends the next tap counts, and the error still reaches the caller", async () => {
    const t = started();
    let runs = 0;
    await expect(t.send("s1", async () => { runs++; throw new Error("no channel"); })).rejects.toThrow("no channel");
    expect(runs).toBe(2);
    expect(t.isDoubleTap(closed, 0, 0, 31_000)).toBe(false);
  });
});
