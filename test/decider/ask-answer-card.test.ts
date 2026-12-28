// Card ask-copy-without-card-passes-answer: a copy of a plain menu without a card keeps the card of the answer that
// filled it (answerCards), so it never passes that answer on to the same question of another card.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, dropRepeatedQuestions, type AskQuestion } from "../../src/ask/ask.ts";
import { CARD_GATE_QUESTION } from "../../src/ask/card-gate.ts";
import { findAnswered, REASK_WINDOW_MS } from "../../src/ask/reask.ts";
import { supersededSets, type AskSetLite } from "../../src/board/needsyou.ts";

const CH = "1450000000020971520";
const HOUR = 3_600_000;
const merge = (id = "q1"): AskQuestion => ({ id, question: "Should I merge it now?", options: ["Merge", "Wait"], multi: false });
const deploy = (id = "q2"): AskQuestion => ({ id, question: "Should I deploy it now?", options: ["Deploy", "Hold"], multi: false });
// Enough topic words for the word comparison (findAnswered).
const view = (): AskQuestion => ({ id: "q1", question: "Build the live view in the dashboard and the browser extension now?", options: ["Build it now", "Backlog it", "Drop the idea"], multi: false });

/** One set per entry, posted `gap` ms apart. */
function post(s: AskStore, menus: [AskQuestion[], string?][], gap = 1): string[] {
  return menus.map(([qs, card], i) => {
    const set = s.create(CH, qs, 1000 + i * gap);
    qs.forEach((_, qi) => s.recordMessage(set.setId, qi, `15590000000000${i}0${qi}`));
    if (card) s.setCard(set.setId, card);
    return set.setId;
  });
}
const tap = (s: AskStore, id: string, qi: number, pick: string, at: number) => s.answer(AskStore.customId(id, qi), [pick], at);
const isOpen = (s: AskStore, id: string) => s.openSets(undefined, 3000).some((x) => x.setId === id);
const posts = (s: AskStore, q: AskQuestion, card?: string) => dropRepeatedQuestions([q], s.openSets(undefined, 3000), s.answeredSets(), card, CH, 3000).keep.length === 1;

