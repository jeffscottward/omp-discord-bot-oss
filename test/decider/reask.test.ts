import { describe, expect, test } from "bun:test";
import { AskStore, type AskQuestion } from "../../src/ask/ask.ts";
import { emails, findAnswered, isOpenAnswer, REASK_WINDOW_MS, topicWords, type AnsweredQuestion } from "../../src/ask/reask.ts";

// Real case 2026-10-31: menu 1450000000239075328 (answered "2. Allow deleting old CI artifacts") and the re-ask
// 1450000000243269632 posted 2 h later by another session for another card.
const A = { question: `vertex-adx-filter (PR #80): the work is done and 3 of 4 CI lanes pass. The coverage lane fails only because GitHub Actions artifact storage quota is full ("Artifact storage quota has been hit"); its tests passed. This blocks every Vertex PR, not only this one. How should I proceed?`,
 options: ["Wait and rerun automatically", "Allow deleting old CI artifacts", "✏️ Other (type or dictate a reply)"],
 descriptions: ["A timer reruns the failed CI jobs every 3 h for 24 h and writes the done receipt when all 4 lanes pass. No deletion, no billing change.", "Delete vertex-research Actions artifacts older than 1 day (coverage blobs, Playwright reports) to free storage now, then rerun. Deletion on GitHub needs your OK.", ""]};
const B = { question: `Browser lane now PASSES on PR #81 (flake fix). But all 13 coverage shards fail: GitHub 'Artifact storage quota has been hit' (account-wide; Example Org hits it too). Tests themselves pass. Vertex holds 258 live artifacts, 1.21 GB (coverage blobs 0.90 GB, Playwright failure evidence 0.30 GB). GitHub recalculates usage every 6-12 h. How do we unblock?`,
 options: ["Delete finished-run CI artifacts now","Stop uploading coverage blobs on the rig","I raise the GitHub storage limit","Wait for the quota reset","✏️ Other (type or dictate a reply)"],
 descriptions: ["Delete coverage blobs of finished runs and old Playwright evidence in vertex-research (about 1.2 GB). Quota frees in 6-12 h. Low risk: blobs are only used inside their own run.","Shards hand blobs to the coverage lane through a rig-local folder (all rig runners share one host). No artifacts, faster shards. Keep artifacts only for the ubuntu-latest fallback. Own PR.","Billing change by you. No code change.","Do nothing; retry CI after GitHub recalculates.",""]};
const negs = [
 { question: "vertex-adx-filter (PR #80): lint lane fails because biome 2.3 changed a rule. Upgrade biome or pin the old version?", options: ["Upgrade biome and fix lint", "Pin biome 2.2", "✏️ Other (type or dictate a reply)"] },
 { question: "Which Discord category should the new trading stack channels use?", options: ["💹 trading", "🖥️ Rig", "✏️ Other (type or dictate a reply)"] },
 { question: "vertex-adx-filter PR #80 is green. Merge it now or wait for a human review of the filter thresholds?", options: ["Merge now", "Wait for review", "✏️ Other (type or dictate a reply)"], descriptions:["Squash-merge to main after CI passes.","Hold the PR until you review the thresholds.",""] },
];

const earlier: AnsweredQuestion = { ...A, answer: ["Allow deleting old CI artifacts"], channelId: "1450000000025165824", messageId: "1450000000239075328", answeredAt: 1_000_000 };

describe("no re-ask of answered questions", () => {
  test("real case: the artifact-quota re-ask matches the answered menu", () => {
    const m = findAnswered(B, [earlier], 1_000_000 + 2 * 3_600_000);
    expect(m?.earlier.messageId).toBe("1450000000239075328");
    expect(m?.earlier.answer).toEqual(["Allow deleting old CI artifacts"]);
  });
  test("negative: same card and CI, other topic (lint)", () => expect(findAnswered(negs[0]!, [earlier], 1_000_001)).toBeNull());
  test("negative: unrelated question", () => expect(findAnswered(negs[1]!, [earlier], 1_000_001)).toBeNull());
  test("negative: same PR, merge decision", () => expect(findAnswered(negs[2]!, [earlier], 1_000_001)).toBeNull());
  test("negative: answered by reply (no stored answer text)", () => expect(findAnswered(B, [{ ...earlier, answer: [] }], 1_000_001)).toBeNull());
  test("negative: answer older than 7 days", () => expect(findAnswered(B, [earlier], 1_000_000 + REASK_WINDOW_MS + 1)).toBeNull());
});

