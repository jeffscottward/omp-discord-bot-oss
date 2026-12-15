// Card ux-reask-loop-break (owner 2026-11-12): "FIRSTMATE dashboard contract tests" was held back 159 times in the infra
// thread (11-08 to 11-13). unitheal re-asks a failed unit with "New question (not the earlier menu):", and that marked
// question matched the marked "Vertex Research weekly janitor pass" menu, whose only answer was the owner's complaint.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AskStore, dropRepeatedQuestions, repeatKey } from "../../src/ask/ask.ts";
import { answerLabel, findAnswered, isComplaint, isOpenAnswer, leavesOpen, loopBreakLine, planReask, ReaskBreaker, REASK_DROP_LIMIT, REASK_PENDING_MS, type AnsweredQuestion } from "../../src/ask/reask.ts";

const OPTS = ["Done, try again", "Leave it off", "✏️ Other (type or dictate a reply)"];
const DESC = ["I did the step; start it once now", "it stays stopped and shows as blocked", ""];
const NEW = "New question (not the earlier menu): ";
const body = (name: string, unit: string, since: string) =>
  `"${name}" (${unit}) has stopped working since ${since}. It keeps failing because of a bug, and the automatic triage found no fix to propose. What to do: If you know the cause, fix it and tap "Done, try again"; otherwise tap "Leave it off" and it stays on the board as blocked.`;
const COMPLAINT = "Other: You've said this exact type of failure before without any context or error logs. Don't ever respond like this again. You need to give me more to work with.";
const tests = (since: string, marked = true) => ({ question: (marked ? NEW : "") + body("FIRSTMATE dashboard contract tests", "firstmate-tests", since), options: OPTS, descriptions: DESC });
const JANITOR: AnsweredQuestion = {
  question: NEW + body("Vertex Research weekly janitor pass", "vertex-janitor", "06:00"),
  options: OPTS,
  descriptions: DESC,
  answer: [COMPLAINT],
  channelId: "1450000000213909504",
  messageId: "janitor-menu",
  answeredAt: 1_000,
};
const closedSet = (id: string, question: string, answer: string[], card?: string) =>
  ({ setId: `s-${id}`, channelId: "infra", createdAt: 0, closedAt: 1, reason: "closed", answered: true, questions: [{ id, question, options: OPTS, multi: false }], answers: { [id]: answer }, messageIds: { "0": `m-${id}` }, ...(card ? { card } : {}) }) as never;

test("the live loop: the marked firstmate-tests re-ask is never matched to an earlier answer", () => {
  expect(findAnswered(tests("01:39"), [JANITOR], 2_000)).toBeNull();
  // Not even when the earlier marked answer is a real pick.
  expect(findAnswered(tests("01:39"), [{ ...JANITOR, answer: ["Leave it off"] }], 2_000)).toBeNull();
  const same: AnsweredQuestion = { ...tests("01:39"), answer: ["Leave it off"], channelId: "infra", messageId: "m1", answeredAt: 1_000 };
  expect(findAnswered(tests("01:39"), [same], 2_000)).toBeNull();
});

test("the exact-repeat filter keeps the prefix: a marked question is not dropped as answered", () => {
  const q = { id: "unit-firstmate-tests", ...tests("01:39"), multi: false };
  expect(repeatKey(q)).not.toBe(repeatKey({ ...q, question: q.question.slice(NEW.length) }));
  // Earlier pick for the same text, and for the same card + stable id: both are earlier answers, never a reason to drop.
  const done = [closedSet("unit-firstmate-tests", q.question, ["Leave it off"], "unit-firstmate-tests"), closedSet("unit-firstmate-tests", body("FIRSTMATE dashboard contract tests", "firstmate-tests", "17:43"), ["Done, try again"], "unit-firstmate-tests")];
  const r = dropRepeatedQuestions([q] as never, [], done, "unit-firstmate-tests");
  expect(r.repeated).toEqual([]);
  expect(r.keep.length).toBe(1);
  // The unmarked question is still dropped by the same earlier pick.
  const plain = { ...q, question: body("FIRSTMATE dashboard contract tests", "firstmate-tests", "17:43") };
  expect(dropRepeatedQuestions([plain] as never, [], done, "unit-firstmate-tests").repeated[0]?.answered).toBe(true);
  // An open menu with the same marked text still links instead of posting twice.
  const s = new AskStore();
  s.create("infra", [q]);
  expect(dropRepeatedQuestions([q] as never, s.openSets(), []).repeated[0]?.answered).toBeUndefined();
});

