
import { extractAsk as ex2 } from "../../src/ask/ask.ts";
import { test as t2, expect as e2 } from "bun:test";
t2("recommended: explicit index and '(Recommended)' suffix", () => {
  const a = ex2('x\n```ask\n{"questions":[{"id":"a","question":"Q?","options":["A","B"],"recommended":1},{"id":"b","question":"R?","options":["X (Recommended)","Y"]}]}\n```');
  e2(a.questions?.[0]?.recommended).toBe(1);
  e2(a.questions?.[1]?.recommended).toBe(0);
  e2(a.questions?.[1]?.options[0]).toBe("X");
});

import { AskStore as AS3, ASK_TTL_MS as TTL3 } from "../../src/ask/ask.ts";
import { mkdtempSync as mk3, statSync as st3, rmSync as rm3 } from "node:fs";
import { tmpdir as td3 } from "node:os";
import { join as j3 } from "node:path";
t2("AskStore persists pending sets across a restart", () => {
  const dir = mk3(j3(td3(), "asks-"));
  try {
    const qs = [{ id: "a", question: "A?", options: ["x", "y"], multi: false }, { id: "b", question: "B?", options: ["p", "q"], multi: true }];
    const s1 = new AS3(dir);
    const set = s1.create("chan1", qs);
    s1.recordMessage(set.setId, 0, "m0");
    e2(s1.answer(AS3.customId(set.setId, 0), ["1"])).toBe("partial");
    s1.setPicks(AS3.customId(set.setId, 1), new Set([0]));
    e2(st3(j3(dir, "asks.json")).mode & 0o777).toBe(0o600);
    const s2 = new AS3(dir);
    e2(s2.question(AS3.customId(set.setId, 1))?.question).toBe("B?");
    e2([...s2.picks(AS3.customId(set.setId, 1))]).toEqual([0]);
    const r = s2.answer(AS3.customId(set.setId, 1), ["0", "1"]);
    e2(typeof r === "object" && r.channelId).toBe("chan1");
    e2(typeof r === "object" && r.answers).toEqual({ a: ["y"], b: ["p", "q"] });
    e2(new AS3(dir).question(AS3.customId(set.setId, 1))).toBeNull();
  } finally {
    rm3(dir, { recursive: true, force: true });
  }
});
t2("AskStore keeps old unanswered sets on load (card needsyou-catch-all-questions)", () => {
  const dir = mk3(j3(td3(), "asks-"));
  try {
    const old = Date.now() - TTL3 - 1000;
    const set = new AS3(dir, old).create("c", [{ id: "a", question: "A?", options: ["x", "y"], multi: false }], old);
    e2(new AS3(dir).question(AS3.customId(set.setId, 0))).not.toBeNull();
  } finally {
    rm3(dir, { recursive: true, force: true });
  }
});

import { recoverAnswer } from "../../src/ask/ask.ts";
import { describe, expect, test } from "bun:test";
describe("lost menu taps (owner 2026-10-16)", () => {
  const msg = "❓ **Question 3 of 5**\nKeep 1% risk per trade?\n\n1️⃣ Yes, 1% **⭐ (Recommended)**\n2️⃣ Change it\n3️⃣ ✏️ Other (type or dictate a reply)\n\n*Tap a number (✏️ opens a text box), or type or dictate a reply.*";
  test("a number tap becomes the owner's answer with the option text", () => {
    const t = recoverAnswer(msg, 0)!;
    expect(t).toContain("- Keep 1% risk per trade? → 1. Yes, 1%");
    expect(t).not.toContain("Recommended");
    expect(recoverAnswer(msg, 1)).toContain("→ 2. Change it");
  });
  test("typed Other text is used as the answer", () => {
    expect(recoverAnswer(msg, null, " use 0.5% ")).toContain("→ use 0.5%");
  });
  test("unreadable message or no answer gives null", () => {
    expect(recoverAnswer("", 0)).toBeNull();
    expect(recoverAnswer(msg, null)).toBeNull();
  });
});


