// Card reask-card-gate-cross-card (2026-12-27 16:02): the owner-gate menu of gr-lead-files-migration-0024 was dropped as
// "Already answered" with the approval of boat-antigravity-accounts-unknown-model. mc-autoclear posts these menus
// without a /post card, so the only card id is the leading "[card-id]" of the question.
import { describe, expect, test } from "bun:test";
import { AskStore, dropRepeatedQuestions, type AskQuestion } from "../../src/ask/ask.ts";
import { CARD_GATE_QUESTION } from "../../src/ask/card-gate.ts";
import { findAnswered, planReask, ReaskBreaker, REASK_WINDOW_MS } from "../../src/ask/reask.ts";

const CHIEF = "1450000000037748736";
const BOAT = "boat-antigravity-accounts-unknown-model";
const FILES = "gr-lead-files-migration-0024";
const NOTE = "Not fixed on the spot (owner-gate): needs a login that the Boat sandbox does not have";

function gateMenu(card: string, note = NOTE): AskQuestion {
  return {
    id: "d1",
    question: `[${card}] ${note} → ${CARD_GATE_QUESTION}`,
    options: [`Approve: go ahead (owner gate: security, credentials and access)`, "Keep it parked", "✏️ Other (type or dictate a reply)"],
    descriptions: ["Your approval goes to Chief; the card's job then does the step its note names.", "Nothing runs now; Chief leaves the card parked.", ""],
    multi: false,
    gate: "security",
  };
}

/** `q` posted in Chief and answered with its first option at t=2000. */
function answered(q: AskQuestion, card?: string) {
  const s = new AskStore();
  const set = s.create(CHIEF, [q], 1000);
  s.recordMessage(set.setId, 0, "1450000000041943040");
  if (card) s.setCard(set.setId, card);
  expect(s.answer(AskStore.customId(set.setId, 0), ["0"], 2000)).not.toBe("unknown");
  return s.answeredQuestions(REASK_WINDOW_MS, 3000);
}

/** Open menus posted one after the other, all by one job (card sweep-job) unless `cards` names them. */
function store(menus: AskQuestion[], cards: (string | undefined)[] = []): AskStore & { ids: string[] } {
  const s = new AskStore();
  const ids = menus.map((q, i) => {
    const set = s.create(CHIEF, [q], 1000 + i);
    s.recordMessage(set.setId, 0, `1450000000004194304${i}`);
    const card = i in cards ? cards[i] : "sweep-job";
    if (card) s.setCard(set.setId, card);
    return set.setId;
  });
  return Object.assign(s, { ids });
}

const matches = (q: AskQuestion & { card?: string }, earlier: ReturnType<typeof answered>, board?: string[]) =>
  findAnswered(q, earlier, 3000, "", board && new Set(board)) !== null;