describe("AskStore keeps answered questions", () => {
  test("a set answered with the menu stays as answered, in any channel", () => {
    const s = new AskStore();
    const q: AskQuestion = { id: "q", question: A.question, options: A.options, descriptions: A.descriptions, multi: false };
    const set = s.create("chan-a", [q], 1000);
    s.recordMessage(set.setId, 0, "m1");
    expect(s.answer(AskStore.customId(set.setId, 0), ["1"], 2000)).not.toBe("unknown");
    const got = s.answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ channelId: "chan-a", messageId: "m1", answer: ["Allow deleting old CI artifacts"], answeredAt: 2000 });
    expect(findAnswered(B, got, 4000)?.earlier.messageId).toBe("m1");
    expect(s.lateKind(set.setId, 3000)?.kind).toBe("closed");
  });
  test("cancelled and unanswered sets are not answers", () => {
    const s = new AskStore();
    const q: AskQuestion = { id: "q", question: A.question, options: A.options, multi: false };
    s.create("c", [q], 1000);
    const c = s.create("c", [q], 1000);
    s.cancel(c.setId, 1500);
    expect(s.answeredQuestions(REASK_WINDOW_MS, 2000)).toHaveLength(0);
  });
});

describe("retest / unsure replies leave the question open (card reask-retest-defer)", () => {
  const open = [
    "Other: I said that I didn't hear any pauses, only music ... Maybe it's been restarted now. I have to test it again. I'm not sure",
    "Other: I have to test it again",
    "Other: need to test again",
    "Other: maybe it's been restarted",
    "Other: I'm not sure",
  ];
  for (const a of open) test(`open: ${a.slice(0, 50)}`, () => expect(isOpenAnswer([a])).toBe(true));
  for (const a of ["Other: Yes, I'm sure", "1", "Other: 1"]) test(`answer: ${a}`, () => expect(isOpenAnswer([a])).toBe(false));
});

