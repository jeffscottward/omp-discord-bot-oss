// Card ask-menu-stands-for-cards: a menu without a card that took over another card's question waits for that card too.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, dropRepeatedQuestions, type AskQuestion, type AskSet } from "../../src/ask/ask.ts";
import { CARD_GATE_QUESTION } from "../../src/ask/card-gate.ts";
import { replacedBy } from "../../src/ask/closeguard.ts";
import { supersededSets } from "../../src/board/needsyou.ts";

const TEXT = "Should I merge the branch now?";
const q = (over: Partial<AskQuestion> = {}): AskQuestion => ({ id: "q1", question: TEXT, options: ["Merge it", "Wait"], multi: false, ...over });
const T = 1_000_000;

/** An open menu with a posted message; `card` undefined = posted without a card. */
function menu(s: AskStore, name: string, card: string | undefined, at: number, questions = [q()], channel = `ch-${name}`): AskSet {
  const set = s.create(channel, questions, at);
  if (card) s.setCard(set.setId, card);
  questions.forEach((_q, i) => s.recordMessage(set.setId, i, `m-${name}-${i}`));
  return set;
}
/** What main.ts does with an ask of `card`: drop repeats, then note them on the open menus. */
function ask(s: AskStore, card: string | undefined, now: number, questions = [q()]) {
  const r = dropRepeatedQuestions(questions, s.openSets(undefined, now), s.answeredSets(), card, "ch-new", now);
  s.noteStandIns(r.repeated, card);
  return r;
}
/** The owner taps option `pick` of a menu; the repeats close with it. */
function tap(s: AskStore, set: AskSet, at: number, pick = "0", qi = 0) {
  s.answer(AskStore.customId(set.setId, qi), [pick], at);
  return s.answerRepeats(set.setId, at);
}
const open = (s: AskStore, set: AskSet) => s.openSets(undefined, T + 1).find((x) => x.setId === set.setId);

describe("path 1: the question of card-b is linked to a menu without a card", () => {
  const setup = () => {
    const s = new AskStore();
    const a = menu(s, "a", "card-a", T);
    const x = menu(s, "x", undefined, T + 1);
    const r = ask(s, "card-b", T + 2);
    return { s, a, x, r };
  };
  test("the menu records card-b", () => {
    const { s, x, r } = setup();
    expect(r.keep).toEqual([]);
    expect(r.repeated[0]).toMatchObject({ messageId: "m-x-0", standIn: { setId: x.setId, questionId: "q1" } });
    expect(open(s, x)?.standsFor).toEqual({ q1: ["card-b"] });
  });
  test("the answer of card-a neither fills nor closes it, also not in the sweep", () => {
    const { s, a, x } = setup();
    expect(tap(s, a, T + 10)).toEqual({ closed: [], filled: [], unsent: [] });
    expect(s.sweepRepeats(T + 20)).toEqual({ closed: [], duplicates: [], filled: [], unsent: [] });
    expect(open(s, x)).toMatchObject({ answers: {}, status: "open" });
  });
  test("the owner's own answer on it covers every open repeat", () => {
    const { s, a, x } = setup();
    expect(tap(s, x, T + 10).closed.map((c) => c.setId)).toEqual([a.setId]);
    expect(ask(s, "card-b", T + 11).repeated[0]).toMatchObject({ answered: true, answer: ["Merge it"] });
  });
  test("an answer of card-b itself fills it", () => {
    const { s, x } = setup();
    const b = menu(s, "b", "card-b", T + 3);
    expect(tap(s, b, T + 10).closed.map((c) => c.setId)).toEqual([x.setId]);
  });
  test("two cards on it: one of them does not close it", () => {
    const { s, a, x } = setup();
    ask(s, "card-a", T + 3);
    s.standFor(x.setId, "q1", ["card-a"]);
    expect(open(s, x)?.standsFor?.q1).toEqual(["card-b", "card-a"]);
    expect(tap(s, a, T + 10).closed).toEqual([]);
  });
  test("card-a asks again: it gets its own answer, not a link to the menu that waits for card-b", () => {
    const { s, a, x } = setup();
    tap(s, a, T + 10);
    expect(ask(s, "card-a", T + 11).repeated).toEqual([{ question: TEXT, messageId: "m-a-0", channelId: "ch-a", answered: true, answer: ["Merge it"] }]);
    // The owner answers the other menu differently later: card-a still keeps its own answer.
    tap(s, x, T + 20, "1");
    expect(ask(s, "card-a", T + 21).repeated[0]?.answer).toEqual(["Merge it"]);
    expect(ask(s, "card-b", T + 22).repeated[0]?.answer).toEqual(["Wait"]);
  });
  test("card-a asks again: an answer older than the open menu, or to another text with the same id, does not count", () => {
    const { s, a, x } = setup();
    tap(s, a, T); // answered before the other menu was posted
    expect(ask(s, "card-a", T + 11).repeated[0]).toMatchObject({ messageId: "m-x-0", standIn: { setId: x.setId } });
    const s2 = new AskStore();
    const pr = (n: number) => [q({ id: "merge", question: `Should I merge PR ${n}?` })];
    const a41 = menu(s2, "a41", "card-a", T, pr(41));
    menu(s2, "x42", undefined, T + 1, pr(42));
    ask(s2, "card-b", T + 2, pr(42));
    tap(s2, a41, T + 10);
    expect(ask(s2, "card-a", T + 11, pr(42)).repeated[0]?.messageId).toBe("m-x42-0");
    // The same when the other menu is answered, and when card-a's own menu for PR 41 is still open.
    const done = new AskStore(), both = new AskStore();
    const d41 = menu(done, "a41", "card-a", T, pr(41));
    const d42 = menu(done, "x42", undefined, T + 1, pr(42));
    done.standFor(d42.setId, "merge", ["card-b"]);
    tap(done, d41, T + 10, "1");
    tap(done, d42, T + 11);
    expect(ask(done, "card-a", T + 12, pr(42)).repeated[0]).toMatchObject({ messageId: "m-x42-0", answer: ["Merge it"] });
    menu(both, "a41", "card-a", T, pr(41));
    const b42 = menu(both, "x42", undefined, T + 1, pr(42));
    both.standFor(b42.setId, "merge", ["card-b"]);
    ask(both, "card-a", T + 2, pr(42));
    expect(open(both, b42)?.standsFor).toEqual({ merge: ["card-b", "card-a"] });
  });
  test("an open menu that stands for nobody is linked as before", () => {
    const s = new AskStore();
    const a = menu(s, "a", "card-a", T);
    menu(s, "x", undefined, T + 1);
    s.answer(AskStore.customId(a.setId, 0), ["0"], T + 10);
    expect(ask(s, "card-a", T + 11).repeated[0]).toMatchObject({ messageId: "m-x-0" });
  });
  test("only the question card-b asked is held; another question of the menu still gets its answer", () => {
    const s = new AskStore();
    const other = q({ id: "q2", question: "Which region should the copy use?" });
    const a = menu(s, "a", "card-a", T, [q(), other]);
    const x = menu(s, "x", undefined, T + 1, [q(), other]);
    ask(s, "card-b", T + 2);
    tap(s, a, T + 10);
    const r = tap(s, a, T + 11, "1", 1);
    expect(r.closed).toEqual([]);
    expect(open(s, x)?.answers).toEqual({ q2: ["Wait"] });
  });
});

