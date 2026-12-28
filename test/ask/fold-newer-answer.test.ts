// Card ask-fold-newer-answer-wins: two half-open menus with the same open question. The menu with the owner's newest
// responses stays, an ask-back stays open, and no response is lost (src/ask/foldstate.ts).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, type AskQuestion, type AskSet, dropRepeatedQuestions } from "../../src/ask/ask.ts";
import { closeRefusal, replacedBy } from "../../src/ask/closeguard.ts";
import { responseTime } from "../../src/ask/foldstate.ts";
import { OwnerQuestions } from "../../src/main/owner-questions.ts";

const T = Date.now() - 100_000;
const merge: AskQuestion = { id: "q1", question: "Should I merge the branch now?", options: ["Merge it", "Wait"], multi: false };
const region: AskQuestion = { id: "q2", question: "Which region should the copy use?", options: ["Europe", "Asia"], multi: false };
const BACK = "what do you mean?";
const B = { card: "card-b" };

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "fold-newer-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Menu = { card?: string; ch?: string; questions?: AskQuestion[]; at?: number };
/** Its messages are `<mid>0`, `<mid>1`. Its first question is a fresh decision, so an earlier answer never fills it. */
function menu(s: AskStore, mid: string, at: number, { card, ch = "c", questions = [merge, region] }: Menu = {}, fresh = true): AskSet {
  const set = s.create(ch, questions, at);
  if (card) s.setCard(set.setId, card);
  questions.forEach((_q, i) => s.recordMessage(set.setId, i, `${mid}${i}`));
  if (fresh) s.markReposted(set.setId, [questions[0]!.id]);
  return set;
}
/** The owner picks an option (a number), or types a text under ✏️ Other. */
const respond = (s: AskStore, set: AskSet, qi: number, how: number | string, at: number) => {
  const id = AskStore.customId(set.setId, qi);
  return typeof how === "number" ? s.answer(id, [String(how)], at) : s.answer(id, [], at, how);
};
const open = (s: AskStore, set: AskSet) => s.openSets().find((x) => x.setId === set.setId);
/** Menu X, a later menu D, and the owner's response to the first question of each. */
function pair(x: Menu & { how: number | string; at: number }, d: Menu & { how: number | string; at: number }, s = new AskStore()) {
  const mx = menu(s, "x", T, x), md = menu(s, "d", T + 1, d);
  for (const [m, r] of [[mx, x], [md, d]] as const) respond(s, m, 0, r.how, r.at);
  return { s, x: mx, d: md };
}
const swept = (s: AskStore) => s.sweepRepeats(T + 30).duplicates.map((c) => c.setId);

