/** Card owner-answer-condition-dropped: a typed or spoken answer that names an option keeps the owner's other words, from asks.json to the card note. */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answersText, AskStore } from "../../src/ask/ask.ts";
import { pickedUpdate } from "../../src/ask/askrows.ts";
import { isOpenAnswer } from "../../src/ask/reask.ts";
import { answeredMenuIds } from "../../src/board/needsyou.ts";
import { answeredNote } from "../../src/board/queued.ts";

const T = 1_800_000_000_000;
let file = "";
let store: AskStore;
let qid = "";
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "answer-words-"));
  file = join(dir, "asks.json");
  store = new AskStore(dir);
  const set = store.create("chan", [{ id: "q1", question: "Start it?", options: ["Approve: go ahead", "Keep it parked"], multi: false }], T);
  store.recordMessage(set.setId, 0, "100");
  qid = AskStore.customId(set.setId, 0);
});
const saved = () => JSON.parse(readFileSync(file, "utf8")).closed[0];

describe("the owner's words beside an option", () => {
  test("stay behind the label, and the answer is no button pick", () => {
    const r = store.answer(qid, ["0"], T + 1, undefined, " the first, but not today ");
    expect(saved().answers).toEqual({ q1: ["Approve: go ahead", "Other: the first, but not today"] });
    expect(saved().answerVia).toBe("other"); // readers of approvals take only "pick"
    if (typeof r !== "object") throw new Error("not complete");
    expect(answersText(r)).toContain("Approve: go ahead, Other: the first, but not today");
    expect(answeredNote(T, answeredMenuIds(file).get("100")!)).toMatch(/: Approve: go ahead, Other: the first, but not today$/);
  });
  test("beside a deferral leave the question open", () => {
    expect(isOpenAnswer(["⏳ Not now", "Other: the second one, I am in a meeting"])).toBe(true);
    expect(isOpenAnswer(["Approve", "Other: ask me again tomorrow"])).toBe(false);
  });
  test("a plain pick is stored as before", () => {
    store.answer(qid, ["0"], T + 1, undefined, "");
    expect([saved().answers, saved().answerVia]).toEqual([{ q1: ["Approve: go ahead"] }, "pick"]);
  });
  test("a typed Other text beside a pick of a single-pick menu is still refused", () => {
    expect(store.answer(qid, ["0"], T + 1, "text")).toBe("unknown");
  });
});

test("a long answer moves below the menu whole, and the menu says so", () => {
  const upd = pickedUpdate("❓ Q", `✅ **1** · 🎙️ answered by voice: *${"and check it ".repeat(200)}but not now*`);
  expect(upd.content).toBe("❓ Q\n\n✅ ✏️ Answered below");
  expect(upd.extras!.join("")).toContain("but not now");
});
