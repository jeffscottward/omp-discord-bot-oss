// Card bot-ask-exact-text-cross-card: a verbatim EGM gate answered for one card must not answer another card's gate.
import { expect, test } from "bun:test";
import { dropRepeatedQuestions, type ClosedSet } from "../../src/ask/ask.ts";

const Q = "Select the review execution mode for this document:";
const q = (id: string) => ({ id, question: Q, options: ["Sequential", "Parallel", "✏️ Other (type or dictate a reply)"] });
const done = (card: string, id = "egm_mode"): ClosedSet[] => [
  { setId: "s1", channelId: "c1", questions: [q(id)] as never, messageIds: { "0": "m1" }, answers: { [id]: ["Parallel"] }, createdAt: 1, closedAt: 2, reason: "closed", card } as never,
];

test("different card, same text -> new ask", () => {
  const r = dropRepeatedQuestions([q("egm_mode")] as never, [], done("vertex-seroval-critical-alert"), "other-card");
  expect(r.keep.length).toBe(1);
  expect(r.repeated.length).toBe(0);
});
test("same card, same text -> dropped", () => {
  const s = dropRepeatedQuestions([{ question: Q, options: [] }] as never, [], done("vertex-seroval-critical-alert"), "vertex-seroval-critical-alert");
  expect(s.repeated[0]?.answered).toBe(true);
});
test("same id, same card -> dropped with answer", () => {
  const r = dropRepeatedQuestions([q("egm_mode")] as never, [], done("c-a"), "c-a");
  expect(r.keep.length).toBe(0);
  expect(r.repeated[0]).toMatchObject({ answered: true, answer: ["Parallel"], messageId: "m1" });
});
test("unknown card keeps owner rule: same text drops", () => {
  const r = dropRepeatedQuestions([{ question: Q, options: [] }] as never, [], done("c-a"));
  expect(r.repeated[0]?.answered).toBe(true);
});
