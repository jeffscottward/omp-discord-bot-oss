import { describe, expect, test } from "bun:test";
import type { AskSet } from "../../src/ask/ask.ts";
import { extraWords, matchMenuAnswer, menuCandidates, menuChoices, type MenuJudge } from "../../src/ask/textanswer.ts";

const set = (over: Partial<AskSet> = {}): AskSet => ({
  setId: "s1",
  channelId: "chan",
  createdAt: 1,
  answers: {},
  messageIds: { "0": "m0" },
  questions: [{ id: "q1", question: "Phone-style call check, version 9f7370e: did you hear the status sentence between the songs?", options: ["✅ Yes, I heard it", "❌ No", "✏️ Other (type or dictate a reply)"], multi: false }],
  ...over,
});
const judge = (choice: string, confidence: number): MenuJudge => async () => ({ choice, confidence });

describe("voice/text answer matches an open menu (card voice-answer-closes-menu)", () => {
  test("candidates: same channel, parent or stack thread only; answered and multi questions skipped", () => {
    expect(menuCandidates([set()], ["chan"]).map((c) => c.messageId)).toEqual(["m0"]);
    expect(menuCandidates([set({ channelId: "thread" })], ["chan", null, "thread"])).toHaveLength(1);
    expect(menuCandidates([set()], ["other"])).toEqual([]);
    expect(menuCandidates([set({ answers: { q1: ["✅ Yes, I heard it"] } })], ["chan"])).toEqual([]);
  });

  test("choices never offer the Other option", () => {
    expect(Object.keys(menuChoices(menuCandidates([set()], ["chan"])))).toEqual(["c0o0", "c0o1", "none"]);
  });

  test("the live case: 'Yes, I heard it.' answers option 1", async () => {
    const m = await matchMenuAnswer("Yes, I heard it.", menuCandidates([set()], ["chan"]), judge("c0o0", 0.93));
    expect(m.kind).toBe("answer");
    if (m.kind === "answer") expect([m.cand.setId, m.cand.qi, m.option]).toEqual(["s1", 0, 0]);
  });

  test("low confidence leaves the menu open (unsure)", async () => {
    const m = await matchMenuAnswer("hmm maybe", menuCandidates([set()], ["chan"]), judge("c0o0", 0.5));
    expect(m.kind).toBe("unsure");
  });

  test("judge says none: other topic", async () => {
    expect((await matchMenuAnswer("deploy the bot", menuCandidates([set()], ["chan"]), judge("none", 0.9))).kind).toBe("none");
  });

  test("asking back or deferring never answers, and the judge is not called", async () => {
    let called = false;
    const j: MenuJudge = async () => ((called = true), { choice: "c0o0", confidence: 1 });
    expect((await matchMenuAnswer("What do you mean?", menuCandidates([set()], ["chan"]), j)).kind).toBe("none");
    expect((await matchMenuAnswer("I have to test it again", menuCandidates([set()], ["chan"]), j)).kind).toBe("none");
    expect(called).toBe(false);
  });

  test("judge error, timeout or bad choice: unsure", async () => {
    const c = menuCandidates([set()], ["chan"]);
    expect((await matchMenuAnswer("yes", c, async () => { throw new Error("x"); })).kind).toBe("unsure");
    expect((await matchMenuAnswer("yes", c, () => new Promise(() => {}), { timeoutMs: 10 })).kind).toBe("unsure");
    expect((await matchMenuAnswer("yes", c, judge("c0o2", 0.99))).kind).toBe("unsure");
  });

  test("no open menu: nothing happens", async () => {
    expect((await matchMenuAnswer("yes", [], judge("c0o0", 1))).kind).toBe("none");
  });
});

/** Card owner-answer-condition-dropped: his words beside the option stay in the stored answer. */
describe("extraWords", () => {
  const O = ["Approve: go ahead", "Keep it parked", "✏️ Other (type or dictate a reply)"];
  test("a plain pick has none", () => {
    for (const t of ["1", "#1.", "Approve: go ahead", "approve, go ahead!", "yes", "Yes please.", "ok go ahead", "the first one", "option one", "one", "number 1", "take the first option", "go ahead with the first one", "1, yes", "Yes, approve go ahead", "approve it", "ok do it", "go ahead and do it, thanks"]) expect([t, extraWords(t, O, 0)]).toEqual([t, ""]);
    expect(extraWords("the second one", O, 1)).toBe("");
    expect(extraWords("2nd", O, 1)).toBe("");
    for (const t of ["undo", "undo that", "please undo this"]) expect(extraWords(t, ["Keep it", "Undo it"], 1)).toBe("");
    for (const t of ["yes, start it", "start it", "start", "release it", "Release", "do it now", "go for it", "sounds good", "OK, start the job", "👍 yes", "👍"]) expect([t, extraWords(t, ["Release: start it", "Keep it parked"], 0)]).toEqual([t, ""]);
    expect(extraWords("raise to 5%", ["Raise to 5%", "No"], 0)).toBe("");
    expect(extraWords("✅ Yes", ["✅ Yes", "❌ No"], 0)).toBe("");
  });
  test("every other word is kept, whole", () => {
    const long = `yes ${"and check the log ".repeat(60)}but not today`;
    for (const t of ["yes, but not today", "the first, but not today", "Approve: go ahead, not before Friday", "yes after Christmas", "yes?", "yes ❌", "yes...", "the second one", "not 1", "no", "yes, 1/1", "yes, 1%", "go ahead with $1", "yes 1:30", "ok do it first", "do 1 first", "do it one", "1 1", "1 2", "yes 2", long])
      expect([t, extraWords(` ${t} `, O, 0)]).toEqual([t, t]);
    for (const t of ["start it when I am home", "release only the first part", "start it, not now", "do not start it"]) expect(extraWords(t, ["Release: start it", "Keep it parked"], 0)).toBe(t);
    const t0 = performance.now();
    const slow = `${"approve go ahead ".repeat(200)}but not today`;
    expect(extraWords(slow, O, 0)).toBe(slow);
    expect(extraWords(`${"approve ".repeat(11)}no`, O, 0)).toEndWith("no");
    expect(performance.now() - t0).toBeLessThan(100);
    for (const [t, label] of [["approve one", "Approve all"], ["start one", "Yes, start all five"], ["start first", "Release: start it"], ["stop it", "Stop the bot and restart it"],
      ["no", "No objection: merge it"], ["no, start it", "No"], ["start it", "Not now"]] as const) expect([t, extraWords(t, [label], 0)]).toEqual([t, t]);
    expect(extraWords("close the PR", ["Retry", "Close PR as superseded"], 1)).toBe("");
    expect(extraWords("use one", O, 1)).toBe("use one");
  });
});
