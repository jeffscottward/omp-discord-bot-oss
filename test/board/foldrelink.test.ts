// Card ask-fold-relinks-cards: a card that links a duplicate menu gets the link of the menu that was kept for it, so a late
// answer still moves it (the real mc-autoclear R19 and the real mc on a temporary tracker).
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, MAX_REPOSTS, type AskQuestion, type AskSet } from "../../src/ask/ask.ts";
import { cancelLinks, foldTargets, relinkFolded } from "../../src/board/foldrelink.ts";
import { answeredMenuIds, openMenuMsgIds, type McItem } from "../../src/board/needsyou.ts";
import { clearCancelledCards, markQueued, noFolds, parseCards, repairRefs, setAppliedSink, setCardSource, setFoldSource, setOpenMenuSource } from "../../src/board/queued.ts";
import { OwnerQuestions, type OwnerQuestionDeps } from "../../src/main/owner-questions.ts";

const G = "100000000000000002", CH = "100000000000000031", KIT = join(import.meta.dir, "..", "..", "kit", "bin");
const X = "1450000000620756992", D = "1450000000624951296", Y = "1450000000633339904", Z = "1450000000637534208";
const T = Date.now() - 100_000;
const link = (m: string) => `https://discord.com/channels/${G}/${CH}/${m}`;
const q = (over: Partial<AskQuestion> = {}): AskQuestion => ({ id: "q1", question: "Should I merge the branch now?", options: ["Merge it", "Wait"], multi: false, ...over });
const region = q({ id: "q9", question: "Which region should the copy use?", options: ["Europe", "Asia"] });

const dirs: string[] = [];
const prev = process.env.MC_ITEMS;
afterEach(() => {
  setCardSource(() => []);
  setAppliedSink(() => {});
  setFoldSource(noFolds);
  setOpenMenuSource(() => new Set());
  if (prev === undefined) delete process.env.MC_ITEMS; else process.env.MC_ITEMS = prev;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function menu(s: AskStore, mid: string, card: string | undefined, at: number, questions = [q()]): AskSet {
  const set = s.create(CH, questions, at);
  if (card) s.setCard(set.setId, card);
  questions.forEach((_q, i) => s.recordMessage(set.setId, i, i ? `${mid}${i}` : mid));
  return set;
}
const pick = (s: AskStore, set: AskSet, at: number, qi = 0) => s.answer(AskStore.customId(set.setId, qi), ["0"], at);

function world(list: Record<string, unknown>[]) {
  const dir = mkdtempSync(join(tmpdir(), "relink-")), file = join(dir, "items.json");
  dirs.push(dir);
  writeFileSync(file, JSON.stringify({ items: list.map((c) => ({ t: c.id, area: "Tools", cts: T, hist: [{ by: "job", cts: T }], ...c })) }));
  process.env.MC_ITEMS = file;
  const s = new AskStore(dir);
  setCardSource((ids) => s.answeredCards(ids));
  setAppliedSink((id, at, card) => s.markApplied(id, at, card));
  setFoldSource(() => s.foldState());
  const openMenus = () => new Set([...openMenuMsgIds(join(dir, "asks.json")), ...s.openFolded()]); // main.ts openMenuIds
  setOpenMenuSource(openMenus);
  const o = { file, mc: join(KIT, "mc"), receipts: join(dir, "none") };
  const read = (): Record<string, any>[] => JSON.parse(readFileSync(file, "utf8")).items;
  return {
    s, o, read, dir,
    /** What a job writes. */
    write: (id: string, over: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ items: read().map((c) => (c.id === id ? { ...c, ...over } : c)) })),
    card: (id = "card-b") => read().find((c) => c.id === id)!,
    relink: (beforeMove = false) => relinkFolded(s, G, { ...o, beforeMove }),
    /** main.ts noteMenuAnswer. */
    answered: (set: AskSet, text: string, mid: string, mc = o.mc) => {
      const folded = s.foldedAnswers([set.setId]);
      return markQueued({ messageIds: [mid], folded: [...folded.keys()], itemIds: [] }, { ...o, mc, answers: new Map([[mid, text], ...s.foldedAnswers()]) });
    },
    /** main.ts handleAskCancel. */
    cancel: (set: AskSet, at: number) => { const l = cancelLinks(s, s.cancel(set.setId, at)!); return clearCancelledCards(l.menuIds, { ...o, keep: l.keep }); },
    repair: () => {
      const r = repairRefs(parseCards(readFileSync(file, "utf8")), { sets: s.answeredCards(), fold: s.foldState(), openMenus: openMenus() }, new Map());
      return markQueued({ messageIds: r.messageIds, itemIds: [] }, { ...o, answers: new Map([...answeredMenuIds(join(dir, "asks.json")), ...s.foldedAnswers()]), only: new Set(r.cards) });
    },
    /** What the real R19 does with each card when it first sees it now and again `s` seconds later. */
    r19: (secs = 601): Record<string, unknown[]> => {
      const code = `import importlib.machinery, importlib.util, json, sys, time
sys.path.insert(0, ${JSON.stringify(KIT)})
import mc_steps
l = importlib.machinery.SourceFileLoader("ac", ${JSON.stringify(join(KIT, "mc-autoclear"))})
ac = importlib.util.module_from_spec(importlib.util.spec_from_loader("ac", l)); l.exec_module(ac)
items = json.load(open(${JSON.stringify(file)}))["items"]
ctx = {"live_ids": mc_steps.live_step_ids(union=True), "deadq": {}, "items": items}
first = [ac.r19(i, {**ctx, "now": 1000}, []) for i in items]
assert not any(first), first
print(json.dumps({i["id"]: ac.r19(i, {**ctx, "now": 1000 + ${secs}}, []) for i in items}))`;
      const r = Bun.spawnSync(["python3", "-B", "-c", code], { env: { ...process.env, MC_BOT_STATE_DIR: dir } });
      if (r.exitCode) throw new Error(r.stderr.toString());
      return JSON.parse(r.stdout.toString());
    },
  };
}
const haveMc = existsSync(join(KIT, "mc"));