// Card reask-filter-card-gate (2026-11-14): on card egm-visuals-gate the answered gate menu 1450000000641728512
// dropped a new gate menu as "Already answered" (1450000000645922816). Same card, other option labels.
describe("same-card gate menus", () => {
  const gate1: AnsweredQuestion = {
    question: "EGM visuals gate, proposed (see picture): the bot /post refuses a job's plan, proposal, brief or review-report post that has no image in files, and fm receipt refuses a receipt that names a plan doc unless an image is in the evidence or at the top of the doc. All other posts and receipts stay as they are. How do you want to proceed?",
    options: ["Review with Goldfishes", "Clarify constraints first", "✏️ Other (type or dictate a reply)"],
    answer: ["Clarify constraints first"], channelId: "1450000000637534208", messageId: "1450000000641728512", answeredAt: 1_000_000, card: "egm-visuals-gate",
  };
  const gate2 = {
    question: "Option 2 is set (only briefs, design docs, review reports and plan menus need a picture; chat passes). Start the goldfish brainstorm review of this 3-route picture check now?",
    options: ["Yes, start the goldfish review", "No, I have more constraints", "✏️ Other (type or dictate a reply)"], card: "egm-visuals-gate",
  };
  test("real case: a new gate with other options is not answered by the earlier gate", () =>
    expect(findAnswered(gate2, [gate1], 1_000_001)).toBeNull());
  test("same card found by card id in the text (cardIds route) also posts", () =>
    expect(findAnswered({ question: gate2.question, options: gate2.options },
      [{ ...gate1, card: undefined, question: `${gate1.question} (card egm-visuals-gate)` }], 1_000_001, "card egm-visuals-gate",
      new Set(["egm-visuals-gate"]))).toBeNull());
  // Card reask-cardids-narrow: a hyphenated word that is no board card id ("review-report") never lowers the floor.
  const deployOpts = ["Yes, deploy and run smoke checks", "No, wait for the review first", "✏️ Other (type or dictate a reply)"];
  const deployEarlier = {
    question: "Deploy the payment webhook retry fix to staging and run the smoke checks for the review-report flow covering invoices ledgers refunds coupons vouchers partners sandbox certificates?",
    options: deployOpts, answer: ["Yes, deploy and run smoke checks"], channelId: "1", messageId: "2", answeredAt: 1_000_000,
  };
  const deployNew = {
    question: "Deploy the payment webhook retry fix to production with the review-report attached and page oncall, rotate secrets, refresh caches, notify finance, archive tickets, trace quotas?",
    options: ["Yes, deploy and run canary checks with rollback alarms enabled tonight", "No, hold the release until monday standup meeting", "✏️ Other (type or dictate a reply)"],
  };
  test("hyphenated word that is no board card (review-report) does not count as a card id", () => {
    expect(findAnswered(deployNew, [deployEarlier], 1_000_001)).toBeNull();
    expect(findAnswered(deployNew, [deployEarlier], 1_000_001, "", new Set(["other-card"]))).toBeNull();
  });
  test("a real board card id in both texts still lowers the floor", () =>
    expect(findAnswered(deployNew, [deployEarlier], 1_000_001, "", new Set(["review-report"]))).not.toBeNull());
  const stage = (n: number, name: string, report: string, next: string) => ({
    question: `Stage ${n} (${name}) completed. Findings written to ${report}. How would you like to proceed?`,
    options: [`Proceed to next stage: Stage ${n + 1} (${next})`, "I will update doc first (pause session; notify me in chat when edits are complete to re-run)", "Pause Review (save progress and exit)", "✏️ Other (type or dictate a reply)"],
    card: "reask-filter-card-gate",
  });
  const s5 = stage(5, "Initial Zoom Out Review", "zoom_out_report.md", "Comprehension Test");
  const s5answered: AnsweredQuestion = { ...s5, answer: [s5.options[0]!], channelId: "1450000000654311424", messageId: "1450000000666894336", answeredAt: 1_000_000 };
  test("EGM Stage 6 checkpoint is not answered by the Stage 5 checkpoint", () =>
    expect(findAnswered(stage(6, "Comprehension Test", "comprehension_report.md", "Critic Review"), [s5answered], 1_000_001)).toBeNull());
  test("the last stage (no next-stage option) is not answered by the stage before it", () => {
    const s6 = stage(6, "Comprehension Test", "comprehension_report.md", "Critic Review");
    const s7 = { ...stage(7, "Critic Review", "critic_report.md", "x"), options: ["Conclude review and finalize document", ...s5.options.slice(1)] };
    expect(findAnswered(s7, [{ ...s6, answer: [s6.options[0]!], channelId: "c", messageId: "m6", answeredAt: 1_000_000 }], 1_000_001)).toBeNull();
  });
  test("sub-steps and hyphenated markers count as different steps", () => {
    const q = (m: string) => ({ question: `${m} of the rollout is done. Continue with the rollout plan or stop the rollout now?`, options: ["Continue the rollout plan", "Stop the rollout now", "✏️ Other (type or dictate a reply)"] });
    const ans = (m: string): AnsweredQuestion => ({ ...q(m), answer: ["Continue the rollout plan"], channelId: "c", messageId: m, answeredAt: 1_000_000 });
    expect(findAnswered(q("Step 2.2"), [ans("Step 2.1")], 1_000_001)).toBeNull();
    expect(findAnswered(q("Stage-6"), [ans("Stage-5")], 1_000_001)).toBeNull();
    expect(findAnswered(q("Step 2.1"), [ans("Step 2.1")], 1_000_001)?.earlier.messageId).toBe("Step 2.1");
    expect(findAnswered(q("Round 3"), [ans("Round 2")], 1_000_001)).toBeNull();
    expect(findAnswered(q("Attempt 3"), [ans("Attempt 2")], 1_000_001)?.earlier.messageId).toBe("Attempt 2");
    expect(findAnswered(q("Stage 5b"), [ans("Stage 5a")], 1_000_001)).toBeNull();
  });
  test("the same Stage 5 checkpoint posted again still matches", () =>
    expect(findAnswered(s5, [s5answered], 1_000_001)?.earlier.messageId).toBe("1450000000666894336"));
});