describe("owner-gate menus and the no-reask filter", () => {
  test("the approval of one card is never carried to another card, with or without a readable board", () => {
    const earlier = answered(gateMenu(BOAT));
    expect(earlier[0]!.card).toBeUndefined();
    expect(matches(gateMenu(FILES), earlier)).toBe(false);
    expect(matches(gateMenu(FILES), earlier, [BOAT, FILES])).toBe(false);
    const plan = planReask([gateMenu(FILES)], earlier, CHIEF, new ReaskBreaker(), { now: 3000 });
    expect(plan.keep).toHaveLength(1);
    expect(plan.dropped).toHaveLength(0);
  });

  test("a /post card on one side is compared with the leading id of the other side", () => {
    expect(matches({ ...gateMenu(FILES), card: FILES }, answered(gateMenu(BOAT)))).toBe(false);
    expect(matches(gateMenu(FILES), answered(gateMenu(BOAT), BOAT))).toBe(false);
  });

  test("the same card and note is still a repeat", () => {
    expect(matches(gateMenu(FILES), answered(gateMenu(FILES)))).toBe(true);
    expect(matches({ ...gateMenu(FILES), card: FILES }, answered(gateMenu(FILES)))).toBe(true);
  });

  test("an approval covers only the note it was given for, also on the same card", () => {
    const next = gateMenu(FILES, "Not fixed on the spot (owner-gate): needs the old table deleted, which the Boat sandbox does not have");
    expect(matches(next, answered(gateMenu(FILES)))).toBe(false);
  });

  test("a gate menu never matches a menu without its card id", () => {
    const plain = { ...gateMenu(BOAT), question: gateMenu(BOAT).question.replace(/^\[[^\]]+\] /, "") };
    expect(matches(gateMenu(FILES), answered(plain))).toBe(false);
    expect(matches(plain, answered(gateMenu(FILES)))).toBe(false);
  });

  test("a note that differs only in a symbol is another decision in every filter", () => {
    const older = gateMenu(FILES, "delete the backups > 30 days old"), newer = gateMenu(FILES, "delete the backups < 30 days old");
    expect(matches(newer, answered(older))).toBe(false);
    const s = store([older, newer]);
    s.answer(AskStore.customId(s.ids[0]!, 0), ["0"], 2000);
    expect(s.answerRepeats(s.ids[0]!, 2100).closed).toHaveLength(0);
    expect(dropRepeatedQuestions([newer], [], s.answeredSets(), "sweep-job", CHIEF, 3000).keep).toHaveLength(1);
  });

  test("the exact-repeat filter: one job that posts the gate menus of two cards gets two answers", () => {
    const s = store([gateMenu(BOAT), gateMenu(FILES), gateMenu(BOAT)]);
    // Nothing answered yet: the second menu of the same card is a duplicate, the menu of the other card is not.
    expect(s.sweepRepeats(1900).duplicates.map((c) => c.setId)).toEqual([s.ids[2]!]);
    const t = store([gateMenu(BOAT), gateMenu(FILES), gateMenu(BOAT)]);
    t.answer(AskStore.customId(t.ids[0]!, 0), ["0"], 2000);
    // The tap closes the open copy of the same menu, not the menu of the other card.
    expect(t.answerRepeats(t.ids[0]!, 2100).closed.map((c) => c.setId)).toEqual([t.ids[2]!]);
    expect(t.sweepRepeats(3000).closed).toHaveLength(0);
    const done = t.answeredSets();
    expect(dropRepeatedQuestions([gateMenu(FILES)], [], done, "sweep-job", CHIEF, 3000).keep).toHaveLength(1);
    expect(dropRepeatedQuestions([gateMenu(BOAT)], [], done, "sweep-job", CHIEF, 3000).repeated).toHaveLength(1);
  });

  test("the identical menu from another job is a repeat in both filters", () => {
    const s = store([gateMenu(BOAT)]);
    s.answer(AskStore.customId(s.ids[0]!, 0), ["0"], 2000);
    expect(matches({ ...gateMenu(BOAT), card: "other-job" }, s.answeredQuestions(REASK_WINDOW_MS, 3000))).toBe(true);
    expect(dropRepeatedQuestions([gateMenu(BOAT)], [], s.answeredSets(), "other-job", CHIEF, 3000).repeated).toHaveLength(1);
  });
});

describe("owner-gate text without a card id", () => {
  const plain: AskQuestion = { ...gateMenu(BOAT), question: gateMenu(BOAT).question.replace(/^\[[^\]]+\] /, "") };

  test("the /post cards still keep two cards apart in every filter", () => {
    expect(matches({ ...plain, card: "card-b" }, answered(plain, "card-a"))).toBe(false);
    expect(matches({ ...plain, card: "card-a" }, answered(plain, "card-a"))).toBe(true);
    const s = store([plain, plain], ["card-a", "card-b"]);
    expect(s.sweepRepeats(1900).duplicates).toHaveLength(0);
    s.answer(AskStore.customId(s.ids[0]!, 0), ["0"], 2000);
    expect(s.answerRepeats(s.ids[0]!, 2100).closed).toHaveLength(0);
    expect(s.closeCopies(s.ids[0]!, 2100)).toHaveLength(0);
    expect(dropRepeatedQuestions([plain], [], s.answeredSets(), "card-b", CHIEF, 3000).keep).toHaveLength(1);
  });
});