describe("two menus of one asker: the one with the newest response stays", () => {
  test("a newer answer on the duplicate wins", () => {
    const { s, x, d } = pair({ how: 0, at: T + 10, ...B }, { how: 1, at: T + 20, ...B });
    expect(swept(s)).toEqual([x.setId]);
    respond(s, d, 1, 0, T + 40);
    expect(s.answeredCards()).toMatchObject([{ setId: d.setId, card: "card-b", folded: ["x0", "x1"] }]);
    expect(s.foldedAnswers()).toEqual(new Map([["x0", "Wait; Europe"], ["x1", "Wait; Europe"]])); // a card that links X
  });
  test("a newer answer on the kept menu stays", () => {
    const { s, x, d } = pair({ how: 0, at: T + 20, ...B }, { how: 1, at: T + 10, ...B });
    expect(swept(s)).toEqual([d.setId]);
    expect(open(s, x)?.answers).toEqual({ q1: ["Merge it"] });
  });
  test("a newer ask-back stays open: the card does not move, and a follow-up menu posts", () => {
    const { s, x, d } = pair({ how: 0, at: T + 10, ...B }, { how: BACK, at: T + 20, ...B });
    expect(swept(s)).toEqual([x.setId]);
    respond(s, d, 1, 0, T + 40);
    expect([s.answeredCards(), s.foldedAnswers().size]).toEqual([[], 0]);
    const { keep } = dropRepeatedQuestions([merge, region], s.openSets(), s.answeredSets(), "card-b", "c");
    expect(keep.map((q) => q.id)).toEqual(["q1"]);
  });
  test("an answer after an ask-back wins", () => {
    const { s, x, d } = pair({ how: BACK, at: T + 10, ...B }, { how: 1, at: T + 20, ...B });
    expect(swept(s)).toEqual([x.setId]);
    respond(s, d, 1, 0, T + 40);
    expect(s.answeredCards().map((r) => r.card)).toEqual(["card-b"]);
  });
  test("three menus: the newest answer stays, also after a restart", () => {
    const dir = tmp(), s = new AskStore(dir);
    const { d } = pair({ how: 0, at: T + 10, ...B }, { how: 1, at: T + 20, ...B }, s);
    respond(s, menu(s, "y", T + 2, B), 0, 0, T + 15);
    expect(swept(s)).toHaveLength(2);
    expect(new AskStore(dir).openSets().map((o) => [o.setId, o.answers, o.folded])).toEqual([[d.setId, { q1: ["Wait"] }, ["x0", "x1", "y0", "y1"]]]);
  });
  test("each menu has the newest answer to another question: both stay", () => {
    const third: AskQuestion = { id: "q3", question: "Which name should the bucket get?", options: ["Main", "Dev"], multi: false };
    const s = new AskStore(), m = { ...B, questions: [merge, region, third] };
    const x = menu(s, "x", T, m), d = menu(s, "d", T + 1, m);
    for (const o of [x, d]) s.markReposted(o.setId, ["q2"]);
    respond(s, x, 0, 0, T + 10); respond(s, d, 0, 1, T + 20);
    respond(s, d, 1, 0, T + 11); respond(s, x, 1, 1, T + 21);
    expect(swept(s)).toEqual([]);
  });
  test("the same answer on both: the oldest stays, as before", () => {
    const { s, d } = pair({ how: 0, at: T + 10 }, { how: 0, at: T + 20, ...B });
    expect(swept(s)).toEqual([d.setId]);
  });
  test("menus without a card: one channel is one asker", () => {
    const same = pair({ how: 0, at: T + 10 }, { how: 1, at: T + 20 });
    expect(swept(same.s)).toEqual([same.x.setId]);
    const other = pair({ how: 0, at: T + 10 }, { how: 1, at: T + 20, ch: "c2" });
    expect(swept(other.s)).toEqual([]);
  });
  test("a duplicate without a posted menu never takes the place of a posted one", () => {
    const s = new AskStore(), x = menu(s, "x", T, B), d = s.create("c", [merge, region], T + 1);
    s.setCard(d.setId, "card-b");
    s.markReposted(d.setId, ["q1"]);
    respond(s, x, 0, 0, T + 10);
    respond(s, d, 0, 1, T + 20);
    expect(swept(s)).toEqual([]);
  });
});

