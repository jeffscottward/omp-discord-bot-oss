import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, dropRepeatedQuestions } from "../../src/ask/ask.ts";
import type { AskQuestion, AskSet, ClosedSet } from "../../src/ask/ask.ts";
import { closeMoves, findMoves, menuUrl, movedLine, ONE_MENU_WINDOW_MS, questionSimilarity, stillMovable } from "../../src/ask/onemenu.ts";

// Card ux-one-menu-per-card: real pairs from asks.json (UX audit 11-12).
const INCOME = "Income sleeve is built, NOT armed. Only put credit spreads have a size (max loss about 1.7% NLV per trade, 5% NLV in total). Arm it?";
const STACK = "1450000000234881024"; // trading stack thread
const JOB = "1450000000603979776"; // the card's job channel
// The AskStore block below mixes fixture timestamps with default Date.now() arguments (openSets, answeredSets,
// prune). A hard-coded 2026-11-10 fixture went stale after the 7-day ASK_TTL_MS: prune() expired the set on every
// default-now read. Keep the fixture anchored to the real clock so the test stays deterministic at any date.
const now = Date.now();

const q = (question: string, id = "q1"): AskQuestion => ({ id, question, options: ["Arm", "Wait", "✏️ Other"], multi: false });
const open = (o: Partial<AskSet> & { questions: AskQuestion[] }): AskSet => ({ setId: "s1", channelId: STACK, answers: {}, createdAt: now - 60_000, messageIds: { "0": "m1" }, card: "income-sleeve-build", ...o });
const closed = (o: Partial<ClosedSet> & { questions: AskQuestion[] }): ClosedSet => ({ setId: "c1", channelId: STACK, createdAt: now - 60_000, closedAt: now - 1_000, reason: "closed", messageIds: { "0": "m1" }, card: "income-sleeve-build", ...o });

describe("questionSimilarity", () => {
  test("same text ignoring case and punctuation is 1", () => {
    expect(questionSimilarity("Arm it?", "arm  IT")).toBe(1);
  });
  test("reworded copies of one question pass the 0.7 bar; other questions do not", () => {
    expect(questionSimilarity("Which intraday data should the backtest use?", "Which data should Vertex use for intraday backtests?")).toBeGreaterThanOrEqual(0.7);
    expect(questionSimilarity("Enforce the breadth gate in the LEAPS engine?", "Which sleeve work should be built next?")).toBeLessThan(0.7);
  });
});

const REWORDED = "Income sleeve is built, NOT armed yet. Only put credit spreads have a size (max loss about 1.7% NLV per trade, 5% NLV in total). Arm it?";
const card = "income-sleeve-build";

describe("exact repeat in another channel (acceptance: not posted, the open menu is linked)", () => {
  test("the same card's open menu in the stack thread: the job channel post links it", () => {
    const r = dropRepeatedQuestions([q(INCOME, "income-arm")], [open({ questions: [q(INCOME, "income-arm")] })], [], card);
    expect(r.keep).toEqual([]);
    expect(r.repeated).toEqual([{ question: INCOME, messageId: "m1", channelId: STACK }]);
  });
  test("a reworded question is not linked to an open menu (text similarity links other decisions)", () => {
    const r = dropRepeatedQuestions([q("Disable the breadth gate in the LEAPS engine?")], [open({ questions: [q("Enable the breadth gate in the LEAPS engine?")] })], [], card);
    expect(r.keep).toHaveLength(1);
  });
  test("exact repeats link the matched question's own menu (messageIds are keyed by question index)", () => {
    const set = open({ questions: [q("Pick A?", "a"), q("Pick B?", "b")], messageIds: { "0": "m-a", "1": "m-b" } });
    expect(dropRepeatedQuestions([q("pick b", "x")], [set]).repeated).toEqual([{ question: "pick b", messageId: "m-b", channelId: STACK }]);
  });
});

describe("findMoves (job closed its menu and asks again in another channel)", () => {
  test("the closed copy moves, reworded or with new facts", () => {
    const r = findMoves({ questions: [q(REWORDED)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)] })], now });
    expect(r).toEqual([expect.objectContaining({ setId: "c1", channelId: STACK, messageId: "m1" })]);
    expect(r[0]!.question.question).toBe(REWORDED);
    const update = q("Today is 75.3% up volume (WSJ), not the 90% thrust. What do you want to do?");
    const before = closed({ questions: [q("Today is ~80% up volume, not the 90% thrust. What do you want to do?")] });
    expect(findMoves({ questions: [update], card, channelId: JOB, closed: [before], now })).toHaveLength(1);
  });

  test("two new questions matching two menus of one closed set move both menus", () => {
    const c = closed({ questions: [q("Capital split for the strategy sleeves?", "split"), q(INCOME, "arm")], messageIds: { "0": "m-split", "1": "m-arm" } });
    const r = findMoves({ questions: [q("Capital split for the strategy sleeves now?", "a"), q(INCOME, "b")], card, channelId: JOB, closed: [c], now });
    expect(r.map((m) => m.messageId).sort()).toEqual(["m-arm", "m-split"]);
  });

  test("moved at exactly 24 h, not after", () => {
    const at = (createdAt: number) => findMoves({ questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], createdAt })], now }).length;
    expect([at(now - ONE_MENU_WINDOW_MS), at(now - ONE_MENU_WINDOW_MS - 1)]).toEqual([1, 0]);
  });

  test.each([
    ["other card", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], card: "other-card" })], now }],
    ["no card on the post", { questions: [q(INCOME)], channelId: JOB, closed: [closed({ questions: [q(INCOME)] })], now }],
    ["same channel", { questions: [q(INCOME)], card, channelId: STACK, closed: [closed({ questions: [q(INCOME)] })], now }],
    ["answered set", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], answered: true })], now }],
    ["answered question", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], answers: { q1: ["Arm"] } })], now }],
    ["cancelled", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], cancelled: true })], now }],
    ["deleted", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], deletedAt: now - 5 })], now }],
    ["already moved", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], moved: { m1: "https://discord.com/channels/1/2/3" } })], now }],
    ["menu never sent", { questions: [q(INCOME)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)], messageIds: {} })], now }],
    ["question marked new", { questions: [q(`New question (not the earlier menu): ${INCOME}`)], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)] })], now }],
    ["other question", { questions: [q("Which sleeve work should be built next?")], card, channelId: JOB, closed: [closed({ questions: [q(INCOME)] })], now }],
  ] as [string, Parameters<typeof findMoves>[0]][])("no move: %s", (_name, o) => {
    expect(findMoves(o)).toEqual([]);
  });
});

