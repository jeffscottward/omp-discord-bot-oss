// Card reask-false-match-card (2026-11-08): the agenttrail-file-claims job posted an ask with card=agenttrail-file-claims;
// the bot answered "Already answered: Build it now" from the agenttrail-run-feed menu (other card, other channel).
// When both asks carry a /post card id and the ids differ, the no-reask filter must never match.
import { describe, expect, test } from "bun:test";
import { AskStore, type AskQuestion } from "../../src/ask/ask.ts";
import { findAnswered, REASK_WINDOW_MS, type AnsweredQuestion } from "../../src/ask/reask.ts";

const OPTIONS = ["Build it now", "Backlog it", "Drop the idea", "✏️ Other (type or dictate a reply)"];
const DESCRIPTIONS = [
  "Add it to the AgentTrail dashboard and the extension, then deploy both",
  "Keep the card in the backlog for a later run",
  "Close the card without building it",
  "",
];
const RUN_FEED: AskQuestion = { id: "q1", question: "AgentTrail: build the live run feed in the dashboard and the browser extension now?", options: OPTIONS, descriptions: DESCRIPTIONS, multi: false };
const FILE_CLAIMS = { question: "AgentTrail: build the live file claims view in the dashboard and the browser extension now?", options: OPTIONS, descriptions: DESCRIPTIONS };
const RUN_FEED_CHANNEL = "1450000000570425344";

/** The run-feed menu posted by card agenttrail-run-feed and answered "Build it now" at t=2000. */
function runFeedAnswered(card?: string): AskStore {
  const s = new AskStore();
  const set = s.create(RUN_FEED_CHANNEL, [RUN_FEED], 1000);
  s.recordMessage(set.setId, 0, "1450000000574619648");
  if (card) s.setCard(set.setId, card);
  expect(s.answer(AskStore.customId(set.setId, 0), ["0"], 2000)).not.toBe("unknown");
  return s;
}

describe("no-reask filter and card ids", () => {
  test("the answered set keeps its card after it closes", () => {
    const got = runFeedAnswered("agenttrail-run-feed").answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(got).toHaveLength(1);
    expect(got[0]!.card).toBe("agenttrail-run-feed");
    expect(got[0]!.answer).toEqual(["Build it now"]);
  });

  test("without card ids the similar question still matches (old behavior, the false match)", () => {
    const answered = runFeedAnswered().answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered(FILE_CLAIMS, answered, 3000)).not.toBeNull();
  });

  test("an ask for another card is never matched", () => {
    const answered = runFeedAnswered("agenttrail-run-feed").answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered({ ...FILE_CLAIMS, card: "agenttrail-file-claims" }, answered, 3000)).toBeNull();
    // Even an exact repeat of the question text belongs to its own card.
    expect(findAnswered({ ...RUN_FEED, card: "agenttrail-file-claims" }, answered, 3000)).toBeNull();
  });

  test("the same card still matches a true repeat", () => {
    const answered = runFeedAnswered("agenttrail-run-feed").answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered({ ...RUN_FEED, card: "agenttrail-run-feed" }, answered, 3000)?.earlier.messageId).toBe("1450000000574619648");
  });

  test("a card on one side only keeps the old matching", () => {
    const tagged = runFeedAnswered("agenttrail-run-feed").answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered(RUN_FEED, tagged, 3000)).not.toBeNull();
    const untagged = runFeedAnswered().answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered({ ...RUN_FEED, card: "agenttrail-run-feed" }, untagged, 3000)).not.toBeNull();
  });

  test("the guard picks the same-card answer over another card's", () => {
    const base = { options: OPTIONS, descriptions: DESCRIPTIONS, channelId: RUN_FEED_CHANNEL, answeredAt: 2000 };
    const other: AnsweredQuestion = { ...base, question: RUN_FEED.question, answer: ["Build it now"], messageId: "a", card: "agenttrail-run-feed" };
    const own: AnsweredQuestion = { ...base, question: FILE_CLAIMS.question, answer: ["Backlog it"], messageId: "b", card: "agenttrail-file-claims" };
    expect(findAnswered({ ...FILE_CLAIMS, card: "agenttrail-file-claims" }, [other, own], 3000)?.earlier.messageId).toBe("b");
  });
});
