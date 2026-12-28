// Card ask-folded-card-moves-on-answer: the answer on a menu also moves the cards it stands for (AskSet.standsFor), and a
// card whose q still links the duplicate that was closed in favor of that menu.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, type AskQuestion, type AskSet } from "../../src/ask/ask.ts";
import { answeredCardRefs, clearCancelledCards, foldedLinkRefs, markQueued, matchAnsweredSets, noFolds, parseCards, repairRefs, setAppliedSink, setCardSource, setFoldSource } from "../../src/board/queued.ts";
import { supersededSets } from "../../src/board/needsyou.ts";
import { OwnerQuestions } from "../../src/main/owner-questions.ts";

const T = Date.now() - 100_000;
const X = "1450000000620756992", B = "1450000000624951296", C = "1450000000629145600", Y = "1450000000633339904";
const link = (m: string) => `https://discord.com/channels/100000000000000002/100000000000000031/${m}`;
const q = (over: Partial<AskQuestion> = {}): AskQuestion => ({ id: "q1", question: "Should I merge the branch now?", options: ["Merge it", "Wait"], multi: false, ...over });

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "folded-")); dirs.push(d); return d; };
afterEach(() => {
  setCardSource(() => []);
  setAppliedSink(() => {});
  setFoldSource(noFolds);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function menu(s: AskStore, mid: string, card: string | undefined, at: number, questions = [q()], channel = `ch-${mid}`): AskSet {
  const set = s.create(channel, questions, at);
  if (card) s.setCard(set.setId, card);
  questions.forEach((_q, i) => s.recordMessage(set.setId, i, i ? `${mid}${i}` : mid));
  return set;
}
const pick = (s: AskStore, set: AskSet, at: number, qi = 0) => s.answer(AskStore.customId(set.setId, qi), ["0"], at);
/** Menu X without a card; the sweep closes the menus of card-b and card-c as its duplicates. */
function folded(s = new AskStore()) {
  const x = menu(s, X, undefined, T);
  menu(s, B, "card-b", T + 1);
  menu(s, C, "card-c", T + 2);
  expect(s.sweepRepeats(T + 5).duplicates).toHaveLength(2);
  return { s, x };
}
const cards = (s: AskStore, ids?: string[]) => s.answeredCards(ids).map((r) => r.card);

describe("AskStore", () => {
  test("one row per card the menu stands for, with the menus folded into it", () => {
    const { s, x } = folded();
    expect(cards(s)).toEqual([]);
    pick(s, x, T + 10);
    const row = { setId: x.setId, at: T + 10, menuIds: [X], folded: [B, C] };
    expect(s.answeredCards([X])).toEqual([{ ...row, card: "card-b" }, { ...row, card: "card-c" }]);
    expect(s.foldedAnswers()).toEqual(new Map([[B, "Merge it"], [C, "Merge it"]]));
    expect(s.foldedAnswers(["other"]).size).toBe(0);
  });
  test("the applied mark is per card and survives a restart", () => {
    const dir = tmp();
    const { s, x } = folded(new AskStore(dir));
    pick(s, x, T + 10);
    s.markApplied(x.setId, T + 11, "card-b");
    const again = new AskStore(dir).answeredCards();
    expect(again.map((r) => [r.card, r.applied])).toEqual([["card-b", T + 11], ["card-c", undefined]]);
    expect(again[0]?.folded).toEqual([B, C]);
  });
  test("a cancelled, half answered or asked-back menu moves nobody", () => {
    const { s, x } = folded();
    s.markAnswered([X], "reply", T + 10, "what do you mean?");
    expect([cards(s), s.foldedAnswers().size]).toEqual([[], 0]);
    s.cancel(x.setId, T + 11);
    expect([cards(s), s.foldedAnswers().size]).toEqual([[], 0]);
    expect(s.closedSet(x.setId)?.folded).toEqual([B, C]); // 🚫 Cancel clears the cards that link them

    const two = new AskStore();
    const y = menu(two, Y, undefined, T, [q(), q({ id: "q2", question: "Which region?" })]);
    two.standFor(y.setId, "q1", ["card-b"]);
    pick(two, y, T + 10);
    expect(cards(two)).toEqual([]);
    pick(two, y, T + 11, 1);
    expect(cards(two)).toEqual(["card-b"]);
  });
  test("a card that another open question still waits for moves with the last answer", () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    pick(s, x, T + 10);
    expect(s.answeredCards().map((r) => [r.card, r.held])).toEqual([["card-b", true], ["card-c", undefined]]);
    s.close([own.setId], "closed", T + 11);
    expect(s.answeredCards().some((r) => r.held)).toBe(false);
  });
  test("a menu the owner only asked back about holds the card until a later menu of the card is answered", () => {
    const { s, x } = folded();
    const back = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    s.markAnswered([Y], "reply", T + 7, "what do you mean?");
    expect(back.answered).toBe(true);
    pick(s, x, T + 10);
    const held = () => s.answeredCards([X]).find((r) => r.card === "card-b")?.held;
    expect(held()).toBe(true);
    const next = menu(s, `${Y}9`, "card-b", T + 11, [q({ id: "q10", question: "Europe or Asia for the copy of the data?", options: ["Europe", "Asia"] })]);
    expect(held()).toBe(true);
    pick(s, next, T + 12);
    expect(held()).toBeUndefined();
  });
  test("an earlier answer of the card does not end the hold of a later asked-back menu", () => {
    const { s, x } = folded();
    const first = menu(s, `${Y}9`, "card-b", T + 6, [q({ id: "q10", question: "Which name should the bucket get?" })]);
    menu(s, Y, "card-b", T + 7, [q({ id: "q9", question: "Which region should the copy use?" })]);
    s.markAnswered([Y], "reply", T + 8, "what do you mean?");
    pick(s, first, T + 9);
    pick(s, x, T + 10);
    expect(s.answeredCards([X]).find((r) => r.card === "card-b")?.held).toBe(true);
  });
  test("a menu does not hold a stood-for card that already got its own answer to the same question", () => {
    const { s } = folded();
    expect([...s.stillAsked()].sort()).toEqual(["card-b", "card-c"]);
    const other = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    pick(s, other, T + 7);
    expect([...s.stillAsked()].sort()).toEqual(["card-b", "card-c"]); // another question: the hold stays
    const own = menu(s, `${Y}9`, "card-b", T + 8);
    pick(s, own, T + 9);
    expect([...s.stillAsked()]).toEqual(["card-c"]);
  });
  test("a card with its own answer does not take a later, different answer of the kept menu", () => {
    const { s, x } = folded();
    expect(s.openFolded()).toEqual([B, C]);
    s.markAnswered([B], "reply", T + 8, "Wait");
    expect(s.openFolded()).toEqual([C]); // the duplicate has its answer: a link to it is no open question
    pick(s, x, T + 10);
    expect(s.answeredCards([X]).map((r) => r.card)).toEqual(["card-c"]);
    expect(s.answeredCards([B]).filter((r) => r.card === "card-b").map((r) => r.menuIds)).toEqual([[B]]);
    // A question link to the duplicate shows the owner's own answer on it; the link of card-c shows the kept menu's.
    expect(s.foldedAnswers()).toEqual(new Map([[C, "Merge it"]]));
  });
  test("a gate the bot answered itself moves no card through a folded link", () => {
    const { s, x } = folded();
    x.questions[0]!.cardGate = true;
    pick(s, x, T + 10);
    expect(s.foldedAnswers().size).toBe(2);
    Object.assign(s.closedSet(x.setId)!, { answerVia: "auto" });
    expect([s.foldedAnswers().size, cards(s)]).toEqual([0, []]);
  });
  test("an asked-back menu holds the card only until its follow-up, folded into another menu, is answered", () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T); // older than the menu the owner asked back about
    menu(s, Y, "card-b", T + 1, [q({ id: "q9", question: "Which region should the copy use?" })]);
    s.markAnswered([Y], "reply", T + 2, "what do you mean?");
    menu(s, B, "card-b", T + 3);
    s.sweepRepeats(T + 5);
    expect([...s.stillAsked()]).toEqual(["card-b"]);
    pick(s, x, T + 10);
    expect(s.answeredCards()).toMatchObject([{ card: "card-b", folded: [B] }]);
    expect(s.answeredCards()[0]?.held).toBeUndefined();
  });
  test("a card that links a duplicate of a menu that is still open does not move on another answer", () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    pick(s, own, T + 10);
    const items = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "waiting", q: link(B), cts: T + 7 }] }));
    const moved = () => [...matchAnsweredSets(items, s.answeredCards(), new Map(), { openMenus: new Set(s.openFolded()) }).keys()];
    expect(moved()).toEqual([]);
    pick(s, x, T + 20);
    expect([s.openFolded(), moved()]).toEqual([[], ["card-b"]]);
  });
  test("an answered retry does not close a kept menu that a waiting card still needs", () => {
    const s = new AskStore();
    const ask = (question: string) => [q({ question, options: ["Merge the release branch", "Wait for the next build"] })];
    const x = menu(s, X, undefined, T, ask("Should I merge the release branch now?"), "c");
    menu(s, B, "card-b", T + 1, ask("Should I merge the release branch now?"), "c");
    s.sweepRepeats(T + 5);
    const retry = menu(s, Y, undefined, T + 6, ask("Should I merge the release branch now, please?"), "c");
    pick(s, retry, T + 10);
    const closes = (card: Record<string, string>, a: AskSet = retry) => [...supersededSets([x], [x, a], [{ id: "card-b", ...card }])];
    expect(closes({ s: "running" })).toEqual([x.setId]);
    expect(closes({ s: "waiting", q: link(B) })).toEqual([]); // links the duplicate folded into X
    expect(closes({ s: "blocked" })).toEqual([]); // no link: X stands for it
    expect(closes({ s: "waiting", q: link(`${Y}9`) })).toEqual([x.setId]); // waits on another menu
    expect(closes({ s: "blocked" }, { ...retry, card: "card-b" })).toEqual([x.setId]); // the retry is the card's own menu
  });
  test("the duplicate's menu id is still known after its closed record was forgotten", () => {
    const old = Date.now() - 40 * 24 * 3_600_000;
    const s = new AskStore();
    const x = menu(s, X, undefined, old);
    const b = menu(s, B, "card-b", old + 1);
    s.sweepRepeats(old + 5);
    pick(s, x, Date.now());
    expect(s.closedSet(b.setId)).toBeNull();
    expect(s.answeredCards()).toMatchObject([{ card: "card-b", folded: [B] }]);
  });
  test("a chain of folded menus: the last kept menu knows them all", () => {
    const s = new AskStore();
    menu(s, X, undefined, T + 1);
    menu(s, B, "card-b", T + 2);
    s.sweepRepeats(T + 5);
    const x1 = menu(s, Y, undefined, T);
    s.sweepRepeats(T + 6);
    pick(s, x1, T + 10);
    expect(s.answeredCards()).toEqual([{ setId: x1.setId, card: "card-b", at: T + 10, menuIds: [Y], folded: [X, B] }]); // X itself and the menu folded into it
  });
  test("POST /asks/close: a menu closed for a newer one without a card is folded into it", async () => {
    const s = new AskStore();
    const b = menu(s, B, "card-b", T, [q()], "c");
    const x = menu(s, X, undefined, T + 1, [q()], "c");
    const oq = new OwnerQuestions({ asks: s, mcDir: tmp(), stateDir: tmp(), relinkFolded: async () => [], log: () => {} } as unknown as ConstructorParameters<typeof OwnerQuestions>[0]);
    expect(await oq.closable([b.setId], "asked-again")).toEqual({ close: [b.setId], refused: [] });
    s.close([b.setId], "asked-again", T + 5);
    pick(s, x, T + 10);
    expect(s.answeredCards()).toMatchObject([{ card: "card-b", folded: [B] }]);
  });
});