describe("path 2: the sweep closes card-b's menu as a duplicate", () => {
  test("the kept menu takes over card-b and stays open after card-a's answer", () => {
    const s = new AskStore();
    const x = menu(s, "x", undefined, T);
    const b = menu(s, "b", "card-b", T + 1);
    expect(s.sweepRepeats(T + 5).duplicates.map((c) => c.setId)).toEqual([b.setId]);
    expect(open(s, x)?.standsFor).toEqual({ q1: ["card-b"] });
    const a = menu(s, "a", "card-a", T + 6);
    expect(tap(s, a, T + 10)).toEqual({ closed: [], filled: [], unsent: [] });
    expect(open(s, x)?.answers).toEqual({});
  });
  test("a menu that stands for card-b is no duplicate of card-a's menu", () => {
    const s = new AskStore();
    const a = menu(s, "a", "card-a", T);
    const x = menu(s, "x", undefined, T + 1);
    ask(s, "card-b", T + 2);
    expect(s.sweepRepeats(T + 5).duplicates).toEqual([]);
    expect([open(s, a), open(s, x)].every(Boolean)).toBe(true);
  });
  test("a duplicate without a card hands over the cards it stands for", () => {
    const s = new AskStore();
    const x2 = menu(s, "x2", undefined, T + 1);
    ask(s, "card-b", T + 2);
    const x1 = menu(s, "x1", undefined, T);
    expect(s.sweepRepeats(T + 5).duplicates.map((c) => c.setId)).toEqual([x2.setId]);
    expect(open(s, x1)?.standsFor).toEqual({ q1: ["card-b"] });
  });
});

test("a copy posted within 30 s that waits for card-b does not close with card-a's answer", () => {
  const s = new AskStore();
  const a = menu(s, "a", "card-a", T);
  const x = menu(s, "x", undefined, T + 1);
  const plain = menu(s, "p", undefined, T + 1);
  s.standFor(x.setId, "q1", ["card-b"]);
  s.answer(AskStore.customId(a.setId, 0), ["0"], T + 10);
  expect(s.closeCopies(a.setId, T + 10).map((c) => c.setId)).toEqual([plain.setId]);
  s.answer(AskStore.customId(x.setId, 0), ["0"], T + 11);
  expect(s.closedSet(x.setId)?.standsFor).toEqual({ q1: ["card-b"] });
});

