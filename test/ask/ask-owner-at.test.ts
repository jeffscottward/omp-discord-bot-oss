/** Card autogrind-release-link-cleared: AskSet.ownerAt is the time of the owner's last action on a menu, of any kind. */
import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_ECHO_MS } from "../../src/ask/ask-parse.ts";
import { AskStore } from "../../src/ask/ask.ts";

const T = 1_800_000_000_000;
const Q = (id: string, question: string) => ({ id, question, options: ["Release: start it", "Keep it parked"], multi: false });
let file = "";
let store: AskStore;
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "owner-at-"));
  file = join(dir, "asks.json");
  store = new AskStore(dir);
});

const menu = (id: string, mid: string, n = 1) => {
  const set = store.create("chan", Array.from({ length: n }, (_x, i) => Q(`${id}${i}`, `${id} ${i}?`)), T);
  store.setCard(set.setId, "card-a");
  for (let i = 0; i < n; i++) store.recordMessage(set.setId, i, `${mid}${i}`);
  return set.setId;
};
/** ownerAt of a set as another process reads it from asks.json. */
const saved = (setId: string): number | undefined => {
  const d = JSON.parse(readFileSync(file, "utf8"));
  return [...d.sets, ...d.closed].find((s: { setId: string }) => s.setId === setId)?.ownerAt;
};

test("a posted menu has no owner time; a pick sets it, and the pick's own turn does not move it", () => {
  const id = menu("a", "10");
  expect(saved(id)).toBeUndefined();
  store.answer(AskStore.customId(id, 0), ["0"], T + 1000);
  expect(saved(id)).toBe(T + 1000);
  store.markAnswered(["100"], "late", T + 60_000);
  store.markAnswered(["100"], "voice", T + 60_000, "release it"); // Discord calls can take longer than the echo window
  store.markAnswered(["100"], "reply", T + 1000 + ANSWER_ECHO_MS);
  expect(saved(id)).toBe(T + 1000);
});

test("a later reply to an answered, a cancelled or a ✅ menu moves it", () => {
  const picked = menu("a", "10");
  store.answer(AskStore.customId(picked, 0), ["0"], T + 1000);
  store.markAnswered(["100"], "reply", T + 60_000, "stop");
  expect(saved(picked)).toBe(T + 60_000);

  const cancelled = menu("b", "20");
  store.cancel(cancelled, T + 2000);
  expect(saved(cancelled)).toBe(T + 2000);
  store.markAnswered(["200"], "reply", T + 70_000, "stop, do not start this card");
  expect(saved(cancelled)).toBe(T + 70_000);

  const reacted = menu("c", "30");
  store.markAnswered(["300"], "reaction", T + 3000);
  store.markAnswered(["300"], "reply", T + 80_000, "leave it parked");
  expect(saved(reacted)).toBe(T + 80_000);
});

test("a partial answer keeps its time when the menu is closed, cancelled or expires", () => {
  for (const [id, end] of [["a", (s: string) => store.close([s], "closed")], ["b", () => store.unedited(T + 40 * 24 * 3600_000)]] as const) {
    const set = menu(id, id === "a" ? "10" : "20", 2);
    expect(store.answer(AskStore.customId(set, 0), ["1"], T + 5000)).toBe("partial");
    end(set);
    expect(saved(set)).toBe(T + 5000);
  }
});

test("a deferring reply is stored as a touch; an unknown message changes nothing", () => {
  const id = menu("a", "10");
  store.touch(["999", undefined], T + 1000);
  expect(saved(id)).toBeUndefined();
  store.touch(["100"], T + 2000);
  expect(saved(id)).toBe(T + 2000);
});

test("bot-made answers set no owner time", () => {
  const src = menu("a", "10");
  const other = store.create("chan2", [Q("a0", "a 0?")], T);
  store.recordMessage(other.setId, 0, "400");
  store.answer(AskStore.customId(src, 0), ["0"], T + 1000);
  expect(store.closeCopies(src, T + 1001).map((c) => c.setId)).toEqual([other.setId]);
  expect(saved(other.setId)).toBeUndefined();
  const auto = menu("z", "50");
  store.answerAuto(auto, { z0: ["Keep it parked"] }, T + 1000);
  expect(saved(auto)).toBeUndefined();
});

test("a pick after a ✅ keeps its own time through its echo", () => {
  const id = menu("a", "10");
  store.markAnswered(["100"], "reaction", T + 1000);
  store.answer(AskStore.customId(id, 0), ["0"], T + 90_000);
  store.markAnswered(["100"], "reply", T + 90_000 + ANSWER_ECHO_MS);
  expect(saved(id)).toBe(T + 90_000);
});

test("a leading part of a split menu and the answer it hangs on count as the menu", () => {
  const id = menu("a", "10");
  store.recordPart(id, "90");
  store.recordAnswers(id, ["91"]);
  store.touch(["90"], T + 1000);
  expect(saved(id)).toBe(T + 1000);
  store.answer(AskStore.customId(id, 0), ["0"], T + 2000);
  store.markAnswered(["90"], "reply", T + 60_000, "stop");
  expect(saved(id)).toBe(T + 60_000);
  store.markAnswered(["91"], "reply", T + 70_000, "stop");
  expect(saved(id)).toBe(T + 70_000);
});

test("ticks and a note that were not sent yet count; clearing them by the bot does not", () => {
  const now = Date.now();
  const id = menu("a", "10");
  store.setPicks(AskStore.customId(id, 0), null);
  store.setNote(AskStore.customId(id, 0), null);
  expect(saved(id)).toBeUndefined();
  store.setPicks(AskStore.customId(id, 0), new Set([1]));
  expect(saved(id)).toBeGreaterThanOrEqual(now);
  const other = menu("b", "20");
  store.setNote(AskStore.customId(other, 0), "do not deploy");
  expect(saved(other)).toBeGreaterThanOrEqual(now);
});