describe("closeMoves (job posted first in another channel, closes the old menu after)", () => {
  test("the old menu moves to the newer open menu of the same card", () => {
    const newer = open({ setId: "s2", channelId: JOB, createdAt: now, questions: [q(REWORDED)], messageIds: { "0": "m-new" } });
    const r = closeMoves(closed({ questions: [q(INCOME)] }), [newer]);
    expect(r).toEqual([expect.objectContaining({ setId: "c1", messageId: "m1", to: { channelId: JOB, messageId: "m-new" } })]);
  });
  test("no move: older open menu, same channel, other card, answered old menu, other question", () => {
    const mk = (o: Partial<AskSet>) => open({ setId: "s2", channelId: JOB, createdAt: now, questions: [q(REWORDED)], messageIds: { "0": "m-new" }, ...o });
    const c = closed({ questions: [q(INCOME)] });
    expect(closeMoves(c, [mk({ createdAt: c.createdAt - 1 })])).toEqual([]);
    expect(closeMoves(c, [mk({ channelId: STACK })])).toEqual([]);
    expect(closeMoves(c, [mk({ card: "other-card" })])).toEqual([]);
    expect(closeMoves({ ...c, answered: true }, [mk({})])).toEqual([]);
    expect(closeMoves(c, [mk({ questions: [q("Which sleeve work should be built next?")] })])).toEqual([]);
  });
});

test("stillMovable: checked again right before a move", () => {
  const c = closed({ questions: [q("Capital split?", "split"), q(INCOME, "arm")], messageIds: { "0": "m-split", "1": "m-arm" } });
  expect([stillMovable(c, "m-arm"), stillMovable(c, "m-split")]).toEqual([true, true]);
  expect(stillMovable({ ...c, answers: { arm: ["Arm"] } }, "m-arm")).toBe(false); // answered meanwhile (late tap, voice)
  expect(stillMovable({ ...c, answers: { arm: ["Arm"] } }, "m-split")).toBe(true);
  expect(stillMovable({ ...c, answered: true }, "m-split")).toBe(false);
  expect(stillMovable({ ...c, moved: { "m-arm": "u" } }, "m-arm")).toBe(false);
  expect([stillMovable(null, "m-arm"), stillMovable(c, "m-other")]).toEqual([false, false]);
});

test("menuUrl and the moved line", () => {
  const url = menuUrl("1450000000012582912", JOB, "m-new");
  expect(url).toBe(`https://discord.com/channels/1450000000012582912/${JOB}/m-new`);
  expect(movedLine(url)).toBe(`-# ↪️ Moved: ${url}`);
});

describe("AskStore: link, close, ask again (the uvol-dvol-gate sequence of 11-11)", () => {
  test("exact repeat linked while open; after POST /asks/close the repost moves the old menu; kept across a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "onemenu-"));
    try {
      const s = new AskStore(dir, now - 60_000);
      const set = s.create(STACK, [q(INCOME)], now - 60_000);
      s.setCard(set.setId, card);
      s.recordMessage(set.setId, 0, "m-old");
      // 1. The job posts the same question in its own channel: linked, not posted.
      const first = dropRepeatedQuestions([q(INCOME)], s.openSets(), s.answeredSets(), card);
      expect([first.keep.length, first.repeated[0]?.messageId]).toEqual([0, "m-old"]);
      // 2. It closes the old menu ("moved to job channel") and posts again: the new menu posts, the old one moves.
      s.close([set.setId], "closed", now - 1_000);
      const second = dropRepeatedQuestions([q(INCOME)], s.openSets(), s.answeredSets(), card);
      expect(second.keep).toHaveLength(1);
      const moves = findMoves({ questions: second.keep, card, channelId: JOB, closed: s.closedForCard(card, now - ONE_MENU_WINDOW_MS), now });
      expect(moves.map((m) => [m.setId, m.messageId])).toEqual([[set.setId, "m-old"]]);
      s.markMoved(set.setId, "m-old", "https://discord.com/channels/1/2/m-new");
      // 3. Kept across a restart; never moved again.
      const again = new AskStore(dir, now);
      expect(again.closedSet(set.setId)?.moved).toEqual({ "m-old": "https://discord.com/channels/1/2/m-new" });
      expect(findMoves({ questions: [q(INCOME)], card, channelId: JOB, closed: again.closedForCard(card, now - ONE_MENU_WINDOW_MS), now })).toEqual([]);
      expect(again.closedForCard("other-card", 0)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
