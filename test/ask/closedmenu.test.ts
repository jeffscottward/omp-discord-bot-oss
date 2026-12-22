// Card discord-closed-menu-reply (owner 2026-11-19, msg 1450000000931135488): replay of the 11-19 vertex thread case.
import { describe, expect, test } from "bun:test";
import type { ClosedSet } from "../../src/ask/ask.ts";
import { TEST_CLOSE_REASON } from "../../src/ask/buttonjanitor.ts";
import { CLOSED_MENU_WINDOW_MS, closedMenuContext, matchMenuAnswer, plainPick } from "../../src/ask/textanswer.ts";

const OPTS = ["🔧 Retry the unit once", "⏸️ Park the card", "🗑️ Drop the unit", "✏️ Other (type or dictate a reply)"];
const NOW = 1_795_134_350_000;
const closed = (over: Partial<ClosedSet> = {}): ClosedSet => ({
  setId: "mwo8mctq0",
  channelId: "1450000000239075328",
  questions: [{ id: "unit-vertex-openbb", question: "unit vertex-openbb is down: what now?", options: OPTS, multi: false }],
  messageIds: { "0": "1450000000926941184" },
  createdAt: NOW - 37_000,
  closedAt: NOW - 26_000,
  reason: "closed",
  card: "unitheal-menu-evidence",
  ...over,
});

describe("typed pick under a menu without buttons", () => {
  test("bare number and exact label map; Other, out of range and free text do not", () => {
    expect(plainPick("1", OPTS)).toBe(0);
    expect(plainPick(" 2. ", OPTS)).toBe(1);
    expect(plainPick("#3", OPTS)).toBe(2);
    expect(plainPick("4", OPTS)).toBe(-1);
    expect(plainPick("9", OPTS)).toBe(-1);
    expect(plainPick("park the card", OPTS)).toBe(1);
    expect(plainPick("1 but later", OPTS)).toBe(-1);
  });

  test("11-19 replay: '1' in the thread goes to the run with the closed menu's question and option", () => {
    const ctx = closedMenuContext("1", [closed()], ["1450000000239075328", null], "g", NOW);
    expect(ctx).toContain("[Answers to your questions]");
    expect(ctx).toContain("unit vertex-openbb is down: what now?");
    expect(ctx).toContain("-> 🔧 Retry the unit once");
    expect(ctx).toContain("https://discord.com/channels/g/1450000000239075328/1450000000926941184");
  });

  test("no context: other channel, answered, cancelled, deleted, or too old", () => {
    expect(closedMenuContext("1", [closed()], ["other"], "g", NOW)).toBeNull();
    expect(closedMenuContext("1", [closed({ answered: true })], ["1450000000239075328"], "g", NOW)).toBeNull();
    expect(closedMenuContext("1", [closed({ cancelled: true })], ["1450000000239075328"], "g", NOW)).toBeNull();
    expect(closedMenuContext("1", [closed({ deletedAt: NOW })], ["1450000000239075328"], "g", NOW)).toBeNull();
    expect(closedMenuContext("1", [closed({ closedAt: NOW - CLOSED_MENU_WINDOW_MS - 1 })], ["1450000000239075328"], "g", NOW)).toBeNull();
    expect(closedMenuContext("1", [closed({ reason: "asked-again" })], ["1450000000239075328"], "g", NOW)).toBeNull();
    expect(closedMenuContext("thanks", [closed()], ["1450000000239075328"], "g", NOW)).toBeNull();
  });

  test("ambiguous: two recent menus fit, the run gets both as candidates", () => {
    const ctx = closedMenuContext("1", [closed(), closed({ setId: "older", createdAt: NOW - 90_000, questions: [{ id: "q", question: "Other question?", options: ["A", "B"], multi: false }] })], ["1450000000239075328"], "g", NOW)!;
    expect(ctx).toStartWith("[Possible answers to your questions]");
    expect(ctx.indexOf("vertex-openbb")).toBeLessThan(ctx.indexOf("Other question?"));
  });

  test("11-19 pair: two closed copies of the same question give one answer (the newest copy)", () => {
    const ctx = closedMenuContext("1", [closed({ setId: "mwo8fb2y3", createdAt: NOW - 366_000, messageIds: { "0": "1450000000922746880" } }), closed()], ["1450000000239075328"], "g", NOW)!;
    expect(ctx).toStartWith("[Answers to your questions]");
    expect(ctx).toContain("1450000000926941184");
    expect(ctx).not.toContain("1450000000922746880");
  });

  test("open menu: a bare number answers the one open question without the judge", async () => {
    const cand = { setId: "s", qi: 0, question: "q", options: OPTS };
    const m = await matchMenuAnswer("2", [cand], undefined);
    expect(m).toMatchObject({ kind: "answer", option: 1, confidence: 1 });
    // Two open questions: still the judge's call (none here, so unsure).
    expect((await matchMenuAnswer("2", [cand, { ...cand, setId: "t" }], undefined)).kind).toBe("unsure");
  });

  test("close-by-request reasons that name a test delete the menu; real reasons strip it", () => {
    expect(TEST_CLOSE_REASON.test("e2e test menu (card unitheal-menu-evidence)")).toBe(true);
    expect(TEST_CLOSE_REASON.test("drill")).toBe(true);
    expect(TEST_CLOSE_REASON.test("owner will test locally")).toBe(false);
    expect(TEST_CLOSE_REASON.test("superseded: test-results show the fix works")).toBe(false);
    expect(TEST_CLOSE_REASON.test("job done")).toBe(false);
    expect(TEST_CLOSE_REASON.test("asked-again")).toBe(false);
    expect(TEST_CLOSE_REASON.test("latest")).toBe(false);
  });
});