test("a copy without a card that holds card-a's answer does not pass it on to a menu that waits for card-b", () => {
  const s = new AskStore();
  const a = menu(s, "a", "card-a", T);
  const y = menu(s, "y", undefined, T + 1);
  tap(s, a, T + 10);
  expect(s.closedSet(y.setId)?.answerCards).toEqual({ q1: "card-a" });
  const x = menu(s, "x", undefined, T + 11);
  s.standFor(x.setId, "q1", ["card-b"]);
  expect(s.sweepRepeats(T + 20).closed).toEqual([]);
  expect(s.closeCopies(y.setId, T + 20)).toEqual([]);
  expect(open(s, x)?.answers).toEqual({});
});

test("a set with a card, an owner-gate question and an asker without a card record nothing", () => {
  const s = new AskStore();
  const a = menu(s, "a", "card-a", T);
  s.standFor(a.setId, "q1", ["card-b"]);
  expect(open(s, a)?.standsFor).toBeUndefined();
  const x = menu(s, "x", undefined, T + 1);
  ask(s, undefined, T + 2);
  expect(open(s, x)?.standsFor).toBeUndefined();
  // The text of an owner-gate menu names its card: any card that posts it asks for the same decision.
  const gate = [q({ question: `[card-c] deploy the change → ${CARD_GATE_QUESTION}` })];
  const g = menu(s, "g", undefined, T + 3, gate);
  expect(ask(s, "sweep-job", T + 4, gate).repeated[0]?.messageId).toBe("m-g-0");
  const g2 = menu(s, "g2", "sweep-job", T + 5, gate);
  expect(s.sweepRepeats(T + 6).duplicates.map((c) => c.setId)).toContain(g2.setId);
  expect(open(s, g)?.standsFor).toBeUndefined();
});

test("a newer retry of card-a does not supersede a menu that waits for card-b", () => {
  const options = ["Merge the release branch", "Wait for the next build"];
  const old = { setId: "x", channelId: "c", questions: [{ id: "q1", question: "Should I merge the release branch now?", options }], createdAt: T, messageIds: { "0": "1" } };
  const retry = { ...old, setId: "a", card: "card-a", createdAt: T + 10, messageIds: { "0": "2" }, answered: true, answeredAt: T + 20, answers: { q1: [options[0]!] } };
  const run = (standsFor?: Record<string, string[]>) => {
    const x = { ...old, ...(standsFor ? { standsFor } : {}) };
    return [...supersededSets([x], [x, retry], [])];
  };
  expect(run()).toEqual(["x"]);
  expect(run({ q1: ["card-a"] })).toEqual(["x"]);
  expect(run({ q1: ["card-b"] })).toEqual([]);
});

test("POST /asks/close: a newer menu of another card does not replace it", () => {
  const s = new AskStore();
  const x = menu(s, "x", undefined, T, [q()], "c");
  s.standFor(x.setId, "q1", ["card-b"]);
  const a = menu(s, "a", "card-a", T + 1, [q()], "c");
  expect(replacedBy(open(s, x)!, s.openSets())).toBeUndefined();
  s.close([a.setId]);
  const b = menu(s, "b", "card-b", T + 3, [q()], "c");
  expect(replacedBy(open(s, x)!, s.openSets())?.setId).toBe(b.setId);
});

test("standsFor survives a restart and the close", () => {
  const dir = mkdtempSync(join(tmpdir(), "ask-stands-"));
  try {
    const at = Date.now();
    const s = new AskStore(dir);
    const x = menu(s, "x", undefined, at);
    ask(s, "card-b", at + 1);
    const again = new AskStore(dir);
    expect(again.openSets()[0]?.standsFor).toEqual({ q1: ["card-b"] });
    again.close([x.setId]);
    expect(new AskStore(dir).closedSet(x.setId)?.standsFor).toEqual({ q1: ["card-b"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main.ts records the asking card right after the repeat check, and hands a voice offer's cards to its posted copy", () => {
  const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  expect(src).toContain("standsFor: asks.closedSet(a.setId)?.standsFor"); // the posted copy of a voice offer
  expect(src).toContain("for (const [qid, cards] of Object.entries(sink?.standsFor ?? {})) asks.standFor(set.setId, qid, cards);");
  expect(src).toMatch(/dropRepeatedQuestions\([^\n]+\n\s*asks\.noteStandIns\(d\.repeated, sink\?\.card\)/);
});