describe.skipIf(!haveMc)("the cards of a folded menu (real mc and R19)", () => {
  test("late answer: R19 leaves the relinked card alone after 10 min, then the answer moves it", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }, { id: "card-c", s: "blocked", q: link(D) }, { id: "card-run", s: "running", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    expect(w.s.sweepRepeats(T + 5).duplicates).toHaveLength(1);
    expect(w.r19()["card-b"]).toHaveLength(2); // before the relink: partial "Needs a check", and the link goes
    expect(await w.relink()).toEqual(["card-b", "card-c"]);
    expect(w.read().map((c) => c.q)).toEqual([link(X), link(X), link(D)]);
    expect(w.card().by).toBe("bot:fold-relink");
    expect(w.r19(24 * 3600)).toEqual({ "card-b": [], "card-c": [], "card-run": [] });
    expect(await w.relink()).toEqual([]);
    pick(w.s, x, Date.now());
    expect((await w.answered(x, "Merge it", X)).sort()).toEqual(["card-b", "card-c"]);
    expect(w.card()).toMatchObject({ s: "partial", queued: expect.any(String) });
    expect(w.card().n).toMatch(/^📨 answered \d\d:\d\d: Merge it/);
    expect(w.card().q).toBeUndefined();
    expect(await w.repair()).toEqual([]);
  });

  test("the relink before the ✅ sends only a held card back to the duplicate; the answer moves the other one next", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D), action: "Pick one" }, { id: "card-h", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    menu(w.s, Y, "card-h", T + 6, [region]);
    await w.relink();
    pick(w.s, x, Date.now());
    expect(await w.relink(true)).toEqual(["card-h"]); // main.ts closeRepeatsOf
    expect(w.card("card-h")).toMatchObject({ s: "waiting", q: link(D) });
    expect(w.card()).toMatchObject({ s: "waiting", q: link(X) });
    expect(await w.answered(x, "Merge it", X)).toEqual(["card-b"]);
    expect(w.card().q).toBeUndefined();
  });

  test("the answer did not move the card: it gets its own link back, and the repair writes every answer", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, "card-b", T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    pick(w.s, x, T + 10);
    await w.relink();
    expect(w.card().q).toBe(link(`${X}1`));
    pick(w.s, x, Date.now(), 1);
    expect(await w.relink(true)).toEqual([]);
    expect(await w.answered(x, "Merge it; Europe", `${X}1`, "/bin/false")).toEqual([]); // the write failed
    expect(await w.relink()).toEqual(["card-b"]); // at once: main.ts runs this right after markQueued
    expect(w.card()).toMatchObject({ s: "waiting", q: link(D) }); // R2 would write only the answer of the question it links
    expect(await w.repair()).toEqual(["card-b"]);
    expect(w.card().n).toMatch(/: Merge it; Europe/);
  });

  test("a held card stays after the relink; the last answer moves it and removes the link", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, undefined, T + 1); // names no card: only the link of card-b leads to X
    w.s.sweepRepeats(T + 5);
    const own = menu(w.s, Y, "card-b", T + 6, [region]);
    await w.relink();
    pick(w.s, x, T + 10);
    expect(await w.answered(x, "Merge it", X)).toEqual([]);
    expect(await w.repair()).toEqual([]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(X) });
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(D) }); // its own link: mc-autoclear R2 would take a link to the answered X for its answer
    expect(await w.relink()).toEqual([]);
    expect(w.card().qAt).toBeUndefined(); // a moved link is no new question (mc-autogrind Release)
    pick(w.s, own, T + 20);
    expect(await w.answered(own, "Europe", Y)).toEqual(["card-b"]);
    expect(w.card().n).toMatch(/: Europe/);
    expect(w.card().q).toBeUndefined();
  });

  for (const back of [true, false]) test(`a held card (${back ? "own link back" : "still linked to the kept menu"}) whose other menu is cancelled: the repair moves it once on the kept answer`, async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, undefined, T + 1);
    w.s.sweepRepeats(T + 5);
    const own = menu(w.s, Y, "card-b", T + 6, [region]);
    await w.relink();
    pick(w.s, x, T + 10);
    expect(await w.answered(x, "Merge it", X)).toEqual([]);
    if (back) expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(back ? D : X));
    const cancelled = async () => { const r = await w.cancel(own, T + 20); await w.relink(); return r; };
    expect(await cancelled()).toEqual([]); // X is answered: its answer moves the card, the cancel does not
    expect(await w.repair()).toEqual(["card-b"]);
    expect(w.card().q).toBeUndefined();
    expect(w.s.foldState().relinked).toEqual([]);
    expect(w.s.foldState().answers.get(D)?.applied["card-b"]).toBeNumber();
  });

  test("a held card moves after the later menu that stands for it is answered", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    menu(w.s, Y, "card-b", T + 6, [region]);
    w.s.markAnswered([Y], "reply", T + 7, "what do you mean?");
    await w.relink();
    pick(w.s, x, T + 10);
    expect(await w.answered(x, "Merge it", X)).toEqual([]);
    const next = menu(w.s, Z, undefined, T + 11, [q({ id: "q10", question: "Europe or Asia for the copy of the data?", options: ["Europe", "Asia"] })]);
    w.s.standFor(next.setId, "q10", ["card-b"]);
    expect([...w.s.stillAsked()]).toEqual(["card-b"]);
    pick(w.s, next, T + 20);
    expect([...w.s.stillAsked()]).toEqual([]);
    expect(await w.answered(next, "Europe", Z)).toEqual(["card-b"]);
    expect(w.card()).toMatchObject({ s: "partial" });
    expect(w.card().q).toBeUndefined();
  });

  for (const relinked of [true, false])
    test(`both menus cancelled: the card has no dead link (${relinked ? "relinked" : "the relink failed"})`, async () => {
      const w = world([{ id: "card-b", s: "waiting", q: link(D), action: "Pick one" }, { id: "card-z", s: "waiting", q: link(D) }]);
      const x = menu(w.s, X, undefined, T);
      menu(w.s, D, "card-b", T + 1);
      w.s.sweepRepeats(T + 5);
      const own = menu(w.s, Y, "card-b", T + 6, [region]);
      if (relinked) await w.relink();
      expect(await w.cancel(x, T + 10)).toEqual(["card-z"]);
      expect(w.card()).toMatchObject({ s: "waiting", q: link(relinked ? X : D) }); // menu Y still asks
      expect(await w.cancel(own, T + 20)).toEqual(["card-b"]);
      expect(w.card()).toMatchObject({ s: "partial" });
      expect([w.card().q, w.card().action]).toEqual([undefined, undefined]);
    });

  test("the cancel of another card's menu does not touch a dead link", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    w.s.cancel(x.setId, T + 9);
    expect(await w.cancel(menu(w.s, Y, "card-q", T + 6, [region]), T + 10)).toEqual([]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(D) });
  });

  test("a half answer or an ask-back on the kept menu moves no relinked card; the full answer does", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }, { id: "card-n", s: "waiting", q: link(X) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, "card-b", T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.standFor(x.setId, "q1", ["card-b"]);
    w.s.close([d.setId], "asked-again", T + 5);
    await w.relink();
    pick(w.s, x, T + 10);
    expect(await w.relink()).toEqual(["card-b"]); // the open question; card-n asked the answered one itself
    expect([w.card().q, w.card("card-n").q]).toEqual([link(`${X}1`), link(X)]);
    expect(await markQueued({ messageIds: [X], itemIds: [] }, w.o)).toEqual(["card-n"]); // main.ts markHalfAnswered
    expect(w.s.closedSet(x.setId)).toBeNull();
    w.s.markAnswered([`${X}1`], "reply", T + 12, "what do you mean?");
    expect(await markQueued({ messageIds: [X, `${X}1`], itemIds: [] }, { ...w.o, askedBack: true })).toEqual([]);
    expect(w.card().s).toBe("waiting");
  });

  test("the owner answers the closed duplicate itself: its card moves, though it links the kept menu", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    menu(w.s, X, undefined, T);
    const d = menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    await w.relink();
    w.s.markAnswered([D], "late", T + 10, "Wait");
    expect(await w.answered(d, "Wait", D)).toEqual(["card-b"]);
    expect(w.card().n).toMatch(/: Wait/);
    expect(w.card().q).toBeUndefined();
  });

  test("the kept menu's message is deleted and posted again: the card follows", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    await w.relink();
    w.s.dropMessage(X);
    expect(await w.relink()).toEqual([]);
    w.s.recordMessage(x.setId, 0, Z);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(Z));
    pick(w.s, x, T + 10);
    expect(await w.answered(x, "Merge it", Z)).toEqual(["card-b"]);
    expect(w.card().q).toBeUndefined();
  });

  test("a menu posted again is the card's own menu: no way back to the lost message, and a half answer moves the card", async () => {
    const w = world([{ id: "card-a", s: "waiting", q: link(X), action: "Pick one" }, { id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, "card-a", T, [q(), region]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    await w.relink();
    w.s.dropMessage(X);
    w.s.recordMessage(x.setId, 0, Z);
    expect(await w.relink()).toEqual(["card-a", "card-b"]);
    expect(w.read().map((c) => c.q)).toEqual([link(Z), link(Z)]);
    expect(w.s.foldState().relinked).toEqual([{ card: "card-b", from: link(D), to: Z }]); // a real duplicate keeps its record
    pick(w.s, x, T + 10);
    expect(await markQueued({ messageIds: [Z], itemIds: [] }, w.o)).toEqual(["card-a"]); // main.ts markHalfAnswered
  });

  test("an ask-back on a menu posted again: the card keeps the link of the new message", async () => {
    const w = world([{ id: "card-a", s: "waiting", q: link(X), action: "Pick one" }]);
    const x = menu(w.s, X, "card-a", T);
    for (const [lost, next] of [[X, Z], [Z, Y]] as const) {
      w.s.dropMessage(lost);
      w.s.recordMessage(x.setId, 0, next);
      expect(await w.relink()).toEqual(["card-a"]);
    }
    w.s.markAnswered([Y], "reply", T + 7, "what do you mean?");
    expect(await w.relink()).toEqual([]);
    expect(w.card("card-a")).toMatchObject({ s: "waiting", q: link(Y) });
  });

  test("the relink runs before the answer moves the card: the card moves all the same", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, "card-b", T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    menu(w.s, Y, "card-b", T + 6, [region]);
    await w.relink();
    pick(w.s, x, T + 10);
    await w.relink();
    expect(await w.answered(x, "Merge it", X)).toEqual(["card-b"]);
    expect(w.card().n).toMatch(/: Merge it/);
    expect(w.card().q).toBeUndefined();
  });

  test("a card no menu names gets its own link back after an ask-back on the kept menu", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D), action: "Pick one" }]);
    menu(w.s, X, undefined, T);
    menu(w.s, D, undefined, T + 1);
    w.s.sweepRepeats(T + 5);
    await w.relink();
    w.s.markAnswered([X], "reply", T + 7, "what do you mean?");
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(D) });
  });

  test("a failed write keeps the old record, so the next pass finds the card again", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, "card-b", T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    await w.relink();
    pick(w.s, x, T + 10);
    expect(await relinkFolded(w.s, G, { ...w.o, mc: "/bin/false" })).toEqual([]);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(`${X}1`));
  });

  test("held by an ask-back, with no open menu to link: the card gets its own link back", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D), action: "Pick one" }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    menu(w.s, Y, "card-b", T + 6, [region]);
    w.s.markAnswered([Y], "reply", T + 7, "what do you mean?");
    await w.relink();
    expect(w.card().q).toBe(link(X));
    pick(w.s, x, T + 10);
    expect(await w.answered(x, "Merge it", X)).toEqual([]);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(D));
    expect(await w.relink()).toEqual([]);
    const next = menu(w.s, Z, "card-b", T + 11, [q({ id: "q10", question: "Europe or Asia for the copy of the data?" })]);
    pick(w.s, next, T + 20);
    expect(await w.answered(next, "Merge it", Z)).toEqual(["card-b"]);
  });

  test("a job links a second duplicate, and the owner answers that one", async () => {
    const D2 = `${D}2`.slice(-19);
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    menu(w.s, X, undefined, T);
    menu(w.s, D, undefined, T + 1);
    w.s.sweepRepeats(T + 5);
    await w.relink();
    const d2 = menu(w.s, D2, undefined, T + 6);
    w.write("card-b", { q: link(D2) });
    w.s.sweepRepeats(T + 7);
    expect(await w.relink()).toEqual(["card-b"]);
    w.s.markAnswered([D2], "late", T + 10, "Wait");
    expect(await w.answered(d2, "Wait", D2)).toEqual(["card-b"]);
    expect(w.card().n).toMatch(/: Wait/);
  });

  test("the kept menu closes while mc writes the card before: the next card is not linked to it", async () => {
    const w = world([{ id: "card-a", s: "waiting", q: link(D) }, { id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    menu(w.s, Y, "card-b", T + 6, [region]);
    const note = w.s.noteRelinked.bind(w.s);
    w.s.noteRelinked = (...a) => { const ok = note(...a); if (a[1] === "card-a") setTimeout(() => pick(w.s, x, T + 10), 0); return ok; };
    expect(await w.relink()).toEqual(["card-a"]);
    expect(w.read().map((c) => c.q)).toEqual([link(X), link(D)]);
    expect(await w.answered(x, "Merge it", X)).toEqual(["card-a"]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(D) });
  });

  test("the kept menu moves to another channel and the first post fails: the answer still moves the card", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, undefined, T + 1);
    w.s.sweepRepeats(T + 5);
    await w.relink();
    const other = "100000000000000077";
    expect(w.s.rehome(x.setId, other)?.old).toEqual([X]);
    expect(w.s.rehome(x.setId, other)?.old).toEqual([]);
    w.s.recordMessage(x.setId, 0, Z);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(Z).replace(CH, other));
    pick(w.s, x, T + 10);
    expect(await w.answered(x, "Merge it", Z)).toEqual(["card-b"]);
  });

  for (const when of ["before", "after"]) test(`the matching question of the kept menu has no message (lost ${when} the relink): the card never gets the other question's answer`, async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [region, q()]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    if (when === "after") await w.relink();
    w.s.dropMessage(`${X}1`);
    expect(await w.relink()).toEqual([]);
    pick(w.s, x, T + 10); // "region"
    expect(await markQueued({ messageIds: [X], itemIds: [] }, w.o)).toEqual([]);
    expect(await w.relink()).toEqual([]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(when === "after" ? `${X}1` : D) });
    w.s.recordMessage(x.setId, 1, Z);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(Z));
    pick(w.s, x, T + 20, 1);
    expect(await w.answered(x, "Merge it", Z)).toEqual(["card-b"]);
  });

  test("a card on an answered question of a kept menu whose next question has no message gets its own link back", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    await w.relink();
    expect(w.card().q).toBe(link(X));
    w.s.dropMessage(`${X}1`);
    pick(w.s, x, T + 10);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(D) });
    expect(await w.relink()).toEqual([]);
    w.s.recordMessage(x.setId, 1, Z);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(Z));
  });

  test("both messages of a menu are deleted and a job asks the questions again: the card links its own question", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(`${X}1`) }]);
    const x = menu(w.s, X, undefined, T, [region, q()]);
    w.s.dropMessage(X);
    w.s.dropMessage(`${X}1`);
    const y = menu(w.s, Y, undefined, T + 6, [region, q()]);
    w.s.fold(x.setId, y.setId);
    w.s.close([x.setId], "asked-again", T + 7);
    const again = new AskStore(w.dir); // the question of a lost message survives a restart
    expect(await relinkFolded(again, G, w.o)).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(`${Y}1`));
    expect(await relinkFolded(again, G, w.o)).toEqual([]);
  });

  for (const relinked of [true, false]) test(`the record of the duplicate is forgotten (${relinked ? "after" : "before"} the relink): no link to a question the card did not ask`, async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [region, q()]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    if (relinked) await w.relink();
    (w.s as unknown as { closed: Map<string, unknown> }).closed.delete(d.setId);
    expect(await w.relink()).toEqual([]);
    expect(w.card().q).toBe(link(relinked ? `${X}1` : D));
    pick(w.s, x, T + 10);
    expect(await w.relink()).toEqual([]);
  });

  test("the kept menu is folded again into a menu that no longer matches the first duplicate: the card goes on to its question there", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q({ question: "Should I merge the branch now and deploy it?" })]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    expect(await w.relink()).toEqual(["card-b"]);
    const y = menu(w.s, Y, undefined, T + 6, [region, q({ question: "Should I merge the branch now and deploy it?" })]);
    w.s.fold(x.setId, y.setId);
    w.s.close([x.setId], "asked-again", T + 7);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(`${Y}1`));
    expect(await w.relink()).toEqual([]);
    pick(w.s, y, T + 10);
    expect(await markQueued({ messageIds: [Y], itemIds: [] }, w.o)).toEqual([]);
    pick(w.s, y, T + 11, 1);
    expect(await w.answered(y, "Merge it", `${Y}1`)).toEqual(["card-b"]);
  });

  test("the tracker is unreadable after a failed write: the old record stays", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    await w.relink();
    pick(w.s, x, T + 10);
    const mc = join(w.dir, "mc"), text = readFileSync(w.o.file, "utf8");
    writeFileSync(mc, `#!/bin/sh\nprintf '{' > ${w.o.file}\nexit 1\n`, { mode: 0o755 });
    expect(await relinkFolded(w.s, G, { ...w.o, mc })).toEqual([]);
    writeFileSync(w.o.file, text);
    expect(w.s.foldState().relinked).toEqual([{ card: "card-b", from: link(D), to: X }]);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(`${X}1`));
  });

  test("the record of a cancelled kept menu is forgotten: the card keeps the link of the other open menu", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    const y = menu(w.s, Y, "card-b", T + 6, [region]);
    await w.cancel(x, T + 10);
    expect(await w.relink()).toEqual(["card-b"]);
    (w.s as unknown as { closed: Map<string, unknown> }).closed.delete(x.setId);
    expect(await w.relink()).toEqual([]);
    expect(w.card().q).toBe(link(Y));
    pick(w.s, y, T + 20);
    expect(await w.answered(y, "Europe", Y)).toEqual(["card-b"]);
  });

  test("mc writes the link and then fails: the record stays, and a half answer moves nobody", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    const mc = join(w.dir, "mc");
    writeFileSync(mc, `#!/bin/sh\n${w.o.mc} "$@"\nexit 1\n`, { mode: 0o755 });
    expect(await relinkFolded(w.s, G, { ...w.o, mc })).toEqual(["card-b"]);
    await w.relink();
    expect(w.s.foldState().relinked).toEqual([{ card: "card-b", from: link(D), to: X }]);
    pick(w.s, x, T + 10);
    expect(await markQueued({ messageIds: [X], itemIds: [] }, w.o)).toEqual([]);
  });

  test("a job took the card and linked the kept menu itself: the old record is gone, and a half answer moves the card", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    await w.relink();
    w.write("card-b", { s: "running", q: undefined });
    await w.relink();
    expect(w.s.foldState().relinked).toEqual([]);
    w.write("card-b", { s: "waiting", q: link(X) });
    pick(w.s, x, T + 10);
    expect(await markQueued({ messageIds: [X], itemIds: [] }, w.o)).toEqual(["card-b"]);
  });

  test("a relink fails while the kept menu gets its last answer: the card that another menu holds stays", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T, [q(), region]);
    const d = menu(w.s, D, undefined, T + 1);
    w.s.fold(d.setId, x.setId);
    w.s.close([d.setId], "asked-again", T + 5);
    menu(w.s, Y, "card-b", T + 6, [q({ id: "q3", question: "Who writes the release text?" })]);
    await w.relink();
    pick(w.s, x, T + 10);
    const note = w.s.noteRelinked.bind(w.s);
    w.s.noteRelinked = (...a) => { const ok = note(...a); pick(w.s, x, T + 11, 1); return ok; };
    expect(await relinkFolded(w.s, G, { ...w.o, mc: "/bin/false" })).toEqual([]);
    expect(w.s.foldState().relinked).toEqual([{ card: "card-b", from: link(D), to: X }]);
    expect(await w.answered(x, "Merge it", X)).toEqual([]);
    expect(w.card()).toMatchObject({ s: "waiting", q: link(X) });
  });

  for (const relinked of [true, false]) test(`the kept menu is cancelled while another menu asks the card (${relinked ? "relinked" : "not relinked yet"}): the card links that menu, and its full answer moves it`, async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }]);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    const y = menu(w.s, Y, "card-b", T + 6, [region, q({ id: "q3", question: "Who writes the release text?" })]);
    if (relinked) await w.relink();
    expect(await w.cancel(x, T + 10)).toEqual([]);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(Y));
    expect(w.r19(24 * 3600)).toEqual({ "card-b": [] });
    pick(w.s, y, T + 20);
    expect(await markQueued({ messageIds: [Y], itemIds: [] }, w.o)).toEqual([]);
    expect(await w.relink()).toEqual(["card-b"]);
    expect(w.card().q).toBe(link(`${Y}1`));
    pick(w.s, y, T + 21, 1);
    expect(await w.answered(y, "Merge it", `${Y}1`)).toEqual(["card-b"]);
    expect(w.card().q).toBeUndefined();
    expect(w.s.foldState().relinked).toEqual([]);
  });

  test("the kept menu is cancelled, then the other menu too: the card has no dead link; an ask-back there keeps its link", async () => {
    for (const end of ["cancel", "ask-back"]) {
      const w = world([{ id: "card-b", s: "waiting", q: link(D), action: "Pick one" }]);
      const x = menu(w.s, X, undefined, T);
      menu(w.s, D, "card-b", T + 1);
      w.s.sweepRepeats(T + 5);
      const y = menu(w.s, Y, "card-b", T + 6, [region]);
      await w.relink();
      await w.cancel(x, T + 10);
      await w.relink();
      if (end === "cancel") {
        expect(await w.cancel(y, T + 20)).toEqual(["card-b"]);
        expect([w.card().q, w.card().action]).toEqual([undefined, undefined]);
      } else {
        w.s.markAnswered([Y], "reply", T + 20, "what do you mean?");
        expect(await w.relink()).toEqual([]);
        expect(w.card()).toMatchObject({ s: "waiting", q: link(Y) });
      }
    }
  });

  test("a chain, a link that changed meanwhile and a restart", async () => {
    const w = world([{ id: "card-b", s: "waiting", q: link(D) }, { id: "card-c", s: "open", q: link(D) }]);
    menu(w.s, X, undefined, T + 1);
    menu(w.s, D, "card-b", T + 2);
    w.s.sweepRepeats(T + 5);
    await w.relink();
    menu(w.s, Y, undefined, T); // older than X: X is folded into it
    w.s.sweepRepeats(T + 6);
    const again = new AskStore(w.dir);
    expect(again.openFolded().sort()).toEqual([X, D]);
    expect(await relinkFolded(again, G, w.o)).toEqual(["card-b", "card-c"]);
    expect(w.read().map((c) => c.q)).toEqual([link(Y), link(Y)]);
    const logs: string[] = [];
    menu(again, Z, undefined, T - 1);
    again.sweepRepeats(T + 7);
    // A wrapper that rewrites the link first: the compare-and-set refuses the write.
    const mc = join(w.dir, "mc");
    writeFileSync(mc, `#!/bin/sh\n${w.o.mc} q "$2" ${link("1450000000641728512")} >/dev/null\nexec ${w.o.mc} "$@"\n`, { mode: 0o755 });
    expect(await relinkFolded(again, G, { ...w.o, mc, log: (l) => logs.push(l) })).toEqual([]);
    expect(w.card().q).toBe(link("1450000000641728512"));
    expect(logs[0]).toContain("card-b not linked to the kept menu");
  });
});