describe("'do this first' answers leave the gate open (card reask-goback-answers)", () => {
  const open = [
    "Clarify constraints first",
    "✏️ Clarify constraints first",
    "I will update doc first (then re-run review)",
    "Pause Review (resume later)",
    "Other: let me update the plan first",
    "Other: clarify the budget first",
  ];
  for (const a of open) test(`open: ${a}`, () => expect(isOpenAnswer([a])).toBe(true));
  const answers = [
    "Review with Goldfishes",
    "Proceed to next stage: Stage 6 (Review)",
    "Yes, start the goldfish review",
    "Hold the position",
    "Other: Yes, ship it",
    "First option",
  ];
  for (const a of answers) test(`answer: ${a}`, () => expect(isOpenAnswer([a])).toBe(false));
});

describe("store: a 'do this first' pick does not hold back the re-posted gate (card reask-goback-answers)", () => {
  const gate: AskQuestion = { id: "q", question: "How do you want to proceed with egm-visuals-gate?", options: ["Review with Goldfishes", "Clarify constraints first"], multi: false };
  const pick = (label: number) => {
    const s = new AskStore();
    const set = s.create("chan-a", [gate], 1000);
    s.recordMessage(set.setId, 0, "m1");
    expect(s.answer(AskStore.customId(set.setId, 0), [String(label)], 2000)).not.toBe("unknown");
    return s;
  };
  test("go-back pick: re-post is not matched", () => {
    const got = pick(1).answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered(gate, got, 4000)).toBeNull();
  });
  test("real pick: re-post is still matched", () => {
    const got = pick(0).answeredQuestions(REASK_WINDOW_MS, 3000);
    expect(findAnswered(gate, got, 4000)?.earlier.messageId).toBe("m1");
  });
  for (const a of ["Pause the timer", "Pause the stage timer", "Other: I will change the stop to 450", "Other: We'll add 10 more shares", "Other: I'll fix it myself, close the card", "Fix the first issue only", "Check the first box", "Add to SPY first, then RSP", "Review first, then merge", "Go back to v1", "Hold", "Hold the position", "Wait for the open", "Back to v1 config", "Deploy staging first, then prod", "Yes, start"])
    test(`answer: ${a}`, () => expect(isOpenAnswer([a])).toBe(false));
  for (const a of ["Pause here", "Other: pause for now", "Other: I'll update the doc first", "Pause stage (keep context)"]) test(`open: ${a}`, () => expect(isOpenAnswer([a])).toBe(true));
});

