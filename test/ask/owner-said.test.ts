// Card menu-park-answer-times: `ownerSaid` keeps the owner's own words on each question with their own time.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, type AskQuestion, type AskSet, type ClosedSet } from "../../src/ask/ask.ts";

const T = 1_800_000_000_000;
const q = (id: string, question = `Question ${id}?`): AskQuestion => ({ id, question, options: ["Start it", "Keep it parked"], multi: false });
function menu(s: AskStore, name: string, questions: AskQuestion[], at = T, card?: string, sourceId?: string): AskSet {
  const set = s.create(`ch-${name}`, questions, at, sourceId);
  if (card) s.setCard(set.setId, card);
  questions.forEach((_q, i) => s.recordMessage(set.setId, i, `m-${name}-${i}`));
  return set;
}
const id = (set: AskSet, qi = 0) => AskStore.customId(set.setId, qi);
/** The words that answered a question; a comment or a deferral is `{ at, text }`. */
const given = (at: number, text: string) => ({ at, text, answer: true as const });
const said = (s: AskStore, set: AskSet) => (s.setById(set.setId) as AskSet | ClosedSet | null)?.ownerSaid;

test("each question keeps its own time, also after the close and a restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "owner-said-"));
  try {
    const now = Date.now();
    const s = new AskStore(dir);
    const set = menu(s, "a", [q("q1"), q("q2")], now - 9_000, "card-a");
    s.answer(id(set, 0), ["1"], now - 8_000);
    s.answer(id(set, 1), ["0"], now - 1_000);
    const want = { q1: [given(now - 8_000, "Keep it parked")], q2: [given(now - 1_000, "Start it")] };
    expect(s.closedSet(set.setId)?.ownerSaid).toEqual(want);
    expect(new AskStore(dir).closedSet(set.setId)?.ownerSaid).toEqual(want);
    expect(JSON.parse(readFileSync(join(dir, "asks.json"), "utf8")).closed[0].ownerSaid).toEqual(want); // what mc_gates.py reads
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a set closed with one answer missing keeps the words", () => {
  const s = new AskStore();
  const set = menu(s, "a", [q("q1"), q("q2")]);
  s.answer(id(set, 1), ["1"], T + 5);
  s.close([set.setId], "closed", T + 9);
  expect(said(s, set)).toEqual({ q2: [given(T + 5, "Keep it parked")] });
});

test("a reply that leaves the menu open is kept: on the menu, on a leading part, and on the request of one question", () => {
  const s = new AskStore();
  const set = menu(s, "a", [q("q1"), q("q2")], T, undefined, "request");
  for (const part of ["m-a-0", "part", "m-a-1"]) s.recordPart(set.setId, part);
  s.recordAnswers(set.setId, ["bot-text"]);
  s.touch(["m-a-0"], T + 1, "Park it");
  s.touch(["part"], T + 2, "Not now");
  s.touch(["bot-text"], T + 3, "Park all of it"); // it can be about anything in the bot's text
  s.touch(["m-a-0"], T + 4); // a button on a closed menu: no words
  expect(said(s, set)).toEqual({ q1: [{ at: T + 1, text: "Park it" }], q2: [{ at: T + 2, text: "Not now" }] });
  expect(s.setById(set.setId)).toMatchObject({ answers: {}, status: "open", ownerAt: T + 4 });
  const before = structuredClone(said(s, set));
  s.touch(["request"], T + 5, "Park it"); // two questions: he can mean one of them
  s.markAnswered(["m-a-0", "m-a-1"], "reply", T + 6, "Put it on hold");
  expect(said(s, set)).toEqual(before!);
  const one = menu(s, "b", [q("q3")], T, undefined, "request-b");
  s.touch(["request-b"], T + 5, "Park it");
  expect(said(s, one)).toEqual({ q3: [{ at: T + 5, text: "Park it" }] });
  const other = menu(s, "c", [q("q3")], T, undefined, "request-b"); // a second menu of the same request
  s.touch(["m-c-0", "request-b"], T + 6, "Not now");
  s.touch(["m-c-0", "m-b-0"], T + 7, "Not now, park it"); // a menu that replies to the menu before it
  s.markAnswered(["m-c-0", "m-b-0"], "reply", T + 8, "Put it on hold");
  expect([said(s, other)?.q3?.length, said(s, one)]).toEqual([3, { q3: [{ at: T + 5, text: "Park it" }] }]);
});

