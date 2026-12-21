import { describe, expect, test } from "bun:test";
import { findAnswered, saysNew, type AnsweredQuestion } from "../../src/ask/reask.ts";

// Card reask-false-match-2 (2026-11-02): live case, bridge msg 1450000000373293056.
const earlier: AnsweredQuestion = {
  question: "New rule for Copytrade copies: cap the MAX LOSS per trade at $10k?",
  options: ["Yes, $10k max loss per trade", "Yes, but as % of account", "No, keep Copytrade size 1 = 10% NLV", "✏️ Other (type or dictate a reply)"],
  descriptions: [
    "Size = min(Copytrade size, $10k worst-case loss). For debit spreads/long options that is the premium; for shares the distance to the stop.",
    "Max loss per trade = ~2.8% of NLV (≈$10k today), so it scales with the account.",
    "Leave the current rule.",
    "",
  ],
  answer: ["Other: Actually, let's change it to 1% of whatever my total portfolio is"],
  answeredAt: 1_000_000,
} as AnsweredQuestion;
const options = ["A. Full value counts as the loss", "B. Size as if it could drop 20%", "C. 1% cap for options/spreads only", "✏️ Other (type or dictate a reply)"];
const descriptions = [
  "Max ~$3,600 per position. Strict 1% cap; positions about 5x smaller than today.",
  "Up to ~$18k (same as today's USO). No stop order; Copytrade's emails decide exits. A drop beyond 20% loses more than 1%.",
  "Shares stay at Copytrade size.",
  "",
];

describe("reask-false-match-2", () => {
  test("no-stop share sizing question is not the max-loss cap question", () => {
    const q = { question: "New Copytrade share trade with NO stop (like USO): how big may it be under the 1% rule?", options, descriptions };
    expect(findAnswered(q, [earlier], 1_000_001)).toBeNull();
  });
  test("marked 'New question (not …)' is never blocked", () => {
    const question = "New question (not the 1% rule itself): a new Copytrade share trade with NO stop, like USO. How big may it be under your 1% rule?";
    expect(saysNew(question)).toBe(true);
    expect(findAnswered({ question, options, descriptions }, [earlier], 1_000_001)).toBeNull();
  });
  test("the same question asked again still matches", () => {
    expect(findAnswered({ question: earlier.question, options: earlier.options, descriptions: earlier.descriptions }, [earlier], 1_000_001)).not.toBeNull();
  });
  test("short menus sharing one label word are not repeats", () => {
    const a: AnsweredQuestion = { question: "vertex-adx-filter PR: all CI lanes pass and review is done. Merge the PR into main now or wait for the release branch?", options: ["Merge now", "Wait"], answer: ["Merge now"], answeredAt: 1_000_000 } as AnsweredQuestion;
    expect(findAnswered({ question: "vertex-adx-filter PR: all CI lanes pass but main moved. Merge the PR into main as is or rebase the branch first?", options: ["Merge", "Rebase"] }, [a], 1_000_001)).toBeNull();
    const b: AnsweredQuestion = { question: "Copytrade SPY copy is filled. Close the position before the earnings report or hold it through earnings?", options: ["Close", "Hold"], answer: ["Hold"], answeredAt: 1_000_000 } as AnsweredQuestion;
    expect(findAnswered({ question: "Copytrade SPY copy is filled. Close the position now or add a stop order before the earnings report?", options: ["Close", "Add stop"] }, [b], 1_000_001)).toBeNull();
  });
  test("empty labels on one side only never match", () => {
    const a: AnsweredQuestion = { question: "vertex-adx-filter PR: all CI lanes pass and review is done. Merge the PR into main now?", options: ["Yes", "No"], answer: ["Yes"], answeredAt: 1_000_000 } as AnsweredQuestion;
    expect(findAnswered({ question: a.question, options: ["Yes, merge", "No"] }, [a], 1_000_001)).toBeNull();
  });
});