t2("long options and questions are kept in full (owner 2026-10-22)", () => {
  const opt = "Yes: apply receipts on trading cards, and decide 'trading' by the card's area only, not by title words";
  const q = "Q ".repeat(200).trim();
  const r = ex2("x\n```ask\n" + JSON.stringify({ questions: [{ id: "a", question: q, options: [opt, "No", "✏️ Other (type or dictate a reply)"] }] }) + "\n```");
  e2(r.questions?.[0]?.options[0]).toBe(opt);
  e2(r.questions?.[0]?.question).toBe(q);
});

import { isOtherOption as isOther9 } from "../../src/ask/ask.ts";
t2("every menu gets a ✏️ Other option even when the block left it out (owner 2026-10-23)", () => {
  const r = ex2('x\n```ask\n{"questions":[{"id":"a","question":"Q?","options":["A","B","C"]}]}\n```');
  const opts = r.questions![0]!.options;
  e2(opts.length).toBe(4);
  e2(isOther9(opts[3] ?? "")).toBe(true);
  const r2 = ex2('x\n```ask\n{"questions":[{"id":"a","question":"Q?","options":["A","✏️ Other (type)"]}]}\n```');
  e2(r2.questions![0]!.options.length).toBe(2);
});

t2("repeated question ids get unique ids (one answer must not fill two questions)", () => {
  const a = ex2('x\n```ask\n{"questions":[{"id":"a","question":"Q?","options":["A","B"]},{"id":"a","question":"R?","options":["X","Y"]},{"id":"q2","question":"S?","options":["X","Y"]}]}\n```');
  const ids = a.questions!.map((q) => q.id);
  e2(ids[0]).toBe("a");
  e2(new Set(ids).size).toBe(3);
});

t2("recommended index follows the kept options (repeated/empty options skipped, popped option loses it)", () => {
  const a = ex2('x\n```ask\n{"questions":[{"id":"a","question":"Q?","options":["a","a","b","c"],"recommended":2}]}\n```');
  e2(a.questions![0]!.options[a.questions![0]!.recommended!]).toBe("b");
  const many = Array.from({ length: 25 }, (_, i) => `o${i}`);
  const b = ex2('x\n```ask\n' + JSON.stringify({ questions: [{ id: "b", question: "R?", options: many, recommended: 24 }] }) + '\n```');
  e2(b.questions![0]!.recommended).toBeUndefined();
  const c = ex2('x\n```ask\n{"questions":[{"id":"c","question":"S?","options":[{"label":"x"},{"label":"y","recommended":true}]}]}\n```');
  e2(c.questions![0]!.recommended).toBe(1);
});

test("open menu questions are not asked again (owner 2026-10-27)", async () => {
  const { dropRepeatedQuestions } = await import("../../src/ask/ask.ts");
  const open = [{ setId: "s", channelId: "c", createdAt: 0, answers: { a: ["X"] }, messageIds: { a: "m1", b: "m2" },
    questions: [{ id: "a", question: "Pick A?", options: ["X", "Y"], multi: false }, { id: "b", question: "Pick B?", options: ["X", "Y"], multi: false }] }] as never;
  const r = dropRepeatedQuestions([
    { id: "1", question: "pick b", options: ["X", "Y"], multi: false },
    { id: "2", question: "Pick A?", options: ["X", "Y"], multi: false },
    { id: "3", question: "New one?", options: ["X", "Y"], multi: false },
  ] as never, open);
  // Owner 2026-11-10 (ask-answer-once): an answered question of an open set is not asked again either.
  expect(r.repeated).toEqual([{ question: "pick b", messageId: "m2", channelId: "c" }, { question: "Pick A?", messageId: "m1", channelId: "c", answered: true, answer: ["X"] }]);
  expect(r.keep.map((q) => q.id)).toEqual(["3"]);
});

test("questions answered in the last 24 h are not asked again (owner 2026-10-27)", async () => {
  const { dropRepeatedQuestions } = await import("../../src/ask/ask.ts");
  const done = [{ setId: "d", channelId: "c", createdAt: 0, closedAt: 1, reason: "closed", answered: true, questions: [{ id: "x", question: "Ship it?", options: ["Y", "N"], multi: false }] }] as never;
  const r = dropRepeatedQuestions([{ id: "1", question: "Ship it?", options: ["Y", "N"], multi: false }] as never, [], done);
  expect(r.keep).toEqual([]);
  expect(r.repeated[0]!.answered).toBe(true);
});

