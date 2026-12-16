// Card ux-answer-moves-card (owner 2026-11-12): an answer to an ask set posted with `card` moves that card from
// blocked/waiting to queued (partial + `queued`) itself, compare-and-set (fm set --from), and its ⛔ row drops.
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore } from "../../src/ask/ask.ts";
import { needsYouGroup, type FmItem } from "../../src/board/needsyou.ts";
import { ANSWER_FROM, answeredCardRefs, blockedReceipts, markQueued, matchAnsweredSets, parseCards, setAppliedSink, setCardSource, type AnsweredSet, type Card } from "../../src/board/queued.ts";

const G = "100000000000000002";
const CH = "100000000000000031";
const link = (m: string) => `https://discord.com/channels/${G}/${CH}/${m}`;
const MENU = "1450000000599785472";
const OTHER = "1450000000612368384";
const set = (card: string, at: number, menuIds = [MENU]): AnsweredSet => ({ card, at, menuIds });

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "answer-moves-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  setCardSource(() => []);
  setAppliedSink(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("matchAnsweredSets", () => {
  test("a card the set names moves without any q/src link, only when the answer is newer than its last write", () => {
    const items: Card[] = [
      { id: "blk", s: "blocked", cts: 1_000 },
      { id: "wait", s: "waiting", q: link(OTHER), cts: 1_000 },
      { id: "late", s: "blocked", cts: 9_000 }, // a job re-blocked it after the answer
      { id: "busy", s: "running", cts: 1_000 },
      { id: "fin", s: "done", cts: 1_000 },
      { id: "gate-x", s: "blocked", t: "Normal gate- prefix card", cts: 1_000 },
      { id: "gate-flag", s: "blocked", gate: true, cts: 1_000 },
      { id: "gate-title", s: "blocked", t: "Gate: pause", cts: 1_000 },
      { id: "timed", s: "waiting", until: "2099-10-20T09:30:00-04:00", cts: 1_000 },
      { id: "again", s: "blocked", cts: 1_000, queued: 6_000 }, // already queued for a newer answer
    ];
    const sets = ["blk", "wait", "late", "busy", "fin", "gate-x", "gate-flag", "gate-title", "timed", "again"].map((c) => set(c, 5_000));
    expect([...matchAnsweredSets(items, sets).keys()]).toEqual(["blk", "wait", "gate-x"]);
  });

  test("partial moves only with a blocked receipt newer than its last answer but older than this answer, never when paused", () => {
    const items: Card[] = [
      { id: "rcpt", s: "partial", cts: 1_000 },
      { id: "work", s: "partial", cts: 1_000 },
      { id: "pause", s: "partial", cts: 1_000, n: "⏹️ Paused: by owner" },
      { id: "newer", s: "partial", cts: 1_000 }, // the worker's blocked receipt came after this answer
    ];
    const blockedAt = new Map([["rcpt", 900], ["pause", 900], ["newer", 6_000]]);
    const sets = ["rcpt", "work", "pause", "newer"].map((c) => set(c, 5_000));
    expect([...matchAnsweredSets(items, sets, blockedAt).keys()]).toEqual(["rcpt"]);
  });

  test("q on this set's menu skips the cts check (fast answer); q on another open menu keeps the card waiting", () => {
    const items: Card[] = [
      { id: "fast", s: "waiting", q: link(MENU), cts: 9_000 }, // the worker wrote q after the owner answered
      { id: "other", s: "blocked", q: link(OTHER), cts: 1_000 }, // still waits on another open menu
      { id: "closedq", s: "blocked", q: link(OTHER), cts: 1_000 },
    ];
    const sets = [set("fast", 5_000), set("other", 5_000), set("closedq", 5_000)];
    expect([...matchAnsweredSets(items, sets, new Map(), { openMenus: new Set([OTHER]) }).keys()]).toEqual(["fast"]);
    expect([...matchAnsweredSets(items, sets, new Map(), { openMenus: new Set() }).keys()]).toEqual(["fast", "other", "closedq"]);
    // Once per answer: after the bot moved the card on this answer (applied), a q left on the menu is no exception.
    expect(answeredCardRefs(items, sets, new Map(), { openMenus: new Set([OTHER]) }).cards).toEqual(["fast"]);
    expect(answeredCardRefs(items, [{ ...set("fast", 5_000), applied: 5_001 }], new Map()).cards).toEqual([]);
  });

  test("src stands for the question only on a receipt-blocked card without q", () => {
    const receipt = "🧾 Receipt blocked (11-12 21:00): needs the owner's pick";
    const items: Card[] = [
      { id: "rsrc", s: "blocked", src: link(MENU), n: receipt, cts: 9_000 },
      { id: "plain", s: "blocked", src: link(MENU), n: "old request", cts: 9_000 }, // src is history, not the question
      { id: "withq", s: "blocked", src: link(MENU), q: link(OTHER), n: receipt, cts: 9_000 }, // q names another message
    ];
    const sets = ["rsrc", "plain", "withq"].map((c) => set(c, 5_000));
    expect(answeredCardRefs(items, sets, new Map()).cards).toEqual(["rsrc"]);
  });

  test("parseCards: cts is the newest write that is not the bot's own answer mark (a failed CAS stays repairable)", () => {
    const hist = [{ by: "pane:wB:p1", cts: 1_000 }, { by: "owner:discord:answer", cts: 6_000 }, { by: "owner:discord:answer", cts: 6_001 }];
    const [c] = parseCards(JSON.stringify({ items: [{ id: "blk", s: "blocked", cts: 6_001, hist }] }));
    expect(c?.cts).toBe(1_000);
    expect(matchAnsweredSets(c ? [c] : [], [set("blk", 5_000)]).has("blk")).toBe(true);
    const [d] = parseCards(JSON.stringify({ items: [{ id: "x", s: "blocked", cts: 6_001, hist: hist.slice(1) }] }));
    expect(d?.cts).toBe(6_001); // only bot writes known: the plain cts (no move on an older answer)
    // Other owner writes through the bot (Stop, ✅ done, secret drops) are real writes.
    const [e] = parseCards(JSON.stringify({ items: [{ id: "y", s: "partial", cts: 6_001, hist: [...hist, { by: "owner:discord", cts: 7_000 }] }] }));
    expect(e?.cts).toBe(7_000);
  });

  test("the newest answer per card counts; answeredCardRefs lists that set's menus and cards, never a card without cts", () => {
    const items: Card[] = [{ id: "blk", s: "blocked", cts: 3_000 }, { id: "old", s: "blocked" }];
    const sets = [set("blk", 2_000, ["1"]), set("blk", 4_000, ["2", "3"]), set("old", 4_000, ["4"])];
    expect(matchAnsweredSets(items, sets).get("blk")?.at).toBe(4_000);
    expect(matchAnsweredSets(items, sets).has("old")).toBe(true); // live answer: an old card without cts moves
    expect(answeredCardRefs(items, sets, new Map())).toEqual({ messageIds: ["2", "3"], cards: ["blk"] });
  });
});

describe("AskStore.answeredCards", () => {
  const q = (id: string) => ({ id, question: `Q ${id}?`, options: ["A", "B"], multi: false });

  test("only completely answered sets with a card, matched by menu id", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x"), q("y")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    store.recordMessage(a.setId, 1, "m-a1");
    expect(store.answer(`ask:${a.setId}:0`, ["0"], 2_000)).toBe("partial");
    expect(store.answeredCards(["m-a0"])).toEqual([]); // half answered: the job still waits for the rest
    expect(store.answer(`ask:${a.setId}:1`, ["1"], 3_000)).toMatchObject({ setId: a.setId });
    expect(store.answeredCards(["m-a1"])).toEqual([{ setId: a.setId, card: "card-a", at: 3_000, menuIds: ["m-a0", "m-a1"] }]);
    expect(store.answeredCards(["unrelated"])).toEqual([]);

    const b = store.create("c1", [q("z")], 1_000); // no card: nothing to move
    store.recordMessage(b.setId, 0, "m-b0");
    store.answer(`ask:${b.setId}:0`, ["0"], 3_000);
    const c = store.create("c1", [q("w")], 1_000); // cancelled: not an answer
    store.setCard(c.setId, "card-c");
    store.recordMessage(c.setId, 0, "m-c0");
    store.cancel(c.setId, 3_000);
    expect(store.answeredCards().map((s) => s.card)).toEqual(["card-a"]);
  });

  test("a reply that asks back is no answer", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    const re: string[] = [];
    store.markAnswered(["m-a0"], "reply", 2_000, "what do you mean?", re);
    expect(store.answeredCards(["m-a0"])).toEqual([]);
    expect(re).toEqual([]);
    store.markAnswered(["m-a0"], "reply", 3_000, "Go with B, ship it", re);
    expect(store.answeredCards(["m-a0"])).toEqual([{ setId: a.setId, card: "card-a", at: 3_000, menuIds: ["m-a0"] }]);
    expect(re).toEqual([a.setId]); // the caller queues the card although the set was logged on the ask-back
    store.markAnswered(["m-a0"], "reply", 9_000, "thanks", re); // a stray comment later is no new answer
    expect(store.answeredCards(["m-a0"])[0]?.at).toBe(3_000);
    expect(re).toEqual([a.setId]);
  });

  test("an ask-back, then a button pick: the pick is the answer, a later comment changes nothing", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    store.markAnswered(["m-a0"], "reply", 2_000, "what do you mean?");
    expect(store.answer(`ask:${a.setId}:0`, ["1"], 3_000)).toMatchObject({ setId: a.setId });
    expect(store.answeredCards(["m-a0"])).toEqual([{ setId: a.setId, card: "card-a", at: 3_000, menuIds: ["m-a0"] }]);
    const re: string[] = [];
    expect(store.markAnswered(["m-a0"], "reply", 9_000, "thanks", re)).toEqual([]);
    expect(re).toEqual([]);
    expect(store.answeredCards(["m-a0"])[0]?.at).toBe(3_000);
  });

  test("two questions: Q0 asked back, Q1 answered, then a Q0 pick: the pick's time is the answer time", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x"), q("y")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    store.recordMessage(a.setId, 1, "m-a1");
    store.markAnswered(["m-a0"], "reply", 2_000, "what do you mean?");
    store.markAnswered(["m-a1"], "reaction", 2_500);
    expect(store.answeredCards(["m-a0"])).toEqual([]); // Q0 is still asked back
    expect(store.answer(`ask:${a.setId}:0`, ["1"], 5_000)).toBe("partial");
    expect(store.answeredCards(["m-a0"])).toEqual([{ setId: a.setId, card: "card-a", at: 5_000, menuIds: ["m-a0", "m-a1"] }]);
  });

  test("a closed set closed on an ask-back: a later real answer is reported as re-answered at its own time", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    store.markAnswered(["m-a0"], "reply", 2_000, "what do you mean?");
    expect(store.close([a.setId], "closed", 2_100)).toEqual([a.setId]);
    const re: string[] = [];
    expect(store.markAnswered(["m-a0"], "text", 9_000, "Use B, ship it", re)).toEqual([a.setId]);
    expect(re).toEqual([a.setId]);
    expect(store.answeredCards(["m-a0"])).toEqual([{ setId: a.setId, card: "card-a", at: 9_000, menuIds: ["m-a0"] }]);
  });

  test("a pick that completes a set already answered by responses keeps that answer time and its applied mark", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x"), q("y")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    store.recordMessage(a.setId, 1, "m-a1");
    store.markAnswered(["m-a0"], "reply", 2_000, "Go with B");
    store.markAnswered(["m-a1"], "reaction", 2_500);
    store.markApplied(a.setId, 3_000); // the bot moved the card on that answer
    expect(store.answer(`ask:${a.setId}:1`, ["0"], 6_000)).toBe("partial");
    expect(store.answer(`ask:${a.setId}:0`, ["1"], 7_000)).toMatchObject({ setId: a.setId });
    expect(store.answeredCards(["m-a0"])).toEqual([{ setId: a.setId, card: "card-a", at: 2_500, menuIds: ["m-a0", "m-a1"], applied: 3_000 }]);
  });

  test("an ✏️ Other that asks back is no answer; the real pick after it is the answer time", () => {
    const store = new AskStore(tmp(), 1_000);
    const a = store.create("c1", [q("x"), q("y")], 1_000);
    store.setCard(a.setId, "card-a");
    store.recordMessage(a.setId, 0, "m-a0");
    store.recordMessage(a.setId, 1, "m-a1");
    expect(store.answer(`ask:${a.setId}:0`, [], 2_000, "what do you mean?")).toBe("partial");
    store.markAnswered(["m-a1"], "reaction", 2_500); // every menu responded to: the set counts as answered
    expect(store.answeredCards(["m-a0"])).toEqual([]); // Q0 only asked back
    expect(store.answer(`ask:${a.setId}:0`, ["0"], 5_000)).toBe("partial");
    expect(store.answeredCards(["m-a0"])).toEqual([{ setId: a.setId, card: "card-a", at: 5_000, menuIds: ["m-a0", "m-a1"] }]);
  });
});