test("a reply or a late tap on a closed menu is kept, a late tap with its label", () => {
  const s = new AskStore();
  const done = menu(s, "a", [q("q1")]), old = menu(s, "b", [q("q1", "Other?")]);
  s.answer(id(done), ["0"], T + 1);
  s.markAnswered(["m-a-0"], "reply", T + 100_000, "Put it on hold");
  expect(said(s, done)).toEqual({ q1: [given(T + 1, "Start it"), { at: T + 100_000, text: "Put it on hold" }] });
  expect(s.closedSet(done.setId)).toMatchObject({ answers: { q1: ["Start it"] }, answeredAt: T + 1, answer: "Start it" });
  s.close([old.setId], "closed", T + 2);
  s.markAnswered(["m-b-0"], "late", T + 3, "2");
  s.markAnswered(["m-b-0"], "late", T + 4); // the bot's own turn for that tap
  expect(said(s, old)).toEqual({ q1: [given(T + 3, "Keep it parked")] });
  // The words of a spoken reply come after its time; words that he wrote before they were recorded keep his time.
  s.heard("m-b-0", "Not now", T + 8);
  s.markAnswered(["m-b-0"], "reply", T + 90_000, "On hold, please", undefined, T + 9);
  expect(said(s, old)?.q1?.slice(1)).toEqual([{ at: T + 8, text: "Not now" }, { at: T + 9, text: "On hold, please" }]);
  expect(s.closedSet(old.setId)?.ownerAt).toBe(T + 90_000);
});

test("one reply gives one entry: the note of the reply and the stored answer are the same words", () => {
  for (const first of ["reply", "answer"]) {
    const s = new AskStore();
    const set = menu(s, "a", [q("q1"), q("q2")]);
    const steps = [() => s.markAnswered(["m-a-0"], "reply", T + 1, "Put it on hold"), () => s.answer(id(set), [], T + 2, "Put it on hold")];
    for (const f of first === "reply" ? steps : steps.reverse()) f();
    expect(said(s, set)?.q1).toEqual([given(T + 2, "Put it on hold")]);
  }
});

test("a copied answer keeps the time of his answer", () => {
  const s = new AskStore();
  const src = menu(s, "a", [q("q1", "Same?")]);
  s.answer(id(src), ["1"], T + 10);
  const later = menu(s, "b", [q("q1", "Same?")], T + 5_000, "card-b"), half = menu(s, "c", [q("x", "Same?"), q("q2")], T + 5_000);
  const r = s.sweepRepeats(T + 9_000);
  expect(r.closed.map((c) => [c.setId, c.answeredAt])).toEqual([[later.setId, T + 9_000]]);
  for (const x of [later, half]) expect(Object.values(said(s, x)!)).toEqual([[given(T + 10, "Keep it parked")]]);
  // A copy of the copy, and a source from before this field.
  const again = menu(s, "d", [q("q1", "Same?")], T + 10_000, "card-b");
  s.answerRepeats(later.setId, T + 11_000);
  expect(said(s, again)).toEqual({ q1: [given(T + 10, "Keep it parked")] });
  delete s.closedSet(src.setId)!.ownerSaid;
  const legacy = menu(s, "e", [q("q1", "Same?")], T + 12_000);
  s.answerRepeats(src.setId, T + 13_000);
  expect(said(s, legacy)).toEqual({ q1: [given(T + 10, "Keep it parked")] });
  // A closed source keeps the time of each response (card ask-fold-newer-answer-wins), so its first answer is not dated by its last.
  const two = menu(s, "f", [q("q1", "First?"), q("q2", "Last?")]);
  s.answer(id(two, 0), ["1"], T + 20);
  s.answer(id(two, 1), ["0"], T + 90_000);
  delete s.closedSet(two.setId)!.ownerSaid;
  const first = menu(s, "g", [q("q1", "First?")], T + 95_000);
  s.answerRepeats(two.setId, T + 96_000);
  expect(said(s, first)).toEqual({ q1: [given(T + 20, "Keep it parked")] });
});

test("the copy of one post in another channel gets his words, also a reply without a pick", () => {
  const s = new AskStore();
  const a = menu(s, "a", [q("q1", "Same?")]), b = menu(s, "b", [q("z", "Same?")], T + 1);
  s.touch(["m-b-0"], T + 5, "Later");
  s.markAnswered(["m-a-0"], "reply", T + 10, "Put it on hold");
  expect(s.closeCopies(a.setId, T + 20).map((c) => c.setId)).toEqual([b.setId]);
  expect(said(s, b)).toEqual({ z: [{ at: T + 5, text: "Later" }, given(T + 10, "Put it on hold")] });
});

test("the bot's own answer is not his word, and Cancel takes his answers back", () => {
  const s = new AskStore();
  const auto = menu(s, "a", [q("q1", "Same?")]), copy = menu(s, "b", [q("q1", "Same?")]);
  s.answerAuto(auto.setId, { q1: ["Keep it parked"] }, T + 1);
  s.closeCopies(auto.setId, T + 2);
  expect([said(s, auto), said(s, copy)]).toEqual([undefined, undefined]);
  expect(s.closedSet(copy.setId)).toMatchObject({ answered: true, answerVia: "auto", status: "autoAnswered" });
  const c = menu(s, "c", [q("q1"), q("q2")]);
  s.answer(id(c), ["1"], T + 3);
  s.touch(["m-c-1"], T + 4, "Park it");
  expect(s.cancel(c.setId, T + 5)?.ownerSaid).toEqual({ q1: [], q2: [{ at: T + 4, text: "Park it" }] });
});