test("owner 2026-11-10: one answer covers every open repeat of the same question, at any time", async () => {
  const { AskStore, repeatKey } = await import("../../src/ask/ask.ts");
  const s = new AskStore();
  const q = (id: string, text: string) => ({ id, question: text, options: ["Yes", "No"], multi: false });
  const a = s.create("c1", [q("q1", "Restart the bot now?")], 1_000);
  const b = s.create("c2", [q("q1", "restart the bot now"), q("q2", "Other thing?")], 5_000_000);
  // Card ux-reask-loop-break: the "New question (not the earlier menu):" re-ask is a fresh decision, not a repeat.
  const fresh = s.create("c2", [q("q1", "New question (not the earlier menu): Restart the bot now?")], 5_000_001);
  const c = s.create("c1", [q("unit-x", "x is down. Restart?")], 6_000_000);
  const d = s.create("c3", [q("unit-x", "x is down again. Restart it?")], 9_000_000);
  s.setCard(c.setId, "card-x");
  s.setCard(d.setId, "card-x");
  expect(repeatKey(q("q1", "New question (not the earlier menu): Restart the bot now?"))).not.toBe(repeatKey(q("q1", "restart the bot now")));
  s.answer(`ask:${a.setId}:0`, ["0"], 1_000);
  const r1 = s.answerRepeats(a.setId, 1_000);
  expect(r1.closed).toEqual([]);
  expect(r1.filled.map((x) => x.setId)).toEqual([b.setId]); // filled, still waits for "Other thing?"
  s.answer(`ask:${c.setId}:0`, ["1"], 9_000_001);
  const r2 = s.answerRepeats(c.setId, 9_000_001);
  expect(r2.closed.map((x) => x.setId)).toEqual([d.setId]); // same card id, different wording
  expect(s.openSets(undefined, 9_000_001).map((x) => x.setId).sort()).toEqual([b.setId, fresh.setId].sort());
});

test("card ask-answer-once: answered anywhere is never re-posted; sweep closes duplicate open copies", async () => {
  const { AskStore, dropRepeatedQuestions } = await import("../../src/ask/ask.ts");
  const s = new AskStore();
  const q = (id: string, text: string) => ({ id, question: text, options: ["Yes", "No"], multi: false });
  const a = s.create("c1", [q("unit-y", "Deploy y?")], 1_000);
  s.setCard(a.setId, "card-y");
  s.answer(`ask:${a.setId}:0`, ["0"], 2_000);
  // Days later, another channel, other wording, same card question id: dropped as answered.
  const r = dropRepeatedQuestions([q("unit-y", "Should I deploy y now?")], s.openSets(undefined, 3_000), s.answeredSets(), "card-y");
  expect(r.keep).toEqual([]);
  expect(r.repeated[0]).toMatchObject({ answered: true, channelId: "c1" });
  // Two open copies of one question: the sweep keeps the oldest, closes the other.
  const b = s.create("c1", [q("q1", "Rotate the logs?")], 3_000);
  const c = s.create("c2", [q("q1", "rotate the logs")], 4_000);
  const sw = s.sweepRepeats(5_000);
  expect(sw.duplicates.map((x) => x.setId)).toEqual([c.setId]);
  expect(s.openSets(undefined, 5_000).map((x) => x.setId)).toEqual([b.setId]);
});

test("card ask-answer-once: a shared generic id (\"rebuild\") on unrelated questions without a card is not a repeat", async () => {
  const { AskStore } = await import("../../src/ask/ask.ts");
  const s = new AskStore();
  const q = (text: string) => ({ id: "rebuild", question: text, options: ["Yes", "No"], multi: false });
  const a = s.create("c1", [q("Kill switch PR is live; rebuild containers?")], 1_000);
  const b = s.create("c1", [q("PR #81 merged; delete host scripts and rebuild?")], 2_000);
  s.answer(`ask:${b.setId}:0`, ["0"], 3_000);
  expect(s.answerRepeats(b.setId, 3_000).closed).toEqual([]);
  expect(s.sweepRepeats(3_000).closed).toEqual([]);
  expect(s.openSets(undefined, 3_000).map((x) => x.setId)).toEqual([a.setId]);
});

