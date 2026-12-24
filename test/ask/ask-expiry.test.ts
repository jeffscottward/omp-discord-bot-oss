// Owner 2026-10-23 (Discord UX item 3): expired menus get a correct label, taps on one set form one turn,
// sets stay open 7 days, expired sets wait for the "⌛ Expired · 🔁 Ask again" edit.
import { describe, expect, jest, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_TTL_MS, AskStore, CLOSED_KEEP_MS, CLOSED_MAX_SETS, lateHeader, menuTotal, recoverAnswer, setIdTime, TapBatcher, type AskQuestion } from "../../src/ask/ask.ts";
import { askedAgainOpen } from "../../src/board/cardsweep.ts";

const Q: AskQuestion[] = [
  { id: "a", question: "First?", options: ["Yes", "No"], multi: false },
  { id: "b", question: "Second?", options: ["Yes", "No"], multi: false },
];
const H = 3_600_000;

describe("late-tap labels", () => {
  test("a set id carries its creation time", () => {
    const now = Date.UTC(2026, 9, 23);
    expect(setIdTime(`${(now - 5 * H).toString(36)}0`, now)).toBe(now - 5 * H);
    expect(setIdTime("zz", now)).toBeNull();
  });
  test("expired, closed and lost read differently", () => {
    expect(lateHeader("expired", 45 * H)).toContain("expired menu (asked 1d)");
    expect(lateHeader("closed")).toContain("already closed");
    expect(lateHeader("lost")).toContain("lost in a bot restart");
    expect(recoverAnswer("❓ Keep?\n\n1️⃣ Yes\n2️⃣ No", 0, undefined, "expired", 72 * H)).toContain("asked 3d)");
  });
  test("store: unknown old id = expired, unknown recent id = lost, open = null", () => {
    const now = Date.now();
    const s = new AskStore(undefined, now);
    const open = s.create("c", Q, now);
    expect(s.lateKind(open.setId, now)).toBeNull();
    expect(s.lateKind(`${(now - 45 * H).toString(36)}0`, now)!.kind).toBe("expired");
    expect(s.lateKind(`${(now - 2 * H).toString(36)}0`, now)!.kind).toBe("lost");
  });
  test("menuTotal reads 'Question x of N'", () => {
    expect(menuTotal("❓ **Question 2 of 3**\nX?")).toBe(3);
    expect(menuTotal("❓ X?")).toBe(1);
  });
});