describe("other askers: both menus stay and each card gets its own answer", () => {
  for (const [name, how, at] of [["newer answer", 1, T + 20], ["older answer", 1, T + 5], ["newer ask-back", BACK, T + 20]] as const)
    test(name, () => {
      const { s, x, d } = pair({ how: 0, at: T + 10 }, { how, at, ...B });
      for (const q of ["q1", "q2"]) s.standFor(x.setId, q, ["card-a"]);
      expect(swept(s)).toEqual([]);
      respond(s, x, 1, 0, T + 40); // one tap: a menu without a card answers for everybody who waits
      const r = s.answerRepeats(x.setId, T + 41);
      expect(r.unsent.map((c) => c.setId)).toEqual([d.setId]); // the job of D gets its own turn
      expect(s.closedSet(x.setId)?.answer).toBe("Merge it; Europe");
      expect(s.closedSet(d.setId)?.answer).toBe(how === 1 ? "Wait; Europe" : `Other: ${BACK}; Europe`);
      expect(s.answeredCards().map((c) => [c.card, c.setId])).toEqual([["card-a", x.setId], ...(how === 1 ? [["card-b", d.setId]] : [])]);
    });
  test("an answer to a question the other menu does not ask", () => {
    const s = new AskStore(), x = menu(s, "x", T, { questions: [region] }), d = menu(s, "d", T + 1, B, false);
    s.standFor(x.setId, "q2", ["card-a"]);
    respond(s, d, 0, 1, T + 10);
    expect(swept(s)).toEqual([]);
    respond(s, x, 0, 0, T + 40);
    expect(s.answerRepeats(x.setId, T + 41).unsent.map((c) => c.answer)).toEqual(["Wait; Europe"]);
  });
  test("a copy without an answer of its own sends no turn", () => {
    const s = new AskStore(), x = menu(s, "x", T, {}, false), d = menu(s, "d", T + 1, B, false);
    respond(s, x, 0, 0, T + 10);
    s.answerRepeats(x.setId, T + 11);
    respond(s, x, 1, 0, T + 20);
    const r = s.answerRepeats(x.setId, T + 21);
    expect([r.closed.map((c) => c.setId), r.unsent]).toEqual([[d.setId], []]);
  });
  test("neither does a copy with an answer from a third menu", () => {
    const s = new AskStore(), z = menu(s, "z", T, { ch: "c3", questions: [merge] }), x = menu(s, "x", T + 1, { questions: [region] }), d = menu(s, "d", T + 2, B, false);
    s.standFor(x.setId, "q2", ["card-a"]);
    respond(s, z, 0, 0, T + 10);
    s.answerRepeats(z.setId, T + 11);
    respond(s, x, 0, 0, T + 20);
    const r = s.answerRepeats(x.setId, T + 21);
    expect([r.closed.map((c) => [c.setId, c.answer]), r.unsent]).toEqual([[[d.setId, "Merge it; Europe"]], []]);
  });
});

test("the menu that also asks an answered question stays", () => {
  const s = new AskStore(), x = menu(s, "x", T, { ...B, questions: [region] }), d = menu(s, "d", T + 1, B, false);
  respond(s, d, 0, 1, T + 10);
  expect(swept(s)).toEqual([x.setId]);
  expect(open(s, d)?.answers).toEqual({ q1: ["Wait"] });
});
test("a question that says it is new is no copy of an open or answered one", () => {
  const fresh = (q: AskQuestion) => ({ ...q, id: `stable-${q.id}`, question: `New question (not the earlier menu): ${q.question}` });
  const old = (q: AskQuestion) => ({ ...q, id: `stable-${q.id}` });
  const s = new AskStore();
  menu(s, "x", T, { ...B, questions: [old(region)] });
  menu(s, "d", T + 1, { ...B, questions: [fresh(region)] });
  const s2 = pair({ how: 0, at: T + 10, ...B, questions: [old(merge), region] }, { how: 1, at: T + 20, ...B, questions: [fresh(merge), region] }).s;
  expect([swept(s), swept(s2)]).toEqual([[], []]);
});