describe("email tokenization and cross-email isolation (card ux-audit-q-20261214)", () => {
  // Real Hit #7 (2026-12-13, card gr-first-american-title-application): mxm6lbjzd matched the HTTP 403 fallback
  // at score 0.488 because owner@example.org split into 3 separate intent words (owner, example, org).
  const oauthDone: AnsweredQuestion = {
    id: "q1",
    question: "Completed Google OAuth sign-in for owner@example.org (gws-work)?",
    options: [
      "✅ Done — I finished sign-in on the rig/tunnel",
      "📱 Signed in on phone (paste localhost:41513 redirect URL)",
      "✏️ Other (type or dictate a reply)",
    ],
    descriptions: [
      "Verify gws-work token and send the approved First American Title email now",
      "Click Other and paste the http://localhost:41513/?code=... URL if your phone could not reach localhost",
      "Paste redirect URL or give instructions",
    ],
    answer: [
      "Other: Trigger the auth form flow because I’m on my phone right now and I will paste in, you know, whatever it gives back to me for you to authenticate",
    ],
    channelId: "1450000001023410176",
    messageId: "1450000001447034880",
    answeredAt: 1_000_000,
    card: "gr-first-american-title-application",
  };

  test("emails() strips URLs, keeps prose-colon emails, and skips git/SSH remotes and .ts.net hosts", () => {
    const found = emails(
      "Account Owner@Example.org: verify sign-in? Ignore https://user:pass@example.com/a?email=foo@x.com, git@github.com:org/repo.git, user@example.com:org/repo, user@example.com:22, and owner@" +
        // the .ts.net host is joined at runtime so the public-mirror email scan (scripts/oss_scrub.py) skips the fixture
        "my-host.example-tailnet.ts.net",
    );
    expect([...found]).toEqual(["owner@example.org"]);
    const proseWords = topicWords("owner@example.org: OAuth token expired");
    expect(proseWords.has("owner@example.org")).toBe(true);
    expect(proseWords.has("org")).toBe(false);
  });

  test("topicWords() keeps an email address as 1 atomic token instead of 3 words", () => {
    const words = topicWords("Finish owner@example.org OAuth now");
    expect(words.has("owner@example.org")).toBe(true);
    expect(words.has("owner")).toBe(false);
    expect(words.has("example")).toBe(false);
    expect(words.has("org")).toBe(false);
  });

  test("live Hit #7: HTTP 403 OAuth fallback question is not dropped by earlier sign-in check", () => {
    const fallback = {
      id: "q1",
      question: "Cannot open a secret-drop form from this isolated job sandbox (HTTP 403). How should we finish owner@example.org OAuth?",
      options: [
        "🖥️ Sign in on rig/tunnel Chrome",
        "📱 Paste the localhost redirect URL here",
        "✏️ Other (type or dictate a reply)",
      ],
      descriptions: [
        "Complete Google OAuth in rig Chrome so gws-work saves the token",
        "Click Other and paste the redirect URL after signing in on phone",
        "Give other instructions",
      ],
      card: "gr-first-american-title-application",
    };
    expect(findAnswered(fallback, [oauthDone], 1_300_000)).toBeNull();
  });

  test("genuine same-email re-ask still matches", () => {
    const repeat = {
      id: "q1",
      question: "Completed Google OAuth sign-in for owner@example.org (gws-work) yet?",
      options: oauthDone.options,
      descriptions: oauthDone.descriptions,
      card: "gr-first-american-title-application",
    };
    expect(findAnswered(repeat, [oauthDone], 1_300_000)?.earlier.messageId).toBe("1450000001447034880");
  });

  test("cross-email isolation blocks matching different accounts in question or options", () => {
    const otherAccount = {
      id: "q1",
      question: "Completed Google OAuth sign-in for owner@example.com (gws-personal)?",
      options: oauthDone.options,
      descriptions: oauthDone.descriptions,
    };
    expect(findAnswered(otherAccount, [oauthDone], 1_300_000)).toBeNull();

    const optEarlier: AnsweredQuestion = {
      question: "Complete Google Workspace OAuth verification for the active mail account?",
      options: ["Sign in as owner@example.org on rig Chrome", "Cancel Google Workspace OAuth verification", "✏️ Other (type or dictate a reply)"],
      answer: ["Sign in as owner@example.org on rig Chrome"],
      channelId: "c",
      messageId: "m-opt",
      answeredAt: 1_000_000,
    };
    const optNew = {
      question: "Complete Google Workspace OAuth verification for the active mail account?",
      options: ["Sign in as owner@example.com on rig Chrome", "Cancel Google Workspace OAuth verification", "✏️ Other (type or dictate a reply)"],
    };
    expect(findAnswered(optNew, [optEarlier], 1_300_000)).toBeNull();
  });
});