test("a comment on an answered question is no answer, also while the next question is open", () => {
  const s = new AskStore();
  const a = menu(s, "a", [q("q1"), q("q2")]);
  s.answer(id(a), ["1"], T + 1);
  s.markAnswered(["m-a-0"], "reply", T + 2, "Thanks, the budget is tight this month");
  expect(said(s, a)?.q1).toEqual([given(T + 1, "Keep it parked"), { at: T + 2, text: "Thanks, the budget is tight this month" }]);
  const later = menu(s, "b", [{ ...q("q1", "Now?"), options: ["Start it", "Not now"] }, q("q2", "Color?")]);
  s.answer(id(later), ["1"], T + 1);
  s.markAnswered(["m-b-0"], "reply", T + 2, "Thanks, the budget is tight");
  expect(said(s, later)?.q1).toEqual([{ ...given(T + 1, "Not now"), open: true }, { at: T + 2, text: "Thanks, the budget is tight" }]);
  s.markAnswered(["m-a-1"], "reply", T + 3, "Fix the tests first");
  expect(said(s, a)?.q2).toEqual([{ ...given(T + 3, "Fix the tests first"), open: true }]);
});

test("a typed question back is marked: it takes back no park", () => {
  const s = new AskStore();
  const a = menu(s, "a", [q("q1", "Same?")]);
  s.answer(id(a), [], T + 1, "What does this cost?");
  const want = { q1: [{ ...given(T + 1, "What does this cost?"), open: true as const }] };
  expect(said(s, a)).toEqual(want);
  const b = menu(s, "b", [q("q1", "Same?")], T + 2);
  delete s.setById(a.setId)!.ownerSaid;
  s.closeCopies(a.setId, T + 3);
  expect(said(s, b)).toEqual(want);
});

test("a question back, and the raw text behind a matched option, are not kept", () => {
  const s = new AskStore();
  const set = menu(s, "a", [q("q1")], T, "card-a");
  for (const t of ["why is this parked", "what do you mean by parked"]) s.heard("m-a-0", t, T + 1);
  expect(said(s, set)).toBeUndefined();
  s.answer(id(set), ["0"], T + 2);
  s.markAnswered(["m-a-0"], "voice", T + 3, "Start it, it has been parked long enough");
  expect(said(s, set)).toEqual({ q1: [given(T + 2, "Start it")] });
});

test("at most 10 entries of 4000 characters", () => {
  const s = new AskStore();
  const set = menu(s, "a", [q("q1")]);
  for (let i = 0; i < 12; i++) s.touch(["m-a-0"], T + i, `${i} ${"x".repeat(5000)}`);
  s.touch(["m-a-0"], T + 50, `5 ${"x".repeat(5000)}`); // said again: it moves to the end
  const w = said(s, set)!.q1!;
  expect(w.map((x) => x.text.split(" ")[0])).toEqual(["2", "3", "4", "6", "7", "8", "9", "10", "11", "5"]);
  expect([w[0]!.text.length, w.at(-1)!.at]).toEqual([4000, T + 50]);
});

test("mc_gates.py reads the park of each card from the records of the bot", () => {
  const dir = mkdtempSync(join(tmpdir(), "owner-said-py-"));
  try {
    const now = Date.now(), at = (min: number) => now - min * 60_000;
    const s = new AskStore(dir);
    // A menu without a card stands for card-b; its answer is copied to the menu of card-c; card-d has two questions; a reply parks card-e.
    const x = menu(s, "x", [q("q1", "Same?")], at(60));
    s.standFor(x.setId, "q1", ["card-b"]);
    s.answer(id(x), ["1"], at(50));
    menu(s, "c", [q("q1", "Same?")], at(40), "card-c");
    s.answerRepeats(x.setId, at(30));
    const d = menu(s, "d", [q("q1", "`card-d`: start?"), q("q2", "And the old one?")], at(40), "card-d");
    s.answer(id(d, 1), ["1"], at(20));
    s.answer(id(d, 0), ["0"], at(10));
    menu(s, "e", [q("q1")], at(40), "card-e");
    s.heard("m-e-0", "Park it", at(5));
    const code = "import sys,json; sys.path.insert(0,'scripts'); import mc_gates as G; print(json.dumps({c: list(G._menu_parks({'id': c})) for c in ('card-a','card-b','card-c','card-d','card-e')}))";
    const r = Bun.spawnSync(["python3", "-c", code], { cwd: join(import.meta.dir, "../.."), env: { ...process.env, MC_BOT_STATE_DIR: dir } });
    expect(r.stderr.toString()).toBe("");
    expect(JSON.parse(r.stdout.toString())).toEqual({ "card-a": [], "card-b": [at(50)], "card-c": [at(50)], "card-d": [at(20)], "card-e": [at(5)] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main.ts passes the words of a reply that leaves the menu open", () => {
  const src = readFileSync(join(import.meta.dir, "../../src/main.ts"), "utf8");
  expect(src).toContain("asks.touch([replyRef], Date.now(), msg.content);");
  expect(src).toContain("if (!qid || leavesOpen(text)) asks.heard(replyRef, text, msg.createdTimestamp);");
});
