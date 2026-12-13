// Card bot-ask-false-repeat-match (2026-11-14): EGM jobs post one gate per design section, each with its own question
// id. The no-reask filter compared only words, so the next gate (draft_plan) got the answer of the previous gate
// (draft_overview) and posted no buttons. Two stable ids that differ are two decisions, in any channel; the same id is
// still a repeat, and generic ids (q1) or missing ids keep the word match.
import { describe, expect, test } from "bun:test";
import { AskStore, type AskQuestion } from "../../src/ask/ask.ts";
import { findAnswered, planReask, ReaskBreaker, REASK_WINDOW_MS, type AnsweredQuestion } from "../../src/ask/reask.ts";

const OTHER = "✏️ Other (type or dictate a reply)";
const CALIBRAIN = "vertex-calibrain-eval";
const CALIBRAIN_CHANNEL = "1450000000650117120";

// Real menu, answered "Approve Overview & Goals and proceed to next section" on 2026-11-14.
const OVERVIEW: AskQuestion = {
  id: "draft_overview",
  question: "Forecast scorecard design: drafted Overview & Goals in design_draft.md. Please review. How would you like to proceed?",
  options: ["Approve Overview & Goals and proceed to next section", "Request revisions to Overview & Goals (via inline comments or write-in)", OTHER],
  multi: false,
};
// The next gate as the job sent it (question text from the bot's "Already answered" reply; the options follow the same
// EGM section template as OVERVIEW).
const PLAN = {
  id: "draft_plan",
  question: "Forecast scorecard design: drafted Technical Plan in design_draft.md. Please review. How would you like to proceed?",
  options: ["Approve Technical Plan and proceed to next section", "Request revisions to Technical Plan (via inline comments or write-in)", OTHER],
};

/** One answered menu (first option picked at t=2000), as the ask store returns it. */
function answered(q: AskQuestion, channelId: string, card?: string): AnsweredQuestion[] {
  const s = new AskStore();
  const set = s.create(channelId, [q], 1000);
  s.recordMessage(set.setId, 0, "1450000000662700032");
  if (card) s.setCard(set.setId, card);
  expect(s.answer(AskStore.customId(set.setId, 0), ["0"], 2000)).not.toBe("unknown");
  return s.answeredQuestions(REASK_WINDOW_MS, 3000);
}