describe("tracker cards (real mc)", () => {
  const realMc = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
  const base = { area: "Tools", cts: T };
  async function run(list: Record<string, unknown>[], go: (o: { file: string; mc: string; receipts: string }, read: () => Record<string, any>[]) => Promise<void>) {
    const dir = tmp(), prev = process.env.MC_ITEMS, file = join(dir, "items.json"), mc = join(dir, "mc");
    writeFileSync(file, JSON.stringify({ items: list.map((c) => ({ t: c.id, ...base, ...c })) }));
    writeFileSync(mc, `#!/bin/sh\nexec ${realMc} "$@"\n`);
    chmodSync(mc, 0o755);
    process.env.MC_ITEMS = file;
    try { await go({ file, mc, receipts: join(dir, "none") }, () => JSON.parse(readFileSync(file, "utf8")).items); }
    finally { if (prev === undefined) delete process.env.MC_ITEMS; else process.env.MC_ITEMS = prev; }
  }
  const wire = (s: AskStore) => {
    setCardSource((ids) => s.answeredCards(ids));
    setAppliedSink((id, at, card) => s.markApplied(id, at, card));
    setFoldSource(() => s.foldState());
  };

  test.skipIf(!existsSync(realMc))("the owner answers the kept menu: every folded card moves once, its dead question link goes", async () => {
    const { s, x } = folded();
    wire(s);
    await run([
      { id: "card-b", s: "waiting", q: link(B), action: "Answer the menu" },
      { id: "card-c", s: "blocked" },
      { id: "card-z", s: "waiting", q: link(Y) },
    ], async (o, read) => {
      pick(s, x, T + 10);
      const answers = new Map([[X, "Merge it"], ...s.foldedAnswers()]);
      expect((await markQueued({ messageIds: [X], itemIds: [] }, { ...o, answers })).sort()).toEqual(["card-b", "card-c"]);
      const [b, c, z] = read();
      for (const card of [b, c]) {
        expect(card).toMatchObject({ s: "partial" });
        expect(card!.n).toMatch(/^📨 answered \d\d:\d\d: Merge it/);
      }
      expect([b!.q, b!.action]).toEqual([undefined, undefined]);
      expect(z).toMatchObject({ s: "waiting", q: link(Y) });
      expect(s.answeredCards().every((r) => r.applied)).toBe(true);
      // The same answer again, and the repair, move nothing.
      expect(await markQueued({ messageIds: [X], folded: [B, C], itemIds: [] }, { ...o, answers })).toEqual([]);
      expect(answeredCardRefs(parseCards(readFileSync(o.file, "utf8")), s.answeredCards(), new Map()).cards).toEqual([]);
    });
  });

  test.skipIf(!existsSync(realMc))("a card with another open menu stays, also through its dead link; the last answer moves it and removes the link", async () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?", options: ["Europe", "Asia"] })]);
    wire(s);
    await run([{ id: "card-b", s: "waiting", q: link(B) }, { id: "card-dep", s: "waiting", q: link(B) }], async (o, read) => {
      pick(s, x, T + 10);
      const first = s.foldedAnswers([x.setId]);
      // card-dep only links the question of card-b: that question is answered.
      expect(await markQueued({ messageIds: [X], folded: [...first.keys()], itemIds: [] }, { ...o, answers: first })).toEqual(["card-dep"]);
      expect(read()[0]).toMatchObject({ s: "waiting", q: link(B) });
      pick(s, own, T + 20);
      expect(await markQueued({ messageIds: [Y], itemIds: [] }, { ...o, answers: new Map([[Y, "Europe"], ...first]) })).toEqual(["card-b"]);
      expect(read()[0]).toMatchObject({ s: "partial" });
      expect(read()[0]!.n).toMatch(/: Europe/);
      expect(read()[0]!.q).toBeUndefined();
    });
  });

  test.skipIf(!existsSync(realMc))("a held card stays when its source link or no question link points at the duplicate", async () => {
    const { s, x } = folded();
    menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    const z = menu(s, `${Y}9`, "card-c", T + 6, [q({ id: "q8", question: "Which name should the bucket get?" })]);
    wire(s);
    await run([{ id: "card-b", s: "waiting", q: link(Y), src: link(B) }, { id: "card-c", s: "blocked", src: link(C) }, { id: "card-e", s: "waiting", q: link(`${Y}9`), src: link(B) }], async (o, read) => {
      pick(s, x, T + 10);
      const answers = s.foldedAnswers([x.setId]);
      expect(await markQueued({ messageIds: [X], folded: [...answers.keys()], itemIds: [] }, { ...o, answers })).toEqual([]);
      expect(read().map((c) => c.s)).toEqual(["waiting", "blocked", "waiting"]);
      expect(z.answered).toBeUndefined();
    });
  });

  test("blocked with a source link to its own answered menu: a newer answer on the kept menu does not hide it", () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    pick(s, own, T + 10);
    pick(s, x, T + 20);
    const items = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "blocked", src: link(Y), n: "🧾 Receipt blocked (12-27 21:00): needs the pick", cts: T + 50 }] }));
    expect(answeredCardRefs(items, s.answeredCards(), new Map()).cards).toEqual(["card-b"]);
  });

  test.skipIf(!existsSync(realMc))("a held card that moves through a direct link to the answered menu uses that answer up", async () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    wire(s);
    await run([{ id: "card-b", s: "waiting", src: link(X) }], async (o) => {
      pick(s, x, T + 10);
      expect(await markQueued({ messageIds: [X], folded: [B, C], itemIds: [] }, { ...o, answers: s.foldedAnswers() })).toEqual(["card-b"]);
      s.cancel(own.setId, T + 20);
      const items = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "blocked", src: link(X), n: "🧾 Receipt blocked (12-27 21:00): disk is full", cts: Date.now() + 50 }] }));
      expect(answeredCardRefs(items, s.answeredCards(), new Map()).cards).toEqual([]);
    });
  });

  test("an old source link does not bring back an answer that a newer applied one replaced", () => {
    const s = new AskStore();
    const m1 = menu(s, X, "card-a", T);
    const m2 = menu(s, Y, "card-a", T + 1, [q({ id: "q9", question: "Which region should the copy use?" })]);
    pick(s, m1, T + 10);
    pick(s, m2, T + 20);
    s.markApplied(m2.setId, T + 21, "card-a");
    const items = parseCards(JSON.stringify({ items: [{ id: "card-a", s: "blocked", src: link(X), n: "🧾 Receipt blocked (12-27 21:00): disk is full", cts: T + 50 }] }));
    expect(answeredCardRefs(items, s.answeredCards(), new Map()).cards).toEqual([]);
  });

  test.skipIf(!existsSync(realMc))("🚫 Cancel of the kept menu clears a card that links the duplicate, but not one that another open menu waits for", async () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    wire(s);
    await run([{ id: "card-b", s: "waiting", q: link(B) }, { id: "card-c", s: "waiting", q: link(C) }], async (o, read) => {
      const c = s.cancel(x.setId, T + 10)!, still = s.stillAsked();
      expect([...still]).toEqual(["card-b"]);
      expect(await clearCancelledCards([X, ...c.folded!], { ...o, keep: (card, mid) => c.folded!.includes(mid) && still.has(card) })).toEqual(["card-c"]);
      expect(read().map((i) => i.s)).toEqual(["waiting", "partial"]);
      pick(s, own, T + 20);
      expect(await markQueued({ messageIds: [Y], itemIds: [] }, { ...o, answers: new Map([[Y, "Merge it"]]) })).toEqual(["card-b"]);
      expect(read()[0]!.q).toBeUndefined(); // the link to the duplicate of the cancelled menu goes too
    });
  });

  test("a newer answer on a menu that stands for the card does not hide the card's own answered menu", () => {
    const { s, x } = folded();
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    pick(s, own, T + 10);
    pick(s, x, T + 20);
    // The worker's question link is written after both answers.
    const items = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "waiting", q: link(Y), cts: T + 50 }] }));
    expect(answeredCardRefs(items, s.answeredCards(), new Map())).toEqual({ messageIds: [Y], cards: ["card-b"] });
  });

  test("a question link to the closed duplicate written after the answer: the repair moves the card once", () => {
    const { s, x } = folded();
    pick(s, x, T + 10);
    const items = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "waiting", q: link(B), cts: T + 50 }, { id: "card-c", s: "waiting", cts: T + 50 }] }));
    const repair = () => answeredCardRefs(items, s.answeredCards(), new Map());
    expect(repair()).toEqual({ messageIds: [X, B, C], cards: ["card-b"] }); // card-c: a newer state without that link stays
    s.markApplied(x.setId, T + 60, "card-c");
    expect(repair().cards).toEqual(["card-b"]); // the mark of another card does not count
    s.markApplied(x.setId, T + 60, "card-b");
    expect(repair().cards).toEqual([]);
  });

  test.skipIf(!existsSync(realMc))("a duplicate posted without a card: a card that links it moves through its question link", async () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T);
    menu(s, B, undefined, T + 1);
    s.sweepRepeats(T + 5);
    wire(s);
    await run([{ id: "card-b", s: "waiting", q: link(B) }], async (o, read) => {
      pick(s, x, T + 10);
      const answers = s.foldedAnswers([x.setId]); // main.ts noteMenuAnswer adds these menus to the refs
      expect(await markQueued({ messageIds: [X], folded: [...answers.keys()], itemIds: [] }, { ...o, answers })).toEqual(["card-b"]);
      expect(read()[0]!.q).toBeUndefined();
    });
  });

  test.skipIf(!existsSync(realMc))("a duplicate posted without a card: a card with another open menu stays; the repair moves it once when that menu closes", async () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T);
    menu(s, B, undefined, T + 1);
    s.sweepRepeats(T + 5);
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    wire(s);
    await run([{ id: "card-b", s: "waiting", q: link(B) }], async (o, read) => {
      pick(s, x, T + 10);
      const answers = s.foldedAnswers();
      const repair = () => foldedLinkRefs(parseCards(readFileSync(o.file, "utf8")), s.answeredCards(), s.foldState(), new Map());
      expect(await markQueued({ messageIds: [X], folded: [...answers.keys()], itemIds: [] }, { ...o, answers })).toEqual([]);
      expect(read()[0]).toMatchObject({ s: "waiting", q: link(B) });
      expect(repair().cards).toEqual([]);
      s.close([own.setId], "closed", T + 20);
      expect(repair()).toEqual({ messageIds: [B], cards: ["card-b"] });
      expect(await markQueued({ messageIds: [B], itemIds: [] }, { ...o, answers, only: new Set(["card-b"]) })).toEqual(["card-b"]);
      expect(read()[0]).toMatchObject({ s: "partial" });
      expect(read()[0]!.q).toBeUndefined();
      // The worker runs (mc drops the queued mark) and then links the dead menu again: that is its new state.
      const { queued: _queued, ...rest } = read()[0]!;
      const again = parseCards(JSON.stringify({ items: [{ ...rest, s: "blocked", q: link(B) }] }));
      expect(foldedLinkRefs(again, s.answeredCards(), s.foldState(), new Map()).cards).toEqual([]);
      const queued = parseCards(JSON.stringify({ items: [{ id: "card-e", s: "waiting", q: link(B), queued: T + 15 }, { id: "card-f", s: "waiting", q: link(B) }] }));
      expect(foldedLinkRefs(queued, s.answeredCards(), s.foldState(), new Map()).cards).toEqual(["card-f"]);
    });
  });

  test.skipIf(!existsSync(realMc))("a duplicate posted without a card: the answer of the card's other menu moves it and removes the dead link", async () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T);
    menu(s, B, undefined, T + 1);
    s.sweepRepeats(T + 5);
    const own = menu(s, Y, "card-b", T + 6, [q({ id: "q9", question: "Which region should the copy use?" })]);
    wire(s);
    await run([{ id: "card-b", s: "waiting", q: link(B) }], async (o, read) => {
      pick(s, x, T + 10);
      pick(s, own, T + 20);
      expect(await markQueued({ messageIds: [Y], itemIds: [] }, { ...o, answers: new Map([[Y, "Merge it"]]) })).toEqual(["card-b"]);
      expect(read()[0]!.q).toBeUndefined();
    });
  });

  test("the repair takes rows, folded links and, at bot start, blocked cards of answered menus", () => {
    const { s, x } = folded();
    pick(s, x, T + 10);
    const items = parseCards(JSON.stringify({ items: [
      { id: "card-b", s: "waiting", q: link(B), cts: T + 50 },
      { id: "card-dep", s: "waiting", q: link(C) },
      { id: "card-old", s: "partial", q: link(Y) },
    ] }));
    const at = new Map([["card-old", T]]);
    const o = { sets: s.answeredCards(), fold: s.foldState(), openMenus: new Set<string>() };
    expect(repairRefs(items, o, at).cards).toEqual(["card-b", "card-dep"]);
    expect(repairRefs(items, { ...o, answers: new Map([[Y, "Yes"]]) }, at)).toEqual({ messageIds: [Y, X, B, C], cards: ["card-old", "card-b", "card-dep"] });
    // A restart does not use an answer again, and leaves a paused card alone.
    s.markApplied(x.setId, T + 60, "card-b");
    const blocked = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "partial", q: link(B), cts: T + 70 }, { id: "card-dep", s: "partial", q: link(C), n: "⏹️ Paused: owner" }] }));
    const later = new Map([["card-b", T + 70], ["card-dep", T + 9]]);
    expect(repairRefs(blocked, { sets: s.answeredCards(), fold: s.foldState(), openMenus: new Set(), answers: s.foldedAnswers() }, later).cards).toEqual([]);
  });

  test("the repair leaves a paused card alone", () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T);
    menu(s, B, undefined, T + 1);
    s.sweepRepeats(T + 5);
    pick(s, x, T + 10);
    const cardsOf = (n: string) => foldedLinkRefs(parseCards(JSON.stringify({ items: [{ id: "card-b", s: "partial", q: link(B), n }] })), s.answeredCards(), s.foldState(), new Map([["card-b", T + 9]])).cards;
    expect([cardsOf("⏹️ Paused: owner"), cardsOf("🧾 Receipt blocked")]).toEqual([[], ["card-b"]]);
  });

  test("the repair leaves a card that has its own row to answeredCardRefs", () => {
    const { s, x } = folded();
    pick(s, x, T + 10);
    const items = parseCards(JSON.stringify({ items: [{ id: "card-b", s: "waiting", q: link(B), cts: T + 50 }] }));
    s.markApplied(x.setId, T + 60, "card-b");
    expect(foldedLinkRefs(items, s.answeredCards(), s.foldState(), new Map()).cards).toEqual([]);
  });
});