describe("store expiry", () => {
  test("an unanswered set never expires; an old expired set waits for the Ask again edit", () => {
    const t0 = Date.now();
    const s = new AskStore(undefined, t0);
    const set = s.create("c", Q, t0);
    s.recordMessage(set.setId, 0, "m0");
    expect(s.question(AskStore.customId(set.setId, 0), t0 + 3 * 24 * H)).not.toBeNull();
    const later = t0 + 30 * 24 * H;
    expect(s.question(AskStore.customId(set.setId, 0), later)).not.toBeNull(); // card needsyou-catch-all-questions
    s.close([set.setId], "expired", later);
    s.closedSet(set.setId)!.edited = false;
    expect(s.unedited(later).map((c) => c.setId)).toEqual([set.setId]);
    expect(s.lateKind(set.setId, later)!.kind).toBe("expired");
    s.markEdited(set.setId);
    expect(s.unedited(later)).toEqual([]);
    expect(s.closedSet(set.setId)!.messageIds).toEqual({ "0": "m0" });
    s.forgetClosed(set.setId);
    expect(s.closedSet(set.setId)).toBeNull();
  });
  test("closed sets persist (0600) and are dropped after 30 days", () => {
    const dir = mkdtempSync(join(tmpdir(), "askexp-"));
    const t0 = Date.now();
    const s = new AskStore(dir, t0);
    const set = s.create("c", Q, t0);
    expect(s.close([set.setId, "nope"], "asked-again", t0)).toEqual([set.setId]);
    expect(statSync(`${dir}/asks.json`).mode & 0o777).toBe(0o600);
    const s2 = new AskStore(dir, t0 + 1000);
    expect(s2.openSets()).toEqual([]);
    expect(s2.lateKind(set.setId, t0 + 1000)!.kind).toBe("closed");
    const s3 = new AskStore(dir, t0 + CLOSED_KEEP_MS + 2000);
    expect(s3.closedSet(set.setId)).toBeNull();
  });

  test("closed-set count cap evicts auto/cancelled before owner-answered and protects recent/pending/unedited/pointers", () => {
    expect(CLOSED_MAX_SETS).toBe(400);
    const dir = mkdtempSync(join(tmpdir(), "askcap-"));
    const DAY = 24 * 60 * 60_000;
    const t0 = 1_700_000_000_000;
    const store = new AskStore(dir, t0, undefined, { maxClosedSets: 3 });

    const answerAll = (setId: string, at: number) => {
      expect(store.answer(AskStore.customId(setId, 0), ["0"], at)).toBe("partial");
      const done = store.answer(AskStore.customId(setId, 1), ["1"], at + 1);
      expect(typeof done).toBe("object");
    };

    // 1. Old owner-answered set (10 days old: evictable Tier 1)
    const oldOwner = store.create("c1", Q, t0);
    answerAll(oldOwner.setId, t0 + 1000);

    // 2. Old auto-answered set whose autoTurn was already sent (10 days old: evictable Tier 0)
    const oldAuto = store.create("c2", Q, t0 + 2000);
    expect(store.answerAuto(oldAuto.setId, { a: ["Yes"], b: ["No"] }, t0 + 3000)).not.toBeNull();
    store.markAutoTurnSent(oldAuto.setId, true);

    // 3. Old auto-answered set with pending autoTurn (protected!)
    const pendingAuto = store.create("c3", Q, t0 + 4000);
    expect(store.answerAuto(pendingAuto.setId, { a: ["Yes"], b: ["No"] }, t0 + 5000)).not.toBeNull();

    // 4. Old cancelled set with active pointer (protected!)
    const withPointer = store.create("c4", Q, t0 + 6000);
    store.recordPointer(withPointer.setId, "ch-ptr", "msg-ptr");
    store.close([withPointer.setId], "cancelled", t0 + 7000);

    // 5. Recent owner-answered set (3 days ago: protected within 7d REASK_WINDOW_MS)
    const recentOwner = store.create("c5", Q, t0 + 7 * DAY);
    answerAll(recentOwner.setId, t0 + 7 * DAY + 1000);

    // 6. Very recent cancelled set (<24h ago: protected by OLD_ASK_TTL_MS for buttonjanitor/lateKind)
    const recentCancel = store.create("c6", Q, t0 + 10 * DAY - 10_000);
    store.close([recentCancel.setId], "cancelled", t0 + 10 * DAY - 5_000);

    // Reload at t0 + 10 days -> prune runs against maxClosedSets=3
    const reloaded = new AskStore(dir, t0 + 10 * DAY, undefined, { maxClosedSets: 3 });
    // Evictable sets (oldAuto Tier 0, oldOwner Tier 1) must be evicted because 4 protected sets already exceed cap=3
    expect(reloaded.closedSet(oldAuto.setId)).toBeNull();
    expect(reloaded.closedSet(oldOwner.setId)).toBeNull();
    // All 4 protected sets must remain intact
    expect(reloaded.closedSet(pendingAuto.setId)).not.toBeNull();
    expect(reloaded.closedSet(withPointer.setId)).not.toBeNull();
    expect(reloaded.closedSet(recentOwner.setId)).not.toBeNull();
    expect(reloaded.closedSet(recentCancel.setId)).not.toBeNull();
  });

  test("tier priority: auto-answered evicted before older owner-answered when only 1 eviction needed", () => {
    const dir = mkdtempSync(join(tmpdir(), "asktier-"));
    const DAY = 24 * 60 * 60_000;
    const t0 = 1_700_000_000_000;
    const store = new AskStore(dir, t0, undefined, { maxClosedSets: 2 });

    // Owner-answered is OLDER than auto-answered, yet Tier 0 (auto) must still be evicted first
    const olderOwner = store.create("c1", Q, t0);
    expect(store.answer(AskStore.customId(olderOwner.setId, 0), ["0"], t0 + 1000)).toBe("partial");
    expect(typeof store.answer(AskStore.customId(olderOwner.setId, 1), ["1"], t0 + 1001)).toBe("object");

    const newerAuto = store.create("c2", Q, t0 + DAY);
    expect(store.answerAuto(newerAuto.setId, { a: ["Yes"], b: ["No"] }, t0 + DAY + 1000)).not.toBeNull();
    store.markAutoTurnSent(newerAuto.setId, true);

    // Third set at t0 + 10 days pushes count to 3 > cap=2
    const recent = store.create("c3", Q, t0 + 10 * DAY);
    store.close([recent.setId], "closed", t0 + 10 * DAY + 1000);

    expect(store.closedSet(newerAuto.setId)).toBeNull();
    expect(store.closedSet(olderOwner.setId)).not.toBeNull();
    expect(store.closedSet(recent.setId)).not.toBeNull();
  });

  test("tier priority: a menu the owner cancelled is his no and stays longer than an auto answer", () => {
    const DAY = 24 * 60 * 60_000;
    const t0 = 1_700_000_000_000;
    const store = new AskStore(mkdtempSync(join(tmpdir(), "asktier-")), t0, undefined, { maxClosedSets: 2 });
    const no = store.create("c1", Q, t0);
    store.cancel(no.setId, t0 + 1000);
    const auto = store.create("c2", Q, t0 + DAY);
    store.answerAuto(auto.setId, { a: ["Yes"], b: ["No"] }, t0 + DAY + 1000);
    store.markAutoTurnSent(auto.setId, true);
    const recent = store.create("c3", Q, t0 + 10 * DAY);
    store.close([recent.setId], "closed", t0 + 10 * DAY + 1000);
    expect(store.closedSet(auto.setId)).toBeNull();
    expect(store.closedSet(no.setId)).not.toBeNull();
    // Within 7 days it is never dropped, also when the cap is full.
    const late = store.create("c4", Q, t0 + 10 * DAY);
    store.cancel(late.setId, t0 + 10 * DAY + 2000);
    for (let i = 0; i < 4; i++) store.close([store.create("c5", Q, t0 + 13 * DAY).setId], "closed", t0 + 13 * DAY + i);
    expect(store.closedSet(late.setId)).not.toBeNull();
  });
});