describe("a copy without a card keeps the source card of its answer", () => {
  test("the answer for card-a fills the copy, and no sweep passes it on to card-b", () => {
    const s = new AskStore();
    const [a, copy, b, a2] = post(s, [[[merge()], "card-a"], [[merge()]], [[merge()], "card-b"], [[merge()], "card-a"]]);
    tap(s, a!, 0, "0", 2000);
    expect(s.answerRepeats(a!, 2100).closed.map((c) => c.setId)).toEqual([copy!, a2!]);
    expect(s.closedSet(copy!)).toMatchObject({ answers: { q1: ["Merge"] }, answerCards: { q1: "card-a" } });
    expect(s.closedSet(copy!)!.card).toBeUndefined();
    expect(s.closedSet(a2!)!.answerCards).toBeUndefined();
    s.sweepRepeats(2200);
    s.sweepRepeats(2300);
    expect(isOpen(s, b!)).toBe(true);
    expect(s.openSets(undefined, 3000)[0]!.answers).toEqual({});
  });

  test("a second copy gets the source card too; a later menu of card-a is still filled", () => {
    const s = new AskStore();
    const [a, copy] = post(s, [[[merge()], "card-a"], [[merge()]]]);
    tap(s, a!, 0, "0", 2000);
    s.answerRepeats(a!, 2100);
    s.forgetClosed(a!);
    const [copy2, b, a2] = post(s, [[[merge()]], [[merge()], "card-b"], [[merge()], "card-a"]]);
    expect(s.answerRepeats(copy!, 2200).closed.map((c) => c.setId)).toEqual([copy2!, a2!]);
    s.forgetClosed(copy!);
    s.sweepRepeats(2300);
    expect(s.closedSet(copy2!)!.answerCards).toEqual({ q1: "card-a" });
    expect(isOpen(s, b!)).toBe(true);
  });

  test("a new menu of card-b is posted; card-a and a menu without a card are repeats", () => {
    const s = new AskStore();
    const [a, copy] = post(s, [[[merge()], "card-a"], [[merge()]]]);
    tap(s, a!, 0, "0", 2000);
    s.answerRepeats(a!, 2100);
    s.forgetClosed(a!); // only the copy is left
    expect(s.closedSet(copy!)).not.toBeNull();
    expect(posts(s, merge(), "card-b")).toBe(true);
    expect(posts(s, merge(), "card-a")).toBe(false);
    expect(posts(s, merge())).toBe(false);
  });

  test("the word comparison reads the source card", () => {
    const s = new AskStore();
    const [a] = post(s, [[[view()], "card-a"], [[view()]]]);
    tap(s, a!, 0, "0", 2000);
    s.answerRepeats(a!, 2100);
    s.forgetClosed(a!);
    const earlier = s.answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(earlier.map((e) => e.card)).toEqual(["card-a"]);
    expect(findAnswered({ ...view(), card: "card-b" }, earlier, 3000)).toBeNull();
    expect(findAnswered({ ...view(), card: "card-a" }, earlier, 3000)).not.toBeNull();
  });

  test("a reply without a pick: the closed copy keeps the source card for each question", () => {
    const s = new AskStore();
    const [a, copy, b] = post(s, [[[merge()], "card-a"], [[merge()]], [[merge()], "card-b"]]);
    s.markAnswered([s.setById(a!)!.messageIds!["0"]], "reply", 2000, "Yes, merge it");
    expect(s.closeCopies(a!, 2100).map((c) => c.setId)).toEqual([copy!]);
    expect(s.closedSet(copy!)!.answerCards).toEqual({ q1: "card-a" });
    // The copy closes the answered menu of card-a (a reply leaves it in the open list), not the menu of card-b.
    expect(s.closeCopies(copy!, 2200).map((c) => c.setId)).toEqual([a!]);
    expect(isOpen(s, b!)).toBe(true);
    s.close([b!], "closed", 2300);
    s.forgetClosed(a!);
    expect(dropRepeatedQuestions([merge()], [], s.answeredSets(), "card-b", CH, 3000).keep).toHaveLength(1);
    expect(dropRepeatedQuestions([merge()], [], s.answeredSets(), "card-a", CH, 3000).keep).toHaveLength(0);
  });

  test("one copy can hold the answers of two cards", () => {
    const s = new AskStore();
    const [a, b, copy] = post(s, [[[merge()], "card-a"], [[deploy("q1")], "card-b"], [[merge(), deploy()]]]);
    tap(s, a!, 0, "0", 2000);
    expect(s.answerRepeats(a!, 2100).filled.map((f) => f.setId)).toEqual([copy!]);
    // The part-filled open copy does not pass it on.
    expect(posts(s, merge(), "card-b")).toBe(true);
    tap(s, b!, 0, "1", 2200);
    expect(s.answerRepeats(b!, 2300).closed.map((c) => c.setId)).toEqual([copy!]);
    expect(s.closedSet(copy!)!.answerCards).toEqual({ q1: "card-a", q2: "card-b" });
    const [a2, b2] = post(s, [[[deploy()], "card-a"], [[merge()], "card-b"]]);
    s.sweepRepeats(2400);
    expect([isOpen(s, a2!), isOpen(s, b2!)]).toEqual([true, true]);
  });

  test("a question back on the copy, then a real reply: the pick of card-a keeps its source card", () => {
    const s = new AskStore();
    const [a, copy, b] = post(s, [[[merge()], "card-a"], [[merge()]], [[merge()], "card-b"]]);
    const menu = s.setById(copy!)!.messageIds!["0"];
    s.markAnswered([menu], "reply", 1500, "What do you mean?");
    tap(s, a!, 0, "0", 2000);
    s.answerRepeats(a!, 2100);
    s.markAnswered([menu], "reply", 200_000, "No, wait with it");
    expect(s.closedSet(copy!)).toMatchObject({ answers: { q1: ["Merge"] }, answerCards: { q1: "card-a" } });
    expect(s.answerRepeats(copy!, 200_100).closed).toHaveLength(0);
    expect(isOpen(s, b!)).toBe(true);
  });

  test("the Needs-you check does not close the menu of card-b through the copy", () => {
    const run = (withA: boolean) => {
      const s = new AskStore();
      const [b, copy, a] = post(s, [[[view()], "card-b"], [[view()]], [[view()], "card-a"]]);
      tap(s, withA ? a! : copy!, 0, "0", 2000);
      if (withA) s.answerRepeats(a!, 2100);
      const open = s.openSets(undefined, 3000).filter((x) => x.setId === b) as AskSetLite[];
      return supersededSets(open, [...open, ...(s.closedSets(3000) as AskSetLite[])], []).size;
    };
    expect(run(true)).toBe(0);
    // The owner's own answer without a card still closes it.
    expect(run(false)).toBe(1);
  });

  test("an own answer that replaces a copied one replaces its source card on other copies too", () => {
    const s = new AskStore();
    const [a, copy, copy2] = post(s, [[[merge()], "card-a"], [[merge(), deploy()]], [[merge(), deploy()]]]);
    tap(s, a!, 0, "0", 2000);
    s.answerRepeats(a!, 2100);
    expect(s.setById(copy2!)!.answerCards).toEqual({ q1: "card-a" });
    tap(s, copy!, 0, "1", 2200);
    tap(s, copy!, 1, "0", 2300);
    expect(s.closeCopies(copy!, 2400)[0]).toMatchObject({ setId: copy2!, answers: { q1: ["Wait"], q2: ["Deploy"] } });
    expect(s.closedSet(copy2!)!.answerCards ?? {}).toEqual({});
  });

  test("the source card survives a restart of the bot", () => {
    const dir = mkdtempSync(join(tmpdir(), "answer-card-"));
    try {
      const file = join(dir, "asks.json");
      const now = Date.now();
      const s = new AskStore(file);
      const [a, copy, b] = ["card-a", undefined, "card-b"].map((card, i) => {
        const set = s.create(CH, [merge()], now - HOUR + i);
        if (card) s.setCard(set.setId, card);
        return set.setId;
      });
      tap(s, a!, 0, "0", now - 1000);
      s.answerRepeats(a!, now - 900);
      const t = new AskStore(file);
      expect(t.closedSet(copy!)!.answerCards).toEqual({ q1: "card-a" });
      t.sweepRepeats(now);
      expect(t.openSets(undefined, now).map((x) => x.setId)).toEqual([b!]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("answers that keep their reach", () => {
  test("the owner's own tap on a menu without a card covers every card", () => {
    const s = new AskStore();
    const [copy, a, b] = post(s, [[[merge()]], [[merge()], "card-a"], [[merge()], "card-b"]]);
    tap(s, copy!, 0, "0", 2000);
    expect(s.closedSet(copy!)!.answerCards).toBeUndefined();
    expect(s.answerRepeats(copy!, 2100).closed.map((c) => c.setId)).toEqual([a!, b!]);
  });

  test("a reply to a menu without a card closes the copies of every card", () => {
    const s = new AskStore();
    const [src, a, b] = post(s, [[[merge()]], [[merge()], "card-a"], [[merge()], "card-b"]]);
    s.markAnswered([s.setById(src!)!.messageIds!["0"]], "reply", 2000, "Yes, merge it");
    expect(s.closeCopies(src!, 2100).map((c) => c.setId)).toEqual([a!, b!]);
  });

  test("an own answer on a part-filled copy removes the source card of that question", () => {
    const s = new AskStore();
    const [a, copy, b] = post(s, [[[merge()], "card-a"], [[merge(), deploy()]], [[merge()], "card-b"]]);
    tap(s, a!, 0, "0", 2000);
    s.answerRepeats(a!, 2100);
    tap(s, copy!, 0, "1", 2200);
    tap(s, copy!, 1, "0", 2300);
    expect(s.closedSet(copy!)!.answerCards ?? {}).toEqual({});
    expect(s.answerRepeats(copy!, 2400).closed.map((c) => [c.setId, c.answers])).toEqual([[b!, { q1: ["Wait"] }]]);
  });

  test("an owner-gate menu stores no source card: the same text is one decision", () => {
    const gate = (): AskQuestion => ({ id: "d1", question: `[card-x] needs a login → ${CARD_GATE_QUESTION}`, options: ["Approve", "Keep it parked"], multi: false });
    const s = new AskStore();
    const [a, copy, b] = post(s, [[[gate()], "job-a"], [[gate()]], [[gate()], "job-b"]]);
    tap(s, a!, 0, "0", 2000);
    expect(s.closeCopies(a!, 2100).map((c) => c.setId)).toEqual([copy!, b!]);
    expect(s.closedSet(copy!)!.answerCards).toBeUndefined();
  });
});
