// Card bot-reask-false-match (2026-11-02): live case in channel 1450000000226492416. The answered question was the
// SPY short leg; two later questions about the RSP long leg were held back as "already answered". Both must post.
import { expect, test } from "bun:test";
import { findAnswered, identifiers, saysNew, type AnsweredQuestion } from "../../src/ask/reask.ts";

const SPY: AnsweredQuestion = {
  question: "RSP/SPY: add the missing short SPY leg to match Copytrade's 10-29 pair?",
  options: ["Yes, short SPY to match Copytrade's size", "No, leave RSP long only", "Close the RSP long too", "✏️ Other (type or dictate a reply)"],
  answer: ["Yes, short SPY to match Copytrade's size"],
  channelId: "1450000000226492416",
  messageId: "1450000000360710144",
  answeredAt: 1000,
};
const OPTS = ["Yes, buy RSP to match Copytrade's pair size", "No, leave the SPY short alone", "Move RSP shares from RSP/EWG to this pair", "✏️ Other (type or dictate a reply)"];
const CTX = "⚓ card copytrade-rsp-spy-pair";

test("the RSP-leg question (1st wording) is not matched to the SPY answer", () => {
  const q = { question: "RSP/SPY: SPY short is on (-23). The RSP long leg for this pair is missing: all 82 RSP shares belong to RSP/EWG. Buy ~82 RSP to match Copytrade's pair?", options: OPTS };
  expect(findAnswered(q, [SPY], 2000, CTX)).toBeNull();
});

test("the RSP-leg question (2nd wording, says it is new) is not matched", () => {
  const q = { question: "New question (not the SPY short): buy RSP shares for the RSP/SPY pair long leg? Today all 82 RSP are booked to RSP/EWG, so the pair has no long leg.", options: OPTS };
  expect(saysNew(q.question)).toBe(true);
  expect(findAnswered(q, [SPY], 2000, CTX)).toBeNull();
});

test("the same SPY question again with other wording still matches", () => {
  const q = { question: "RSP/SPY: add the missing short SPY leg so we match Copytrade's 10-29 pair size?", options: SPY.options };
  expect(findAnswered(q, [SPY], 2000, CTX)?.earlier.messageId).toBe("1450000000360710144");
});

test("identifiers ignore common caps words", () => {
  expect([...identifiers("RSP/EWG pair, PR #5 at 9 AM ET, NLV 10%")].sort()).toEqual(["EWG", "RSP"]);
});

test("card ux-reask-loop-break: a marked-new question never matches, a marked earlier answer included", () => {
  const first = { question: "New question (not the SPY short): buy RSP shares for the RSP/SPY pair long leg? Today all 82 RSP are booked to RSP/EWG.", options: OPTS };
  const e: AnsweredQuestion = { ...first, answer: [OPTS[0]!], channelId: "c", messageId: "rsp1", answeredAt: 1000 };
  const again = { question: "New question (not the SPY short): buy RSP shares for the RSP/SPY pair long leg? Today all 80 RSP are booked to RSP/EWG.", options: OPTS };
  expect(findAnswered(again, [e], 2000, CTX)).toBeNull();
  // Without the marker the same question still matches the marked earlier answer.
  expect(findAnswered({ ...again, question: again.question.replace(/^New question \(not the SPY short\): /, "") }, [e], 2000, CTX)?.earlier.messageId).toBe("rsp1");
});

test("ordinary wording is not a new-question marker; order words are not identifiers", () => {
  expect(saysNew("RSP/SPY: our SPY short size is different from Copytrade's pair; add it?")).toBe(false);
  const q = { question: "RSP/SPY: add the missing short SPY leg via a MOC order to match Copytrade's 10-29 pair?", options: SPY.options };
  expect(findAnswered(q, [SPY], 2000, CTX)?.earlier.messageId).toBe("1450000000360710144");
});