test("card ask-answer-once: a dropped answered question carries the recorded answer back to the job", async () => {
  const { AskStore, dropRepeatedQuestions } = await import("../../src/ask/ask.ts");
  const s = new AskStore();
  const a = s.create("c1", [{ id: "q1", question: "Ship v2?", options: ["Yes", "No"], multi: false }], 1_000);
  s.answer(`ask:${a.setId}:0`, ["1"], 2_000);
  const r = dropRepeatedQuestions([{ id: "q1", question: "ship v2", options: ["Yes", "No"], multi: false }], [], s.answeredSets());
  expect(r.repeated[0]).toMatchObject({ answered: true, answer: ["No"], channelId: "c1" });
});

test("card ask-answer-once: an answered set with no stored pick (late tap/reaction) still reports the drop as answered", async () => {
  const { dropRepeatedQuestions } = await import("../../src/ask/ask.ts");
  const done = [{ setId: "d", channelId: "c", createdAt: 0, closedAt: 1, reason: "closed", answered: true, messageIds: { x: "m9" }, questions: [{ id: "x", question: "Live test?", options: ["Y", "N"], multi: false }] }] as never;
  const r = dropRepeatedQuestions([{ id: "1", question: "live test", options: ["Y", "N"], multi: false }] as never, [], done);
  expect(r.keep).toEqual([]);
  expect(r.repeated[0]).toEqual({ question: "live test", messageId: "m9", channelId: "c", answered: true });
});

// Card fm-asks-never-in-firstmate: a moved FIRSTMATE menu keeps its relay through answer, close and restart.
t2("AskStore keeps a set's relay (create, close, reload, relayOf)", () => {
  const dir = mk3(j3(td3(), "asks-relay-"));
  try {
    const qs = [{ id: "a", question: "A?", options: ["x", "y"], multi: false }];
    const s1 = new AS3(dir);
    const moved = s1.create("questions", qs, Date.now(), undefined, { channelId: "fm", messageId: "owner-msg" });
    const plain = s1.create("chan1", qs, Date.now(), "src-1");
    e2(moved.sourceId).toBeUndefined();
    e2(s1.relayOf(moved.setId)).toEqual({ channelId: "fm", messageId: "owner-msg" });
    e2(s1.relayOf(plain.setId)).toBeUndefined();
    const s2 = new AS3(dir); // restart
    e2(s2.relayOf(moved.setId)).toEqual({ channelId: "fm", messageId: "owner-msg" });
    s2.close([moved.setId]);
    e2(s2.closedSet(moved.setId)?.relay).toEqual({ channelId: "fm", messageId: "owner-msg" });
    const s3 = new AS3(dir); // closed sets reload too (late taps, Ask again)
    e2(s3.relayOf(moved.setId)).toEqual({ channelId: "fm", messageId: "owner-msg" });
  } finally {
    rm3(dir, { recursive: true, force: true });
  }
});

// Review F6 (card fm-asks-never-in-firstmate): a reply to the FIRSTMATE request of a moved menu answers it, as sourceId did.
t2("markAnswered treats a moved set's relay message as its request", () => {
  const s = new AS3();
  const qs = [{ id: "a", question: "A?", options: ["x", "y"], multi: false }];
  const moved = s.create("questions", qs, Date.now(), undefined, { channelId: "fm", messageId: "owner-req" });
  s.recordMessage(moved.setId, 0, "menu-1");
  e2(s.markAnswered(["owner-req"], "reply", Date.now(), "Go with y")).toEqual([moved.setId]);
});

t2("AskStore.setById returns both open and closed sets by setId", () => {
  const s = new AS3();
  const qs = [{ id: "q1", question: "Reboot?", options: ["Yes", "No"], multi: false }];
  const open = s.create("questions", qs, Date.now(), undefined, { channelId: "fm" });
  s.setCard(open.setId, "remotevps-kernel-watch");
  e2(s.setById(open.setId)?.card).toBe("remotevps-kernel-watch");
  s.close([open.setId]);
  e2(s.setById(open.setId)?.card).toBe("remotevps-kernel-watch");
  e2(s.setById(open.setId)?.relay).toEqual({ channelId: "fm" });
  e2(s.setById("missing")).toBeNull();
});