describe("TapBatcher", () => {
  test("collects taps of one set and flushes once all questions are tapped", () => {
    const out: string[][] = [];
    const b = new TapBatcher<number>((_k, lines) => out.push(lines), 60_000);
    b.add("s", 3, "0", "- A → 1", 1);
    b.add("s", 3, "0", "- A → 2", 2); // same question again: replaces
    b.add("s", 3, "1", "- B → 1", 3);
    expect(out).toEqual([]);
    b.add("s", 3, "2", "- C → 1", 4);
    expect(out).toEqual([["- A → 2", "- B → 1", "- C → 1"]]);
  });
  test("flushes after the window", () => {
    jest.useFakeTimers();
    try {
      const out: number[][] = [];
      const b = new TapBatcher<number>((_k, _l, items) => out.push(items), 60_000);
      b.add("s", 3, "0", "x", 1);
      b.add("t", 1, "0", "y", 2);
      expect(out).toEqual([[2]]);
      jest.advanceTimersByTime(60_001);
      expect(out).toEqual([[2], [1]]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("card sweep: open menus asked again", () => {
  test("only open sets with a newer menu for the same question", () => {
    const msgs = [
      { id: "1", ts: 1, setId: "a", question: "q" },
      { id: "2", ts: 2, setId: "b", question: "q" },
      { id: "3", ts: 3, setId: "c", question: "other" },
    ];
    expect(askedAgainOpen(msgs, new Set(["a", "b", "c"])).map((m) => m.id)).toEqual(["1"]);
    expect(askedAgainOpen(msgs, new Set(["b"]))).toEqual([]);
  });
});