describe("typed ask-backs (no stored answer)", () => {
  for (const [name, at, stays] of [["newer than the answer", T + 20, "d"], ["older than the answer", T + 5, "x"]] as const)
    test(name, () => {
      const s = new AskStore(), x = menu(s, "x", T, B), d = menu(s, "d", T + 1, B, false);
      respond(s, x, 0, 0, T + 10);
      s.markAnswered(["d0"], "reply", at, BACK);
      expect(swept(s)).toEqual([stays === "d" ? x.setId : d.setId]);
      if (stays === "d") expect(open(s, d)).toMatchObject({ answers: {}, clarify: { q1: BACK } });
    });
  test("another card: an older answer of a closed menu does not fill the question either", () => {
    const s = new AskStore(), x = menu(s, "x", T), d = menu(s, "d", T + 1, B, false);
    respond(s, x, 0, 0, T + 10);
    s.markAnswered(["d0"], "reply", T + 20, BACK);
    expect(swept(s)).toEqual([]);
    respond(s, x, 1, 0, T + 40);
    s.answerRepeats(x.setId, T + 41);
    s.sweepRepeats(T + 50); // the closed menu keeps the time of each answer
    expect(open(s, d)).toMatchObject({ answers: { q2: ["Europe"] }, clarify: { q1: BACK } });
    expect(s.answeredCards()).toEqual([]);
  });
  test("the question has no response on the older menu: the menu with the ask-back stays", () => {
    const s = new AskStore(), x = menu(s, "x", T, B), d = menu(s, "d", T + 1, B);
    s.markAnswered(["d0"], "reply", T + 20, BACK);
    expect(swept(s)).toEqual([x.setId]);
    expect(open(s, d)).toMatchObject({ answers: {}, clarify: { q1: BACK } });
  });
  test("a menu that asks only one of the questions does not wait for the other", () => {
    const s = new AskStore();
    menu(s, "x", T, B, false);
    menu(s, "d", T + 1, { ...B, questions: [region] }, false);
    s.markAnswered(["x0"], "reply", T + 20, BACK);
    expect(swept(s)).toEqual([]);
  });
  test("the time of a response is the last turn into or out of an ask-back", () => {
    const s = new AskStore(), x = menu(s, "x", T, B);
    const at = (text: string, ms: number) => { s.markAnswered(["x0"], "reply", ms, text); return responseTime(open(s, x)!, 0)?.at; };
    expect([at(BACK, T + 10), at("Merge it", T + 20), at("thanks", T + 25)]).toEqual([T + 10, T + 20, T + 20]);
  });
});

test("closeCopies: a copy with another answer of the owner keeps it", () => {
  const { s, x, d } = pair({ how: 0, at: T + 10 }, { how: 1, at: T + 20, ...B });
  respond(s, x, 1, 0, T + 40);
  expect(s.closeCopies(x.setId, T + 41)).toEqual([]);
  expect(s.answerRepeats(x.setId, T + 42).unsent.map((c) => [c.setId, c.answer])).toEqual([[d.setId, "Wait; Europe"]]);
});

test("closeCopies: a newer typed ask-back stays open, an older one closes", () => {
  for (const [at, closed] of [[T + 20, 0], [T + 5, 1]] as const) {
    const s = new AskStore(), x = menu(s, "x", T), d = menu(s, "d", T + 1, B);
    respond(s, x, 0, 0, T + 10);
    s.markAnswered(["d0"], "reply", at, BACK);
    respond(s, x, 1, 0, T + 40);
    expect(s.closeCopies(x.setId, T + 41)).toHaveLength(closed);
    expect(Boolean(open(s, d))).toBe(!closed);
  }
});
test("closeCopies: a half-open menu closes no copy", () => {
  const s = new AskStore(), x = menu(s, "x", T);
  menu(s, "d", T + 1, B);
  respond(s, x, 0, 0, T + 10);
  expect(s.closeCopies(x.setId, T + 11)).toEqual([]);
});
test("the menu the owner taps stays: an older copy that got its answer from there closes", () => {
  const s = new AskStore(), x = menu(s, "x", T, B, false), d = menu(s, "d", T + 1, B, false);
  respond(s, d, 0, 1, T + 10);
  expect(swept(s)).toEqual([x.setId]);
  expect(open(s, d)?.answers).toEqual({ q1: ["Wait"] });
});
test("a card that waits only for an answered question is not dropped by the fold", () => {
  const third: AskQuestion = { id: "q3", question: "Which name should the bucket get?", options: ["Main", "Dev"], multi: false };
  const s = new AskStore(), x = menu(s, "x", T), d = menu(s, "d", T + 1, { ...B, questions: [merge, region, third] });
  s.standFor(x.setId, "q1", ["card-a"]);
  respond(s, x, 0, 0, T + 10);
  respond(s, d, 0, 0, T + 20);
  respond(s, d, 2, 0, T + 21);
  expect(swept(s)).toEqual([]);
  respond(s, d, 1, 0, T + 40);
  s.answerRepeats(d.setId, T + 41);
  expect(s.answeredCards().map((r) => r.card).sort()).toEqual(["card-a", "card-b"]);
});
test("`responded` stays the owner's actions on that menu: copies and closed menus use responseTimes", () => {
  const s = new AskStore(), third = { ...region, id: "q3", question: "Which name should the bucket get?" };
  const x = menu(s, "x", T, B, false), d = menu(s, "d", T + 1, { ...B, questions: [merge, region, third] }, false);
  respond(s, x, 0, 0, T + 10);
  s.answerRepeats(x.setId, T + 90);
  expect([open(s, d)?.responded, open(s, d)?.responseTimes]).toEqual([undefined, { "0": { at: T + 10, copy: true } }]);
  s.close([x.setId], "asked-again", T + 91);
  expect(s.closedSet(x.setId)).toMatchObject({ responseTimes: { "0": { at: T + 10 } } });
  expect("responded" in s.closedSet(x.setId)!).toBe(false);
});