describe("foldTargets", () => {
  test("the card links the open question that asks the same thing", () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T, [region, q()]);
    const d = menu(s, D, "card-b", T + 1);
    s.fold(d.setId, x.setId);
    s.close([d.setId], "asked-again", T + 2);
    expect([...foldTargets(s, G)]).toEqual([[D, { setId: x.setId, url: link(`${X}1`) }]]);
    pick(s, x, T + 3, 1); // that question has its answer; the menu waits for the other one
    expect(foldTargets(s, G).get(D)?.url).toBe(link(X));
    pick(s, x, T + 4);
    expect(foldTargets(s, G).size).toBe(0);
  });
  test("a lost message of a two-question menu waits for the same question", () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T, [region, q()]);
    s.dropMessage(`${X}1`);
    expect(foldTargets(s, G).size).toBe(0); // not the other question
    s.recordMessage(x.setId, 1, Z);
    expect(foldTargets(s, G).get(`${X}1`)?.url).toBe(link(Z));
  });
  test("a duplicate with its own answer, and an unposted kept menu, are no target", () => {
    const s = new AskStore();
    const x = menu(s, X, undefined, T), d = menu(s, D, "card-b", T + 1);
    s.sweepRepeats(T + 5);
    s.dropMessage(X);
    expect(foldTargets(s, G).size).toBe(0);
    s.recordMessage(x.setId, 0, Z);
    expect(foldTargets(s, G).get(D)?.url).toBe(link(Z));
    s.markAnswered(Object.values(d.messageIds!), "reply", T + 8, "Wait");
    expect([...foldTargets(s, G).keys()]).toEqual([X]); // the lost message of the kept menu itself
  });
});