describe("other questions with a leading card id", () => {
  const OPTIONS = ["Build it now", "Backlog it", "Drop the idea", "✏️ Other (type or dictate a reply)"];
  const ask = (lead: string): AskQuestion => ({ id: "d1", question: `${lead}Build the live view in the dashboard and the browser extension now?`, options: OPTIONS, multi: false });
  const board = ["feed-card", "claims-card"];

  test("two cards of the board are two decisions; the same card is a repeat", () => {
    expect(matches(ask("[claims-card] "), answered(ask("[feed-card] ")), board)).toBe(false);
    expect(matches(ask("[claims-card] "), answered(ask(""), "feed-card"), board)).toBe(false);
    expect(matches({ ...ask(""), card: "claims-card" }, answered(ask("[feed-card] ")), board)).toBe(false);
    expect(matches(ask("[feed-card] "), answered(ask("[feed-card] ")), board)).toBe(true);
    expect(matches({ ...ask(""), card: "feed-card" }, answered(ask("[feed-card] ")), board)).toBe(true);
  });

  test("two leading ids that differ are two decisions when the board cannot be read", () => {
    expect(matches(ask("[claims-card] "), answered(ask("[feed-card] ")), [])).toBe(false);
    expect(matches(ask("[feed-card] "), answered(ask("[feed-card] ")), [])).toBe(true);
  });

  test("one job that asks about two other cards asks two decisions", () => {
    expect(matches({ ...ask("[claims-card] "), card: "job-card" }, answered(ask("[feed-card] "), "job-card"), board)).toBe(false);
  });

  test("an open menu with the same plain text keeps its own answer on another card", () => {
    const plain = (): AskQuestion => ({ id: "q1", question: "Should I merge it now?", options: ["Merge", "Wait"], multi: false });
    const s = store([plain(), plain(), plain(), plain()], ["card-a", "card-b", "card-a", undefined]);
    s.answer(AskStore.customId(s.ids[0]!, 0), ["0"], 2000);
    expect(s.answerRepeats(s.ids[0]!, 2100).closed.map((c) => c.setId)).toEqual([s.ids[2]!, s.ids[3]!]);
    // The sweep and a new menu of card-b do not get it either.
    const v = store([plain(), plain()], ["card-a", "card-b"]);
    v.answer(AskStore.customId(v.ids[0]!, 0), ["0"], 2000);
    expect(v.answerRepeats(v.ids[0]!, 2100).closed).toHaveLength(0);
    expect(v.sweepRepeats(3000).closed).toHaveLength(0);
    const keeps = (card: string) => dropRepeatedQuestions([plain()], [], v.answeredSets(), card, CHIEF, 3000).keep.length === 1;
    expect(keeps("card-b")).toBe(true);
    expect(keeps("card-a")).toBe(false);
    // Without an answer the duplicate sweep closes only the copy of the same card.
    const t = store([plain(), plain(), plain()], ["card-a", "card-b", "card-a"]);
    const swept = t.sweepRepeats(3000);
    expect(swept.duplicates.map((c) => c.setId)).toEqual([t.ids[2]!]);
    expect(swept.closed).toHaveLength(0);
  });

  test("a reply or voice answer closes the copies of its own card only", () => {
    const plain = (): AskQuestion => ({ id: "q1", question: "Should I merge it now?", options: ["Merge", "Wait"], multi: false });
    const s = store([plain(), plain(), plain(), plain()], ["card-a", "card-b", "card-a", undefined]);
    s.answer(AskStore.customId(s.ids[0]!, 0), ["0"], 2000);
    expect(s.closeCopies(s.ids[0]!, 2100).map((c) => c.setId)).toEqual([s.ids[2]!, s.ids[3]!]);
    // The identical owner-gate menu of two jobs is one decision.
    const g = store([gateMenu(BOAT), gateMenu(BOAT)], ["job-a", "job-b"]);
    g.answer(AskStore.customId(g.ids[0]!, 0), ["0"], 2000);
    expect(g.closeCopies(g.ids[0]!, 2100).map((c) => c.setId)).toEqual([g.ids[1]!]);
  });

  test("a leading tag that is no card, or no id on one side, keeps the old matching", () => {
    expect(matches(ask("[re-ask] "), answered(ask("[feed-card] ")), board)).toBe(true);
    expect(matches(ask("[re-ask] "), answered(ask(""), "feed-card"), board)).toBe(true);
    expect(matches(ask(""), answered(ask("[feed-card] ")), board)).toBe(true);
    expect(matches({ ...ask("[claims-card] "), card: "feed-card" }, answered(ask(""), "feed-card"), board)).toBe(true);
  });
});