describe("markQueued with the answered set's card", () => {
  const fakeFm = (dir: string, body: string) => {
    const fm = join(dir, "fm");
    writeFileSync(fm, `#!/bin/sh\n${body}\n`);
    chmodSync(fm, 0o755);
    return fm;
  };

  test("fake fm: queued field, CAS set with the answer, q of the answered menu removed", async () => {
    const dir = tmp();
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [{ id: "blk", s: "blocked", src: link(OTHER), cts: 1_000 }, { id: "wq", s: "waiting", q: link(MENU), cts: 1_000 }] }));
    const calls = join(dir, "calls");
    const fm = fakeFm(dir, `echo "$*" >> ${calls}`);
    setCardSource((ids) => (ids.includes(MENU) ? [set("blk", 5_000), set("wq", 5_000)] : []));
    const now = new Date(2026, 10, 12, 21, 30).getTime();
    const got = await markQueued({ messageIds: [MENU], itemIds: [] }, { file: items, fm, now, receipts: join(dir, "none"), answers: new Map([[MENU, "2 Ship it"]]) });
    expect(got).toEqual(["wq", "blk"]);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      `field wq queued ${now}`,
      `set wq partial 📨 answered 21:30: 2 Ship it --from ${ANSWER_FROM}`,
      "q wq -",
      `field blk queued ${now}`,
      `set blk partial 📨 answered 21:30: 2 Ship it --from ${ANSWER_FROM}`,
    ]);
  });

  test("asked back: the set's card is not moved", async () => {
    const dir = tmp();
    const items = join(dir, "items.json");
    writeFileSync(items, JSON.stringify({ items: [{ id: "blk", s: "blocked", cts: 1_000 }] }));
    const calls = join(dir, "calls");
    const fm = fakeFm(dir, `echo "$*" >> ${calls}`);
    setCardSource(() => [set("blk", 5_000)]);
    expect(await markQueued({ messageIds: [MENU], itemIds: [] }, { file: items, fm, receipts: join(dir, "none"), askedBack: true })).toEqual([]);
    expect(existsSync(calls)).toBe(false);
  });

  const hm = (ms: number) => `${String(new Date(ms).getHours()).padStart(2, "0")}:${String(new Date(ms).getMinutes()).padStart(2, "0")}`;

  test("fake fm: a refused CAS (card moved, exit 3) removes the queued mark; another failure restores the earlier one", async () => {
    for (const [code, back] of [[3, "-"], [1, "500"]] as const) {
      const dir = tmp();
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [{ id: "blk", s: "blocked", cts: 1_000, queued: 500 }] }));
      const calls = join(dir, "calls");
      const fm = fakeFm(dir, `echo "$*" >> ${calls}\n[ "$1" = set ] && { echo "card moved: blk is running" >&2; exit ${code}; }\nexit 0`);
      setCardSource(() => [set("blk", 5_000)]);
      const logs: string[] = [];
      expect(await markQueued({ messageIds: [MENU], itemIds: [] }, { file: items, fm, now: 7_000, receipts: join(dir, "none"), log: (s) => logs.push(s) })).toEqual([]);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["field blk queued 7000", `set blk partial 📨 answered ${hm(7_000)}; working --from ${ANSWER_FROM}`, `field blk queued ${back}`]);
      expect(logs.join("\n")).toContain(code === 3 ? "card moved, not marked for blk" : "fm failed for blk");
    }
  });

  test("fake fm: `only` writes just the repair's cards; q that is not a menu of the set stays", async () => {
    const dir = tmp();
    const items = join(dir, "items.json");
    // "byq" matches by its q link (the old path); "src" has q on the request message the menu replied to.
    writeFileSync(items, JSON.stringify({ items: [{ id: "byq", s: "blocked", q: link(MENU), cts: 1_000 }, { id: "src", s: "blocked", q: link(OTHER), cts: 1_000 }] }));
    const calls = join(dir, "calls");
    const fm = fakeFm(dir, `echo "$*" >> ${calls}`);
    setCardSource(() => [set("src", 5_000)]);
    const got = await markQueued({ messageIds: [MENU, OTHER], itemIds: [] }, { file: items, fm, now: 7_000, receipts: join(dir, "none"), only: new Set(["src"]) });
    expect(got).toEqual(["src"]);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["field src queued 7000", `set src partial 📨 answered ${hm(7_000)}; working --from ${ANSWER_FROM}`]);
  });

  test("answer while running, then the worker's blocked receipt --q names that menu: the repair moves it once", async () => {
    // fm-autoclear R11: a receipt --src becomes src (card blocked), a receipt --q becomes q (card waiting).
    const variants = [
      { blocked: { s: "blocked", src: link(MENU), n: "🧾 Receipt blocked (11-12 21:00): needs the owner's pick" }, qGone: false },
      { blocked: { s: "blocked", q: link(MENU) }, qGone: true },
    ];
    for (const v of variants) {
      const dir = tmp();
      const items = join(dir, "items.json");
      const calls = join(dir, "calls");
      const fm = fakeFm(dir, `echo "$*" >> ${calls}`);
      const s: AnsweredSet = { setId: "s1", card: "job", at: 5_000, menuIds: [MENU] };
      setCardSource(() => [s]);
      setAppliedSink((id, at) => {
        if (id === s.setId) s.applied = at;
      });
      const receipts = join(dir, "receipts");
      mkdirSync(receipts);
      // Live: the card is running (its job asked and keeps working) when the owner answers.
      writeFileSync(items, JSON.stringify({ items: [{ id: "job", s: "running", cts: 4_000 }] }));
      expect(await markQueued({ messageIds: [MENU], itemIds: [] }, { file: items, fm, now: 5_000, receipts })).toEqual([]);
      // The worker ends with a blocked receipt --q <that menu>, written after the answer.
      writeFileSync(join(receipts, "job.json"), JSON.stringify({ card: "job", result: "blocked", tsMs: 7_000 }));
      writeFileSync(items, JSON.stringify({ items: [{ id: "job", ...v.blocked, cts: 8_000 }] }));
      const repair = () => answeredCardRefs(parseCards(readFileSync(items, "utf8")), [s], blockedReceipts(receipts));
      const r = repair();
      expect(r.cards).toEqual(["job"]);
      expect(await markQueued({ messageIds: r.messageIds, itemIds: [] }, { file: items, fm, now: 9_000, receipts, only: new Set(r.cards) })).toEqual(["job"]);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["field job queued 9000", `set job partial 📨 answered ${hm(9_000)}; working --from ${ANSWER_FROM}`, ...(v.qGone ? ["q job -"] : [])]);
      expect(s.applied).toBe(9_000);
      // The worker re-blocks later on the same menu link: the old answer does not move it again.
      writeFileSync(join(receipts, "job.json"), JSON.stringify({ card: "job", result: "blocked", tsMs: 11_000 }));
      writeFileSync(items, JSON.stringify({ items: [{ id: "job", ...v.blocked, cts: 12_000 }] }));
      expect(repair().cards).toEqual([]);
    }
  });

  // The real tracker CLI on a temp items.json: the ⛔ Blocked-on-you row drops (needsYouGroup) and CAS holds.
  const realFm = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
  test.skipIf(!existsSync(realFm))("real fm: blocked card -> partial + queued, ⛔ row gone; a card that moved meanwhile is left alone", async () => {
    const dir = tmp();
    const prev = process.env.FM_ITEMS;
    try {
      const items = join(dir, "items.json");
      const blocked = { id: "blk", t: "blk", area: "Tools", s: "blocked", src: link(OTHER), n: "🧾 Receipt blocked (11-10 02:00): needs the owner's pick", cts: 1_000 };
      writeFileSync(items, JSON.stringify({ items: [blocked, { ...blocked, id: "moved", t: "moved" }] }));
      process.env.FM_ITEMS = items;
      expect(needsYouGroup(blocked)).toBe("blocked");
      // "moved": a job sets it done between the bot's read and its write (the wrapper does it before the CAS set).
      const fm = fakeFm(dir, `[ "$1" = set ] && [ "$2" = moved ] && ${realFm} set moved done "job finished" >/dev/null\nexec ${realFm} "$@"`);
      setCardSource(() => [set("blk", 5_000), set("moved", 5_000)]);
      const logs: string[] = [];
      const got = await markQueued({ messageIds: [MENU], itemIds: [] }, { file: items, fm, receipts: join(dir, "none"), answers: new Map([[MENU, "1 Go"]]), log: (s) => logs.push(s) });
      expect(got).toEqual(["blk"]);
      const after: FmItem[] = JSON.parse(readFileSync(items, "utf8")).items;
      const blk = after.find((c) => c.id === "blk")!;
      expect(blk).toMatchObject({ s: "partial", queuedFrom: "blocked", by: "owner:discord:answer" });
      expect(String(blk.n)).toMatch(/^📨 answered \d\d:\d\d: 1 Go$/);
      expect(needsYouGroup(blk)).toBeNull();
      const moved = after.find((c) => c.id === "moved")!;
      expect(moved.s).toBe("done");
      expect(moved.queued).toBeUndefined();
      expect(logs.join("\n")).toContain("card moved, not marked for moved");
    } finally {
      if (prev === undefined) delete process.env.FM_ITEMS;
      else process.env.FM_ITEMS = prev;
    }
  });

  test.skipIf(!existsSync(realFm))("real fm: the two calls of one button pick run one after the other; the card is written once", async () => {
    const dir = tmp();
    const prev = process.env.FM_ITEMS;
    try {
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [{ id: "blk", t: "blk", area: "Tools", s: "blocked", cts: 1_000 }] }));
      process.env.FM_ITEMS = items;
      const calls = join(dir, "calls");
      const fm = fakeFm(dir, `echo "$1" >> ${calls}\nexec ${realFm} "$@"`);
      const s: AnsweredSet = { setId: "s1", card: "blk", at: Date.now(), menuIds: [MENU] };
      setCardSource(() => [s]);
      setAppliedSink((id, at) => {
        if (id === s.setId) s.applied = at;
      });
      const o = { file: items, fm, receipts: join(dir, "none") };
      const [a, b] = await Promise.all([markQueued({ messageIds: [MENU], itemIds: [] }, o), markQueued({ messageIds: [MENU], itemIds: [] }, o)]);
      expect([...a, ...b]).toEqual(["blk"]);
      expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(["field", "set"]);
    } finally {
      if (prev === undefined) delete process.env.FM_ITEMS;
      else process.env.FM_ITEMS = prev;
    }
  });
});