describe("no second menu for a card whose menu was folded", () => {
  const setup = (relink: (s: AskStore, items: McItem[]) => Promise<string[]>) => {
    const dir = mkdtempSync(join(tmpdir(), "relink-")); dirs.push(dir);
    const s = new AskStore(dir), items: McItem[] = [{ id: "card-b", t: "B", s: "waiting", action: "Pick the merge order", q: link(D), cts: T } as McItem];
    const asked: string[] = [];
    let changed = 0;
    const clock = { now: T };
    const oq = new OwnerQuestions({
      asks: s, guildId: G, chiefId: CH, mcDir: dir, stateDir: dir, items: () => items, log: () => {}, strip: async () => {}, link: async () => {},
      chanInfo: async () => ({ name: "job", archived: false, trading: false }), cardChannel: () => CH, changed: () => { changed++; },
      ask: async (_ch, question) => { asked.push(question.question); return Z; }, relinkFolded: () => relink(s, items), now: () => clock.now,
    } as Partial<OwnerQuestionDeps> as OwnerQuestionDeps);
    return { s, dir, items, asked, oq, clock, changed: () => changed };
  };
  test("the audit relinks the card, also when it read the tracker before the fold, and posts nothing", async () => {
    for (const works of [true, false]) {
      const w = setup(async (s, items) => { const to = foldTargets(s, G).get(D); if (!works || !to || items[0]!.q === to.url) return []; items[0]!.q = to.url; return ["card-b"]; });
      menu(w.s, X, undefined, T);
      menu(w.s, D, "card-b", T + 1);
      const before = structuredClone(w.items);
      w.s.sweepRepeats(T + 5);
      for (const now of [T + 10, T + 200_000, T + 400_000]) { w.clock.now = now; await w.oq.postSteps(before); } // past the 90 s step limit
      expect([w.asked, w.changed()]).toEqual([[], works ? 1 : 0]);
      expect(w.items[0]!.q).toBe(link(works ? X : D));
    }
  });
  test("a card that waits for its other open menu after the kept one is answered gets no step menu", async () => {
    const w = setup(async () => []);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    const own = menu(w.s, Y, "card-b", T + 6, [region]);
    pick(w.s, x, T + 10);
    for (const now of [T + 10, T + 200_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
    expect(w.asked).toEqual([]);
    w.s.close([own.setId], "closed", T + 20);
    for (const now of [T + 400_000, T + 600_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
    expect(w.asked).toHaveLength(1); // nothing asks any more
  });
  test("a card that waits for another open menu that only stands for it gets no step menu; an answered question does not count", async () => {
    const w = setup(async () => []);
    const x = menu(w.s, X, undefined, T);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    const other = menu(w.s, Y, undefined, T + 6, [region, q({ id: "q2", question: "Who writes the release text?" })]);
    w.s.standFor(other.setId, "q9", ["card-b"]);
    pick(w.s, x, T + 10);
    for (const now of [T + 10, T + 200_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
    expect(w.asked).toEqual([]);
    pick(w.s, other, T + 200_001); // the open question that is left waits for nobody
    for (const now of [T + 400_000, T + 600_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
    expect(w.asked).toHaveLength(1);
  });
  test("a menu that can not be posted again does not keep the step menu away", async () => {
    const w = setup(async () => []);
    const x = menu(w.s, D, "card-b", T);
    w.s.dropMessage(D);
    await w.oq.postSteps(w.items);
    expect(w.asked).toEqual([]); // the audit posts the same menu again
    for (let n = 0; n < MAX_REPOSTS; n++) w.s.countRepost(x.setId);
    for (const now of [T + 10, T + 200_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
    expect(w.asked).toHaveLength(1);
  });
  test("only an open question the owner can still answer for the card keeps the step menu away", async () => {
    const posts = async (own: boolean, then: (s: AskStore, y: AskSet) => void, end = (s: AskStore, x: AskSet) => { pick(s, x, T + 10); }) => {
      const w = setup(async () => []);
      const x = menu(w.s, X, undefined, T);
      menu(w.s, D, "card-b", T + 1);
      w.s.sweepRepeats(T + 5);
      const y = menu(w.s, Y, own ? "card-b" : undefined, T + 6, [region]);
      if (!own) w.s.standFor(y.setId, "q9", ["card-b", "card-c"]);
      end(w.s, x);
      then(w.s, y);
      for (const now of [T + 20, T + 200_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
      return w.asked.length;
    };
    const lost = (max: number) => (s: AskStore, y: AskSet) => { s.dropMessage(Y); for (let n = 0; n < max; n++) s.countRepost(y.setId); };
    for (const own of [true, false]) expect([await posts(own, () => {}), await posts(own, lost(0)), await posts(own, lost(MAX_REPOSTS))]).toEqual([0, 0, 1]);
    // The card got its own answer to the question of the menu that stood for it.
    const answered = (s: AskStore) => { pick(s, menu(s, Z, "card-b", T + 11, [region]), T + 12); };
    expect(await posts(false, answered)).toBe(1);
    // The same after an ask-back on the kept menu, which still holds the card.
    expect(await posts(false, answered, (s) => { s.markAnswered([X], "reply", T + 10, "what do you mean?"); })).toBe(1);
  });
  test("a kept menu with a live message has the card's question, also when it can not be posted again and the relink fails", async () => {
    const w = setup(async () => []);
    const x = menu(w.s, X, undefined, T);
    for (let n = 0; n < MAX_REPOSTS; n++) w.s.countRepost(x.setId);
    menu(w.s, D, "card-b", T + 1);
    w.s.sweepRepeats(T + 5);
    for (const now of [T + 10, T + 200_000]) { w.clock.now = now; await w.oq.postSteps(w.items); }
    expect(w.asked).toEqual([]);
  });
  test("POST /asks/close: nothing runs between the decision and the close, then the card is linked", async () => {
    const w = setup(async (s, items) => { items[0]!.q = foldTargets(s, G).get(D)!.url; return ["card-b"]; });
    const d = menu(w.s, D, "card-b", T);
    menu(w.s, X, undefined, T + 1);
    expect((await w.oq.closable([d.setId], "asked-again")).close).toEqual([d.setId]);
    expect(w.items[0]!.q).toBe(link(D));
    w.s.close([d.setId], "asked-again", T + 5);
    await w.oq.relinkFolded();
    expect(w.items[0]!.q).toBe(link(X));
    expect(readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8")).toMatch(/const done = asks\.close\(close, [^\n]*\n\s*void ownerQuestions\.relinkFolded\(\);/);
  });
  test("the destroy of a relinked card keeps a menu that a live card waits on", async () => {
    const card = (id: string, over: Partial<McItem>) => ({ id, t: id, s: "waiting", cts: T, ...over }) as McItem;
    const destroy = async (owner: string | undefined, others: McItem[], gone = ["card-b"]) => {
      const w = setup(async () => []);
      const x = menu(w.s, X, owner, T);
      const d = menu(w.s, D, undefined, T + 1);
      w.s.fold(d.setId, x.setId);
      w.s.close([d.setId], "asked-again", T + 5);
      w.items.splice(0, 1, ...others); // mc writes the tracker before it asks for the close
      writeFileSync(join(w.dir, "destroyed.jsonl"), gone.map((id) => `${JSON.stringify({ id })}\n`).join(""));
      return (await w.oq.closable([x.setId], "card card-b destroyed")).close.length === 1;
    };
    expect(await destroy("card-a", [])).toBe(false); // the menu of another card
    expect(await destroy("card-a", [], ["card-a", "card-b"])).toBe(true);
    for (const c of [{ q: link(X) }, { q: link(D) }, { src: link(X) }, { s: "running", q: link(X) }] as Partial<McItem>[]) expect(await destroy(undefined, [card("card-c", c)])).toBe(false);
    for (const c of [{ q: link(Y) }, { s: "done", q: link(X) }, { s: "running", src: link(X) }] as Partial<McItem>[]) expect(await destroy(undefined, [card("card-c", c)])).toBe(true);
    expect(await destroy(undefined, [card("card-c", { q: link(X) })], ["card-c", "card-b"])).toBe(false); // a new card with the id of a destroyed one
    expect(await destroy("card-b", [card("card-b", { q: link(X) })])).toBe(true); // a tracker copy from before the destroy
  });
});