describe("no-reask filter and question ids", () => {
  test("the store returns the question id of an answered menu", () => {
    const got = answered(OVERVIEW, CALIBRAIN_CHANNEL, CALIBRAIN);
    expect(got).toHaveLength(1);
    expect(got[0]!.id).toBe("draft_overview");
    expect(got[0]!.answer).toEqual(["Approve Overview & Goals and proceed to next section"]);
  });

  test("the words alone still match the two gates (the cause; the id check below is what separates them)", () => {
    const earlier = answered(OVERVIEW, CALIBRAIN_CHANNEL, CALIBRAIN);
    const { id: _, ...noId } = PLAN;
    expect(findAnswered({ ...noId, card: CALIBRAIN }, earlier, 3000)).not.toBeNull();
  });

  test("the next section gate of the same card (other id) is not answered by the previous gate", () => {
    const earlier = answered(OVERVIEW, CALIBRAIN_CHANNEL, CALIBRAIN);
    expect(findAnswered({ ...PLAN, card: CALIBRAIN }, earlier, 3000)).toBeNull();
    const plan = planReask([PLAN], earlier, CALIBRAIN_CHANNEL, new ReaskBreaker(), { card: CALIBRAIN, now: 3000 });
    expect(plan.keep).toEqual([PLAN]);
    expect(plan.dropped).toHaveLength(0);
  });

  test("another job's gate in another channel (other id, no card on the new ask) is not matched", () => {
    // Real menus of 2026-11-14: vertex-library-list-vertex-verdict answered its Alternatives gate; the egm-visuals-gate
    // job (no card on its asks) then asked its own Alternatives gate.
    const sec3: AskQuestion = {
      id: "draft-sec3-alternatives-approval",
      question: "New question (not the earlier menus): approve the Alternatives Considered section of design_draft.md (10 rejected alternatives with reasons, including your choice against the 'unavailable' badge)?",
      options: ["Approve Alternatives; go on to the file-by-file implementation plan", "Revise Alternatives (write the changes in Other)", OTHER],
      multi: false,
    };
    const alternatives = {
      id: "alternatives",
      question: "Do you approve the Alternatives Considered section in docs/egm-visuals-gate/design_draft.md? It lists 8 options that were not chosen: 5 rejected by you in earlier menus, 3 rejected by me for technical reasons.",
      options: ["Approve Alternatives Considered and proceed to Implementation", "Request revisions to Alternatives Considered (write what to change)", OTHER],
    };
    const earlier = answered(sec3, "1450000000658505728", "vertex-library-list-vertex-verdict");
    const { id: _, ...noId } = alternatives;
    expect(findAnswered(noId, earlier, 3000)).not.toBeNull();
    expect(findAnswered(alternatives, earlier, 3000)).toBeNull();
  });

  test("the same stable id is still a repeat (unit menu asked again with new wording)", () => {
    const first: AskQuestion = {
      id: "unit-firstmate-tests",
      question: "\"FIRSTMATE dashboard contract tests\" (firstmate-tests) has stopped working since 17:43. It keeps failing because of a bug. A fix was proposed automatically, and it needs your approval. What to do: Open the fix proposal in #omp-alerts and tap Approve (or Reject). Then tap \"Done, try again\" here.",
      options: ["Done, try again", "Leave it off", OTHER],
      descriptions: ["I did the step; start it once now", "it stays stopped and shows as blocked", ""],
      multi: false,
    };
    const again = { ...first, question: first.question.replace("17:43", "11:47").replace("in #omp-alerts", "in the linked message") };
    const earlier = answered(first, "1450000000595591168");
    expect(findAnswered(again, earlier, 3000)?.earlier.id).toBe("unit-firstmate-tests");
  });

  test("generic ids (q1, q2) and missing ids keep the word match", () => {
    const earlier = answered({ ...OVERVIEW, id: "q1" }, CALIBRAIN_CHANNEL, CALIBRAIN);
    expect(findAnswered({ ...PLAN, id: "q2", card: CALIBRAIN }, earlier, 3000)).not.toBeNull();
    const withoutId: AnsweredQuestion[] = earlier.map(({ id: _, ...e }) => e);
    expect(findAnswered({ ...PLAN, card: CALIBRAIN }, withoutId, 3000)).not.toBeNull();
  });

  test("a stable id against a generic id (either side) keeps the word match", () => {
    const genericEarlier = answered({ ...OVERVIEW, id: "q1" }, CALIBRAIN_CHANNEL, CALIBRAIN);
    expect(findAnswered({ ...PLAN, card: CALIBRAIN }, genericEarlier, 3000)).not.toBeNull();
    const stableEarlier = answered(OVERVIEW, CALIBRAIN_CHANNEL, CALIBRAIN);
    expect(findAnswered({ ...PLAN, id: "q1", card: CALIBRAIN }, stableEarlier, 3000)).not.toBeNull();
  });

  test("a stable id against an earlier answer without id, and the q1_ form, keep the word match", () => {
    const noIdEarlier: AnsweredQuestion[] = answered(OVERVIEW, CALIBRAIN_CHANNEL, CALIBRAIN).map(({ id: _, ...e }) => e);
    expect(findAnswered({ ...PLAN, card: CALIBRAIN }, noIdEarlier, 3000)).not.toBeNull();
    const dupGeneric = answered({ ...OVERVIEW, id: "q1_" }, CALIBRAIN_CHANNEL, CALIBRAIN);
    expect(findAnswered({ ...PLAN, card: CALIBRAIN }, dupGeneric, 3000)).not.toBeNull();
  });

  test("a marked-new question stays unmatched, same id included (saysNew, card ux-reask-loop-break)", () => {
    const earlier = answered(OVERVIEW, CALIBRAIN_CHANNEL, CALIBRAIN);
    const marked = { ...OVERVIEW, question: `New question (not the earlier menu): ${OVERVIEW.question}` };
    expect(findAnswered({ ...marked, card: CALIBRAIN }, earlier, 3000)).toBeNull();
  });
});