test("generic ids: the same answer to another question is no reason to send no turn", () => {
  const one = (q: AskQuestion, id: string) => ({ ...q, id, options: ["Yes", "No"] });
  const s = new AskStore(), x = menu(s, "x", T, { questions: [one(region, "q1")] }, false), d = menu(s, "d", T + 1, { ...B, questions: [one(merge, "q1"), one(region, "q2")] }, false);
  respond(s, d, 0, 0, T + 10);
  respond(s, x, 0, 0, T + 20);
  expect(s.answerRepeats(x.setId, T + 21).unsent.map((c) => [c.setId, c.answer])).toEqual([[d.setId, "Yes; Yes"]]);
});
test("a new question under the id of an earlier one has its own answer", () => {
  const ask = (id: string, question: string): AskQuestion => ({ id, question, options: ["Yes", "No"], multi: false });
  const s = new AskStore(), x = menu(s, "x", T, { ...B, questions: [ask("rebuild", "Rebuild the index?"), ask("merge", "Merge?")] }, false);
  const d = menu(s, "d", T + 1, { ...B, questions: [ask("rebuild", "New question (not the earlier menu): Rebuild the archive index?"), ask("merge", "Merge?")] }, false);
  respond(s, d, 0, 0, T + 10);
  respond(s, x, 0, 0, T + 20);
  respond(s, x, 1, 0, T + 21);
  expect(s.answerRepeats(x.setId, T + 22).unsent.map((c) => c.setId)).toEqual([d.setId]);
});
test("a card with its own answer does not wait for the menu that takes over", () => {
  const s = new AskStore(), x = menu(s, "x", T, {}, false), own = menu(s, "o", T + 1, { card: "card-c", questions: [region] }, false);
  s.standFor(x.setId, "q2", ["card-c", "card-e"]);
  respond(s, own, 0, 0, T + 5);
  const d = menu(s, "d", T + 10, {}, false);
  s.markReposted(d.setId, ["q2"]); // the answer of card-c does not fill it
  respond(s, d, 0, 0, T + 20);
  expect(swept(s)).toEqual([x.setId]);
  expect(open(s, d)?.standsFor).toEqual({ q2: ["card-e"] });
});
test("closeCopies keeps the time of each answer, so a newer ask-back on a third menu stays", () => {
  const s = new AskStore(), x = menu(s, "x", T), d = menu(s, "d", T + 1, { ch: "c2" }), e = menu(s, "e", T + 2, { ch: "c3" }, false);
  respond(s, x, 0, 0, T + 10);
  s.markAnswered(["e0"], "reply", T + 20, BACK);
  respond(s, x, 1, 0, T + 40);
  expect(s.closeCopies(x.setId, T + 41).map((c) => [c.setId, c.responseTimes])).toEqual([[d.setId, { "0": { at: T + 10, copy: true }, "1": { at: T + 40, copy: true } }]]);
  s.sweepRepeats(T + 50);
  expect(open(s, e)?.clarify).toEqual({ q1: BACK });
});
test("a ✅ on each question: the copy closes with the last one", () => {
  const s = new AskStore(), x = menu(s, "x", T), d = menu(s, "d", T + 1, { ch: "c2" });
  s.markAnswered(["x0"], "reaction", T + 10);
  expect(s.closeCopies(x.setId, T + 11)).toEqual([]);
  s.markAnswered(["x1"], "reaction", T + 20);
  expect(s.closeCopies(x.setId, T + 21).map((c) => c.setId)).toEqual([d.setId]);
});