test("an Other reply that only complains or tells how to ask is not an answer", () => {
  expect(isComplaint(COMPLAINT)).toBe(true);
  expect(isOpenAnswer([COMPLAINT])).toBe(true);
  for (const a of ["Other: Give me the actual error log first", "Other: Give me the actual error log please", "Other: Don't ever post it like this", "Other: not enough context to decide"])
    expect(isOpenAnswer([a])).toBe(true);
  // A pick or a direct answer in the first clause still answers, complaint words after it or not.
  for (const a of ["Other: Leave it off, without the logs nobody can fix it", "Other: Yes, but don't ever respond like this again", "Other: 2", "Other: Restart it at 6pm", "Leave it off"])
    expect(isOpenAnswer([a])).toBe(false);
  // Telling the bot not to ask again is an answer: the question must stay answered, not come back.
  for (const a of ["Other: Stop asking me this", "Other: Stop asking me this without any logs", "Other: Don't ask again", "Other: Never ask me this again", "Other: You asked this before"])
    expect(isOpenAnswer([a])).toBe(false);
  // A direction is an answer even when it asks for logs or names "without" (review rounds 1 and 2).
  for (const a of [
    "Other: Restart it and give me the logs", "Other: Revert it, then send me the error log", "Other: Rerun it without the logs flag",
    "Other: Rerun without any context caching", "Other: Bump it to 2GB; give me details after", "Other: It's fine without logs, just restart it",
    "Other: You can rerun it without the logs flag", "Other: This is fine, ship it without context",
    "Other: I need you to restart it, then send me the logs", "Other: you decide; give me the details after",
  ])
    expect(isOpenAnswer([a])).toBe(false);
  // A live reply with a complaint still answers the menu; only the stored answer is ignored by the no-reask filters.
  expect(leavesOpen(COMPLAINT)).toBe(false);
  const earlier: AnsweredQuestion = { ...tests("17:43", false), answer: [COMPLAINT], channelId: "infra", messageId: "m0", answeredAt: 1_000 };
  expect(findAnswered(tests("01:39", false), [earlier], 2_000)).toBeNull();
  expect(findAnswered(tests("01:39", false), [{ ...earlier, answer: ["Leave it off"] }], 2_000)?.earlier.messageId).toBe("m0");
  // Neither filter nor answerRepeats takes the complaint as the answer.
  const q = { id: "unit-firstmate-tests", ...tests("17:43", false), multi: false };
  expect(dropRepeatedQuestions([q] as never, [], [closedSet("unit-firstmate-tests", q.question, [COMPLAINT])]).keep.length).toBe(1);
  const s = new AskStore();
  const a = s.create("infra", [q], 1_000);
  const b = s.create("other", [q], 2_000);
  s.answer(`ask:${a.setId}:0`, [], 3_000, COMPLAINT.slice("Other: ".length));
  expect(s.answerRepeats(a.setId, 3_000)).toEqual({ closed: [], filled: [] });
  expect(s.openSets(undefined, 3_000).map((x) => x.setId)).toContain(b.setId);
});

test("after 3 drops in one channel the menu posts once, also after a restart", () => {
  const file = join(mkdtempSync(join(tmpdir(), "reask-breaker-")), "reask-drops.json");
  const earlier: AnsweredQuestion = { ...tests("17:43", false), answer: ["Leave it off"], channelId: "infra", messageId: "m0", answeredAt: 1_000 };
  const q = tests("01:39", false);
  let b = new ReaskBreaker(file);
  for (let i = 1; i <= REASK_DROP_LIMIT; i++) {
    const p = planReask([q], [earlier], "infra", b, { now: 2_000 + i });
    expect(p.keep).toEqual([]);
    expect(p.dropped.map((d) => d.drops)).toEqual([i]);
  }
  b = new ReaskBreaker(file);
  const p4 = planReask([q], [earlier], "infra", b, { now: 3_000 });
  expect(p4.keep).toEqual([q]);
  expect(p4.reposted.map((d) => [d.drops, d.match.earlier.messageId])).toEqual([[3, "m0"]]);
  // One repost in flight: a second ask (same batch or overlapping turn) is held back.
  expect(planReask([q], [earlier], "infra", b, { now: 3_001 }).reposted).toEqual([]);
  // A failed send leaves the repost for a later ask; once the menu is out, later asks are held back again.
  const retry = planReask([q], [earlier], "infra", b, { now: 3_000 + REASK_PENDING_MS });
  expect(retry.reposted.length).toBe(1);
  b.markPosted(retry.reposted[0]!.key, 3_000 + REASK_PENDING_MS + 1);
  const p5 = planReask([q], [earlier], "infra", new ReaskBreaker(file), { now: 4_000 + 2 * REASK_PENDING_MS });
  expect(p5.keep).toEqual([]);
  expect(p5.reposted).toEqual([]);
  // Counts are per asking channel.
  expect(planReask([q], [earlier], "elsewhere", new ReaskBreaker(file), { now: 3_002 }).dropped[0]!.drops).toBe(1);
  const line = loopBreakLine(answerLabel(earlier), 3, "https://discord.com/channels/g/infra/m0");
  expect(line).toContain("Held back 3×");
  expect(line).toContain("> Leave it off (https://discord.com/channels/g/infra/m0)");
});

test("the 60 s repeat sweep leaves a reposted menu and a marked-new menu open", () => {
  const q = (text: string) => ({ id: "unit-x", question: text, options: ["Yes", "No"], multi: false });
  // One open repeat per store: open copies with one key are closed as duplicates by design.
  const run = (text: string, reposted: boolean) => {
    const s = new AskStore();
    const a = s.create("c1", [q("x is down. Restart?")], 1_000);
    s.setCard(a.setId, "card-x");
    s.answer(`ask:${a.setId}:0`, ["0"], 1_000);
    const b = s.create("c1", [q(text)], 2_000);
    s.setCard(b.setId, "card-x");
    if (reposted) s.markReposted(b.setId, ["unit-x"]);
    s.sweepRepeats(3_000);
    return s.openSets(undefined, 3_000).some((x) => x.setId === b.setId);
  };
  expect(run("x is down again. Restart it?", true)).toBe(true);
  expect(run(`${NEW}x is down again. Restart it?`, false)).toBe(true);
  expect(run("x is down again. Restart it?", false)).toBe(false); // same card id: one answer still covers a plain repeat
});

test("a question in an open menu whose stored answer only complains posts fresh, no ⏳ link", () => {
  const s = new AskStore();
  const q = { id: "unit-firstmate-tests", ...tests("17:43", false), multi: false };
  const set = s.create("infra", [q, { id: "q2", question: "Other thing?", options: ["Yes", "No"], multi: false }], 1_000);
  s.answer(`ask:${set.setId}:0`, [], 2_000, COMPLAINT.slice("Other: ".length));
  const r = dropRepeatedQuestions([q] as never, s.openSets(undefined, 3_000), []);
  expect(r.repeated).toEqual([]);
  expect(r.keep.length).toBe(1);
});