test("main.ts wires the folded menus into the answer, the repair and the cancel", () => {
  const src = readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8");
  expect(src).toContain("setAppliedSink((setId, at, card) => asks.markApplied(setId, at, card))");
  expect(src).toMatch(/folded = \[\.\.\.asks\.foldedAnswers\(setIds\)\.keys\(\)\];[^\n]*\n\s*void markQueued\(\{ \.\.\.responseRefs\(menuIds, \[\]\), folded \}/);
  expect(src).toContain("...(c.folded ?? [])];");
  expect(src).toMatch(/const links = cancelLinks\(asks, c\);\n\s*void clearCancelledCards\(links\.menuIds, links\.keep\);/);
  expect(src).toMatch(/const r = asks\.sweepRepeats\(\);\n\s*void ownerQuestions\.relinkFolded\(\);/);
  expect(src).toContain("relinkFolded: (beforeMove) => relinkFolded(asks, GUILD_ID, { log, beforeMove })");
  // Before the ✅ edit of the menu: mc-autoclear R2 takes a card that links a menu with ✅, also one that another menu holds.
  expect(src).toMatch(/function closeRepeatsOf\(setId: string\): void \{\n\s*void ownerQuestions\.relinkFolded\(true\);/);
  // After the card moves: the full answer and the cancel.
  expect(src).toMatch(/askedBack \}\);\n\s*void ownerQuestions\.relinkFolded\(\);/);
  expect(src).toMatch(/void clearCancelledCards\(links\.menuIds, links\.keep\);\n\s*void ownerQuestions\.relinkFolded\(\);/);
  expect(src).toContain("setFoldSource(() => asks.foldState())");
  expect(src).toContain("new Set([...openMenuMsgIds(ASKS_FILE), ...asks.openFolded()])");
  expect(src).toContain("setOpenMenuSource(openMenuIds)");
  expect(src).toContain("repairRefs(items, { sets: asks.answeredCards(), fold: asks.foldState(), openMenus: openMenuIds(), ...(startup ? { answers } : {}) }, blockedAt)");
  expect(src.match(/= answeredMenus\(\)/g)).toHaveLength(2);
});