describe("POST /asks/close: D closes for the later menu X", () => {
  const closes = async (s: AskStore, d: AskSet) => {
    const oq = new OwnerQuestions({ asks: s, mcDir: tmp(), stateDir: tmp(), items: () => [], relinkFolded: async () => [], log: () => {} } as unknown as ConstructorParameters<typeof OwnerQuestions>[0]);
    return (await oq.closable([d.setId], "asked-again")).refused.map((r) => r.why);
  };
  const facts = { now: T + 50, cardDestroyed: () => false, linkedBy: () => [], ownerAnswered: () => false };
  test("a newer answer on D: refused with the reason, and the sweep then keeps D", async () => {
    const s = new AskStore(), d = menu(s, "d", T, B), x = menu(s, "x", T + 1, B);
    respond(s, x, 0, 0, T + 10);
    respond(s, d, 0, 1, T + 20);
    expect(await closes(s, d)).toEqual([expect.stringContaining("Do not post it again")]);
    expect(replacedBy(open(s, d)!, s.openSets())).toBeUndefined();
    expect(swept(s)).toEqual([x.setId]);
  });
  test("an older answer on D: closes", async () => {
    const s = new AskStore(), d = menu(s, "d", T, B), x = menu(s, "x", T + 1, B);
    respond(s, d, 0, 1, T + 10);
    respond(s, x, 0, 0, T + 20);
    expect(await closes(s, d)).toEqual([]);
  });
  test("X asks the question again after the answer or the ask-back on D: closes, and it is open on X", async () => {
    for (const how of [1, BACK]) {
      const s = new AskStore(), d = menu(s, "d", T, B);
      respond(s, d, 0, how, T + 10);
      const x = menu(s, "x", T + 20, B);
      expect(await closes(s, d)).toEqual([]);
      expect(open(s, x)?.answers).toEqual({});
    }
  });
  test("an answer on D after X was posted, still open on X: refused", async () => {
    const s = new AskStore(), d = menu(s, "d", T, B);
    menu(s, "x", T + 1, B);
    respond(s, d, 0, 1, T + 10);
    expect(await closes(s, d)).toHaveLength(1);
  });
  test("X leaves out a question that has an answer on D: refused", async () => {
    const s = new AskStore(), d = menu(s, "d", T, B);
    respond(s, d, 0, 1, T + 10);
    menu(s, "x", T + 20, { ...B, questions: [region] });
    expect(await closes(s, d)).toHaveLength(1);
  });
  test("a ✅ on X has no text: the answer on D is not dropped for it", async () => {
    const s = new AskStore(), d = menu(s, "d", T, B);
    menu(s, "x", T + 1, B);
    respond(s, d, 0, 1, T + 10);
    s.markAnswered(["x0"], "reaction", T + 20);
    expect(await closes(s, d)).toHaveLength(1);
  });
  test("without any newer menu the reason stays the old one", () => {
    const s = new AskStore(), d = menu(s, "d", T, B);
    expect(closeRefusal(open(s, d)!, "asked-again", s.openSets(), facts)).toContain("still unanswered");
  });
});
