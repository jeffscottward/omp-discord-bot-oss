import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AskQuestion } from "../../src/ask/ask.ts";
import { classifySet, type SetContext } from "../../src/ask/decider.ts";
import { turboHub } from "../../src/core/turbo-log.ts";
import { compare, readTrial, recordTrial, TRIAL_MS, trialFile, trialReport, type TrialRow } from "../../src/ask/routing-trial.ts";

// Card ask-routing-fewer-dev-questions (owner 2026-12-29): 3 days of record only, then the owner decides.
const OTHER = "✏️ Other (type or dictate a reply)";
const q = (question: string, options = ["Yes", "No"], extra: Partial<AskQuestion> = {}): AskQuestion => ({ id: "q", question, options: [...options, OTHER], multi: false, ...extra });
const run = (questions: AskQuestion[], ctx: SetContext = {}, escalated?: string) => compare({ questions, ctx, verdict: classifySet(questions, ctx), ...(escalated ? { escalated } : {}) });
const keep = (questions: AskQuestion[], ctx: SetContext = {}, escalated?: string) => {
  const r = run(questions, ctx, escalated);
  expect([questions[0]!.question, r.present[0]!.to, r.next[0]!.to, r.changes.length]).toEqual([questions[0]!.question, "owner", "owner", 0]);
};
const LOGIN = "How should I fix the Example Org login link emails?";

describe("one word is no security question", () => {
  test("the login email question would not be security", () => {
    for (const [options, extra] of [
      [["Yes", "No"], {}],
      [["Use the styled template", "Keep the plain text"], { recommended: 0 }],
      [["Send from the verified domain", "Test in Mailpit first"], { recommended: 0, descriptions: ["Change the Resend sender", "No quota used"] }],
    ] as const) {
      const ask = q(LOGIN, [...options], extra as Partial<AskQuestion>);
      const r = run([ask], { prose: "The login link emails go out in plain text." });
      expect(r.present[0]).toMatchObject({ to: "owner", gate: "security", hit: "login" });
      expect(r.next[0]!.to).not.toBe("owner");
      expect(r.changes).toEqual(["one-word-security"]);
    }
    expect(run([q(LOGIN)]).next[0]!.to).toBe("chief");
    expect(run([q("How do I fix the memory leak in the worker?")]).changes).toEqual(["one-word-security"]);
  });

  test("real past access questions stay with the owner", () => {
    for (const text of [
      "Did you revoke the old Financial Datasets key in its console?",
      "Rotate the GitHub token on the rig?",
      "Rotate the webhook URL?",
      "Rotate the database password on the main cluster now?",
      "Give the bot sudo for this unit?",
      "Completed Google OAuth sign-in for owner@example.org (gws-work)?",
      "Cannot open a secret-drop form from this isolated job sandbox (HTTP 403). How should we finish owner@example.org OAuth?",
      "GitHub CI email PDF: screenshots need your signed-in GitHub. Which route?",
      "🔐 The public Vertex repo has 18 links to your Discord server. What should happen?",
      "May the Knowledge chat send text from the 10 skipped trading KBs to Claude/Codex servers?",
      "PlanetScale check, databases 3 and 4 of 4 (example-org-os prod, darkfactory-staging): no saved connection string exists, and the saved service token has no access to example-org-os.",
      "Approve 4ujmy5f9? It applies the tested fix.",
      "Sign in to Claude for Boat?",
      "Commit the .env file?",
      "Make the repo public?",
      // The same word, but somebody gets access, or it is a hands-on step.
      "Send the client a login link?",
      "Send Maria a login link?",
      "Which Google login should the job use?",
      "Can you open the login page and enter the code?",
      "Disable the login page?",
      "Where should the job store the GitHub token?",
      // Review of 2026-12-30: each of these left the owner in the first version.
      "The GitHub token leaked in the CI log. What now?",
      "Should the admin page work without a password?",
      "Go without authentication for the internal page?",
      "Hardcode the database password?",
      "Extract the credentials from Chrome?",
      "Grab the session token from the browser?",
      "Look in the vault for the Stripe credentials?",
      "Should I ask Maria for the password?",
      "Continue with the Vercel login of Maria?",
      "OAuth scopes for Gmail: full mailbox or labels only?",
      "Extend the session token lifetime to 1 year?",
      "Weaken the login checks for admins?",
      "Log the password fields in plain text?",
      "Merge the PR with the secret in its history?",
      "Disable the login page after the bug fix?",
      "Send Maria a login link after the fix?",
      "Fix the script, then sign in again?",
      "Fix the login: which one is right?",
      "Upload the security report to Claude?",
      "Should the job send the login logs to Claude and fix the bug?",
      // Second review.
      "Drop the login page from the admin route in the code?",
      "Make the login page optional in the config?",
      "Send the login emails to everybody with the script now?",
      "Merge the PR although the security scan failed?",
      "Fix the login bug: accept any email address?",
      "Fix the login by copying the cookie from Chrome?",
      "Fix the webhook endpoint bug: accept unsigned calls?",
      "Fix the permission error with chmod 777?",
      "Fix the login bug: hide the second field?",
      "Fix the password form bug?",
      "Fix the API token test?",
      "Fix the bug in the credentials form?",
      "Fix the login page so that who has the code gets in?",
      "🔐 Fix the crash?",
    ]) for (const x of [q(text), q(text, undefined, { recommended: 0 })]) for (const ctx of [{}, { burst: true }]) keep([x], ctx);
  });

  test("an access step in an option, a description or the message keeps the menu", () => {
    keep([q("What about the GitHub token on the rig?", ["Rotate it", "Leave it"])]);
    keep([q("How should I fix the login page?", ["New layout", "Old layout"], { descriptions: ["Needs your password", ""] })]);
    keep([q(LOGIN)], { prose: "Then I rotate the API key." });
    keep([q(LOGIN, undefined, { gate: "security" })]);
    keep([q(LOGIN, undefined, { descriptions: ["Give the tenant a second address", ""] })]);
    keep([q("How do I fix the login?", ["Reset it", "Leave it"])]);
    keep([q("Rotate it now?", undefined, { recommended: 0 })], { prose: "The GitHub token is in a job log." });
    keep([q("Give it to Maria?")], { prose: "The Vercel login works." });
    keep([q("Share it with the tenant? Fix the page later.")], { prose: "The login page is ready." });
    keep([q(LOGIN)], { prose: "The page is ready. I invite Maria as admin." });
    for (const prose of ["I need your login to test it.", "Without your login I cannot test it.", "The sign-in has to come from you: tap Approve in the app."]) keep([q(LOGIN)], { prose });
    // The questions of one set are read together.
    keep([q(LOGIN), { ...q("Rotate it?"), id: "q2" }]);
    keep([q("Is the Vercel login page right after the fix?"), { ...q("Invite Maria as admin?"), id: "q2" }]);
  });
});

describe("Chief answers developer questions", () => {
  const dev = q("Which retry count for the parser script?", ["2", "5"]);
  test("a developer question that comes back would go to Chief", () => {
    const r = run([dev], { delegatedBefore: (x) => x.question === dev.question });
    expect(r.present[0]!.to).toBe("owner");
    expect(r.next[0]!.to).toBe("chief");
    expect(r.changes).toEqual(["chief-answers-dev"]);
    expect(run([dev], { burst: true }).changes).toEqual(["chief-answers-dev"]);
    expect(run([dev], {}, "auto_decide_repeat_loop").changes).toEqual(["chief-answers-dev"]);
  });
  test("no hard gate leaves the owner because the hourly limit hides it", () => {
    for (const text of ["Delete the production database branch?", "Arm the exec engine after the build?", "Rotate the API key in the repo config?", "Raise the loss limit in the config?", "Pay for the $20/month CI plan?", "Place the SPY order with the script?", "Merge the PR that edits AGENTS.md?"]) {
      keep([q(text)], { burst: true });
      keep([q(text)], { delegatedBefore: () => true });
    }
    keep([q("Run the script?", undefined, { gate: "money" })], { burst: true });
    keep([q("Merge the PR now?")], { burst: true, cardRisk: "orders" });
    keep([dev], { burst: true, prose: "Then I delete the old repo." });
    keep([dev, { ...q("Which of the two names?"), id: "q2" }], { burst: true });
    keep([dev, { ...q("Which price goes in the config?"), id: "q2" }], { burst: true });
  });
  test("the menu of a card gate has its own rules: nothing changes", () => {
    const gate = q("[fix-old-repo] Delete the old repo after the fix → This card names an owner gate. How should it go on?", ["Approve", "No"], { gate: "deletion" });
    for (const [ctx, escalated] of [[{ burst: true, cardGate: "fix-old-repo" }, undefined], [{ cardGate: "fix-old-repo" }, "auto_decide_repeat_loop"]] as const) keep([gate], ctx, escalated);
  });
  test("business, hands-on and unclear questions stay with the owner", () => {
    for (const text of ["Which price goes on the client page of the repo?", "Can you test the build on your iPhone?", "Which of the two names?", "Add Maria to the repo as maintainer?", "Email the 340 tenants with the script?", "Restart your laptop to load the new config?"]) keep([q(text)], { burst: true });
    // Also when the first rule would let it go.
    keep([q("Which text should the client see on the login page after the fix?")]);
    keep([q("How should I fix the login page?", ["Call the client and explain", "New price page"])]);
  });
  test("the off switch, an unread card and a dangerous card keep every question", () => {
    for (const ctx of [{ off: true }, { cardUnknown: true }, { cardRisk: "orders" }]) for (const x of [dev, q(LOGIN)]) keep([x], ctx);
  });
});

describe("agent behavior is about rules and prompts", () => {
  test("a bug fix in a tool would leave the harness gate", () => {
    for (const x of [
      q("🚨⚠️ Agent-behavior change: fix the crash in the mc-tabwatch script?", undefined, { recommended: 0 }),
      q("Fix the bug in the harness check that prints the date twice?", undefined, { gate: "harness" }),
      q("🚨⚠️ This PR can change how the agents work: it changes `kit/bin/mc-tabwatch`.\nWhat this card does: fix the crash on an empty pane list\nPick how to proceed:", ["Retry heal now", "Close PR as superseded"], { gate: "harness" }),
    ]) {
      const r = run([x], x.question.includes("What this card does") ? { prose: "- **Exact rule:** run cap 3 of 3" } : {});
      expect(r.present[0]).toMatchObject({ to: "owner", gate: "harness" });
      expect(r.next[0]!.to).not.toBe("owner");
      expect(r.changes).toEqual(["harness-scope"]);
    }
  });
  test("rules, prompts, skills, the decider, the review gate and guards stay with the owner", () => {
    for (const text of [
      "🚨⚠️ Agent-behavior change: how far should the Instagram stop go?",
      "Fix the typo in AGENTS.md?",
      "Fix the system prompt for Chief?",
      "🚨⚠️ Fix the bug in the auto-decider?",
      "🚨⚠️ This PR can change how the agents work: it changes `src/ask/decider.ts`. Fix the crash?",
      "🚨⚠️ This PR can change how the agents work: I could not read all of its changed files, so I treat it as a harness change. Fix the crash?",
      "🚨⚠️ Fix the review gate for old PRs?",
      "🚨⚠️ Fix the harness hook so that it allows pushes?",
      "Add a harness check for scraping",
      "Should we change the harness?",
      // Review of 2026-12-30: each of these left the owner in the first version.
      "🚨⚠️ Agent-behavior change: fix the router so that Chief answers developer questions?",
      "🚨⚠️ Fix the harness so that jobs merge without a review?",
      "🚨⚠️ Fix the harness hook so that jobs can push to main?",
      "🚨⚠️ Fix the PR guard so that it stops flagging kit files?",
      "🚨⚠️ Fix the PreToolUse hook so that it no longer denies pushes?",
      "🚨⚠️ Fix the bug: raise the job run cap from 3 to 10?",
      "🚨⚠️ Fix the model choice: use Opus for all jobs?",
      "🚨⚠️ Fix APPEND_SYSTEM.md?",
      ...["kit/bin/mc_pr_harness.py", "kit/bin/mc_gates.py", "src/ask/routing-trial.ts", "AGENTS.md"].map((f) => `🚨⚠️ This PR can change how the agents work: it changes \`${f}\`.\n🛡️ PR #1 hit the run cap.\nWhat this card does: fix the crash on an empty list\nPick how to proceed:`),
      "🚨⚠️ This PR can change how the agents work: it changes `kit/bin/mc-tabwatch`.\nWhat this card does: raise the limit after the crash\nPick how to proceed:",
      // Second review.
      "🚨⚠️ Fix the bug: skip the tests before a release?",
      "🚨⚠️ Fix the bug in the receipt check: accept tests as live proof?",
      "🚨⚠️ Fix the bug: workers start with full access?",
      "🚨⚠️ Fix the bug: set the thinking level to low?",
      "🚨⚠️ Fix the bug: the bot picks the first option by itself?",
      "🚨⚠️ Fix the bug: the font is blue?",
      "🚨⚠️ Fix the typo in the CLAUDE file?",
      ...["scripts/mc_receipt.py", "kit/bin/mc-autoclear", "src/ops/freeze.ts", "kit/context/base.txt"].map((f) => `🚨⚠️ This PR can change how the agents work: it changes \`${f}\`.\nWhat this card does: fix the crash on an empty list\nPick how to proceed:`),
    ]) for (const ctx of [{}, { burst: true }]) keep([q(text)], ctx);
    for (const note of ["The PR also relaxes the review gate for small changes.", "It lets jobs merge alone.", "It also changes the skill text."])
      keep([q("🚨⚠️ This PR can change how the agents work: it changes `kit/bin/mc-tabwatch`.\nWhat this card does: fix the crash on an empty pane list\nPick how to proceed:", undefined, { gate: "harness" })], { prose: `- **Exact rule:** run cap 3 of 3\n- **Full card note:**\n${note}` });
    keep([q("🚨⚠️ Fix the crash in the tick script?", undefined, { gate: "money" })]);
    keep([q("🚨⚠️ This PR can change how the agents work: it changes `kit/bin/mc-tabwatch`.\nWhat this card does: fix the crash\nPick how to proceed:", undefined, { gate: "harness" })], { prose: "It also edits AGENTS.md." });
    keep([q("🚨⚠️ Fix the crash in the tick script?"), { ...q("Change the harness?"), id: "q2" }]);
    keep([q("🚨⚠️ Fix the crash in the tick script?", ["Yes", "Relax the check"])]);
    keep([q("🚨⚠️ Fix the crash in the tick script?")], { prose: "It also changes the skill text." });
  });
});

test("money, orders, arming, risk, deletion, a production migration and cost stay with the owner, also beside a released word", () => {
  for (const text of [
    "Arm the Vertex exec engine for tomorrow's open?",
    "Place the SPY debit spread order now?",
    "Raise the premium cap to 8% NLV?",
    "Wire funds to the savings account?",
    "Delete the old darkfactory repo?",
    "Drop the users table?",
    "Run migration 0038 on production?",
    "Switch to the paid OpenRouter tier ($20/month)?",
    "XYZ 55/60C Nov 6 (copy trading -93.5%, worth $0.11): what do we do?",
  ]) {
    keep([q(text)]);
    keep([q(`Fix the login page bug. ${text}`)]);
    keep([q(`🚨⚠️ Fix the crash in the tick script. ${text}`)]);
    keep([q(LOGIN), { ...q(text), id: "q2" }]);
  }
  const owned = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/dev-detail.json"), "utf8")).ownerQuestion as string[];
  expect(owned.length).toBeGreaterThan(100);
  const left = owned.filter((text) => {
    const r = run([q(text)]);
    return r.present[0]!.to === "owner" && r.next[0]!.to !== "owner";
  });
  expect(left).toEqual(["Secret trading text?"].filter((x) => owned.includes(x)));
});

describe("record only", () => {
  const ctx: SetContext = { prose: "The emails go out in plain text." };
  const io = { channelId: "c1", card: "k1", redact: (s: string) => s.replaceAll("sk-123", "[key]"), log: () => {} };

  test("the live verdict, the questions and the context are the same with and without the record", () => {
    const dir = mkdtempSync(join(tmpdir(), "trial-"));
    const sets = [[q(LOGIN)], [q("Rebase on main?", undefined, { recommended: 0 })], [q("🚨⚠️ Fix the crash in the tick script?", undefined, { gate: "harness" })], [q("Rotate the GitHub token?"), q("Which layout?")]];
    for (const questions of sets) {
      const before = structuredClone(questions);
      const verdict = classifySet(questions, ctx);
      const said = structuredClone(verdict);
      expect(recordTrial(dir, { questions, ctx, verdict }, io)).toBeUndefined(); // nothing for a caller to act on
      expect(verdict).toEqual(said);
      expect(questions).toEqual(before);
      expect(classifySet(questions, ctx)).toEqual(said);
    }
    expect(readTrial(dir)).toHaveLength(5); // one row per question
    // A question that the owner does not get today is written down as it is.
    expect(readTrial(dir)[1]).toMatchObject({ present: { to: "auto" }, next: { to: "auto" }, changes: [] });
  });

  test("it sends no live log event and does not touch the repeat counters", () => {
    const questions = [q(LOGIN)];
    const verdict = classifySet(questions, ctx);
    const live: unknown[] = [];
    const stop = turboHub.subscribe((e) => void live.push(e));
    const touched = () => { throw new Error("the trial used a live counter"); };
    const said: string[] = [];
    const dir = mkdtempSync(join(tmpdir(), "trial-"));
    const guarded: SetContext = { ...ctx, hub: turboHub, autoPickRepeatCount: touched, repeatTracker: new Proxy({}, { get: touched }) as SetContext["repeatTracker"] };
    recordTrial(dir, { questions, ctx: guarded, verdict }, { ...io, log: (s) => said.push(s) });
    stop();
    expect(live).toEqual([]);
    expect(said).toEqual([]);
    expect(readTrial(dir)).toHaveLength(1);
  });

  test("main.ts calls it as a statement and uses nothing of it", () => {
    const main = readFileSync(join(import.meta.dir, "../../src/main.ts"), "utf8");
    const calls = main.split("\n").filter((l) => /recordTrial|routing-trial|trialResults|trialRows/.test(l) && !l.startsWith("import "));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^ {2}recordTrial\(STATE_DIR, /);
    // The row holds what happened: the call stands behind the live verdict and the repeat guard.
    expect(main.indexOf("recordTrial(STATE_DIR")).toBeGreaterThan(main.indexOf('c.evalRes.action === "escalate_owner"'));
  });

  test("a failed write is a log line, no error", () => {
    const dir = mkdtempSync(join(tmpdir(), "trial-"));
    mkdirSync(trialFile(dir));
    const said: string[] = [];
    recordTrial(dir, { questions: [q(LOGIN)], ctx, verdict: classifySet([q(LOGIN)], ctx) }, { ...io, log: (s) => said.push(s) });
    expect(said[0]).toContain("not recorded");
  });

  test("a row has both results and the rule, no secret, and only the owner can read the file", () => {
    const dir = mkdtempSync(join(tmpdir(), "trial-"));
    const questions = [q(`${LOGIN} sk-123`)];
    recordTrial(dir, { questions, ctx, verdict: classifySet(questions, ctx) }, { ...io, at: 5 });
    expect(readTrial(dir)).toEqual([expect.objectContaining({ at: 5, card: "k1", channelId: "c1", question: `${LOGIN} [key]`, present: expect.objectContaining({ to: "owner", gate: "security" }), next: expect.objectContaining({ to: "chief" }), changes: ["one-word-security"], leavesGate: { gate: "security", hit: "login", near: "How should I fix the Example Org login link emails? [key] Yes No" } })]);
    expect(readFileSync(trialFile(dir), "utf8")).not.toMatch(/sk.?123/);
    const sent = [q("May I send sk-123 to Claude?", ["Yes, sk-123", "No"])];
    recordTrial(dir, { questions: sent, ctx: {}, verdict: classifySet(sent) }, io);
    // The message is cut to its end: the cut must not leave half a key.
    const cut = `Key sk-123 is old. The login page is ready. ${"Fine. ".repeat(100)}`;
    const half = { questions: [q("Which layout for the component?")], ctx: { prose: cut.slice(0, 600 + "Key s".length) } };
    recordTrial(dir, { ...half, verdict: classifySet(half.questions, half.ctx) }, { ...io, redact: (s) => s.replaceAll("sk-123", "[key]") });
    expect(readTrial(dir).at(-1)!.leavesGate!.near).toContain("[key] is old. The login page");
    expect(readFileSync(trialFile(dir), "utf8")).not.toContain("k-123");
    expect(readTrial(dir)).toHaveLength(3);
    expect(readFileSync(trialFile(dir), "utf8")).not.toMatch(/sk.?123/);
    expect(statSync(trialFile(dir)).mode & 0o777).toBe(0o600);
  });
});

test("the report counts each question once and lists each one that leaves a hard gate", () => {
  const at = 1_800_000_000_000;
  const row = (questions: AskQuestion[], ctx: SetContext, t: number): TrialRow[] => {
    const dir = mkdtempSync(join(tmpdir(), "trial-"));
    recordTrial(dir, { questions, ctx, verdict: classifySet(questions, ctx) }, { channelId: "c1", redact: (s) => s, log: () => {}, at: t });
    return readTrial(dir);
  };
  const rows = [
    ...row([q(LOGIN)], {}, at),
    ...row([q(LOGIN)], {}, at + 1000),
    ...row([q("Which retry count for the parser script?")], { burst: true }, at + 2000),
    ...row([q("Rotate the GitHub token?")], {}, at + 3000),
    ...row([q("Rebase on main?", undefined, { recommended: 0 })], {}, at + 4000),
  ];
  const text = trialReport(rows, at + TRIAL_MS, "g1");
  expect(text).not.toContain("NOT COMPLETE");
  for (const line of ["Questions counted: 4 (5 rows)", "Reach the owner today: 3", "Would no longer reach the owner: 2", "one-word-security: 1 (as the only new rule: 1)", "chief-answers-dev: 1", "harness-scope: 0", "no hard gate (each text is one case): 1", "Which retry count for the parser script?", "Would leave a hard gate (each text of a question is one case): 1", `[security: "login" in "${LOGIN} Yes No"] ${LOGIN} (Yes / No) -> chief (one-word-security) https://discord.com/channels/g1/c1`]) expect(text).toContain(line);
  expect(trialReport(rows, at + TRIAL_MS - 1, "g1")).toContain("NOT COMPLETE");
  // A later row of the same question hides no case that leaves a hard gate; another card is another question.
  const twice = [...row([q(LOGIN)], {}, at), ...row([q(LOGIN)], { prose: "Then I rotate the API key." }, at + 5000)];
  expect(trialReport(twice, at + TRIAL_MS, "g1")).toContain("Would leave a hard gate (each text of a question is one case): 1");
  expect(trialReport([twice[0]!, { ...twice[0]!, card: "k2" }], at + TRIAL_MS, "g1")).toContain("Questions counted: 2 (2 rows)");
  expect(trialReport(twice, at + TRIAL_MS, "g1")).toContain("CHECK: did the recorder run");
  // Two forms of one question are one question, but each one that leaves a gate is in the list.
  const forms = trialReport([...row([q("How should I fix it?", ["New login page layout", "Keep it"])], {}, at), ...row([q("How should I fix it?", ["New sign-in button layout", "Keep it"])], {}, at + 1)], at + TRIAL_MS, "g1");
  expect(forms).toContain("Questions counted: 1 (2 rows)");
  expect(forms).toContain("Would leave a hard gate (each text of a question is one case): 2");
  // The same short question with three messages is three cases, and a later row that stays does not lower the numbers.
  const asks3 = ["I turned off the login check to get the build green.", "The security scan is red on main.", "The login page has a wrong margin."].flatMap((prose, i) => row([q("Fix it now?")], { prose }, at + i));
  expect(asks3.every((r) => r.leavesGate)).toBe(true);
  expect(trialReport(asks3, at + TRIAL_MS, "g1")).toContain("Would leave a hard gate (each text of a question is one case): 3");
  // The same text without the harness mark, or beside another question, does not take the gate away from the list.
  const typo = "Fix the typo in the parser script?";
  const marked = [...row([q(typo, undefined, { gate: "harness" })], {}, at), ...row([q(typo)], { burst: true }, at + 1)];
  expect(marked.map((r) => [r.next.to, !!r.leavesGate])).toEqual([["chief", true], ["chief", false]]);
  expect(marked[0]!.text).toBe(marked[1]!.text);
  expect(trialReport(marked, at + TRIAL_MS, "g1")).toContain("Would leave a hard gate (each text of a question is one case): 1");
  const long = "Some words about the work. ".repeat(20);
  const same = [`${long}Fix the login page layout?`, `${long}Fix the login form layout?`].flatMap((t, i) => row([q(t)], {}, at + i));
  expect(trialReport(same, at + TRIAL_MS, "g1")).toContain("Would leave a hard gate (each text of a question is one case): 2");
  expect(trialReport(twice, at + TRIAL_MS, "g1")).toContain("Would no longer reach the owner: 1");
  // A rule that would do it alone is counted, also when the three together keep the question.
  const business = row([q("Which text should the client see on the login page after the fix?")], {}, at);
  expect(business[0]).toMatchObject({ next: { to: "owner" }, changes: [], alone: ["one-word-security"] });
  expect(trialReport(business, at, "g1")).toContain("one-word-security: 0 (as the only new rule: 1)");
  expect(trialReport(row([q(LOGIN)], { off: true }, at), at, "g1")).toContain("auto-decider was off, so no rule could count: 1");
  // In a set only the question with the gate word counts as one that leaves the gate; a word in the message text counts too.
  expect(row([q(LOGIN), { ...q("Which color for the button component?"), id: "q2" }], {}, at).map((r) => !!r.leavesGate)).toEqual([true, false]);
  expect(row([q("Which layout for the component?")], { prose: "The login page is ready." }, at)[0]!.leavesGate).toEqual({ gate: "security", hit: "login", near: "The login page is ready." });
  expect(trialReport([], at, "g1")).toContain("wrote nothing");
});

test("a line that is no row is skipped", () => {
  const dir = mkdtempSync(join(tmpdir(), "trial-"));
  writeFileSync(trialFile(dir), 'null\n{"at":\n5\n');
  expect(readTrial(dir)).toEqual([]);
});

test("a set of more than 20,000 characters stays with the owner", () => {
  const code = Array.from({ length: 5 }, (_, i) => ({ ...q("fix code ".repeat(800)), id: `q${i}` }));
  keep(code, { burst: true });
  expect(run(code.slice(0, 1), { burst: true }).next[0]!.to).toBe("chief");
  // The message counts in full: the live gates read all of it.
  expect(run(code.slice(0, 1), { burst: true, prose: "Fine. ".repeat(1000) }).next[0]!.to).toBe("chief");
  keep(code.slice(0, 1), { burst: true, prose: "Fine. ".repeat(3000) });
});

test("a very long question is read fast, also when every word in it could leave the gate", () => {
  const long = (question: string): AskQuestion => q(question, Array(24).fill("New login page layout ".repeat(27)), { descriptions: Array(24).fill("Fix the login page ".repeat(30)) });
  const dir = mkdtempSync(join(tmpdir(), "trial-"));
  const cases: [AskQuestion[], string?][] = [
    // Just below the limit of 20,000 characters, so that the rules read all of it.
    ...["login ", "your a ", "send the ", "🚨⚠️ fix ", " \n", "fix-"].map((part): [AskQuestion[]] => [[q(part.repeat(20_000).slice(0, 19_500))]]),
    [[q(`fix ${"login page ".repeat(700)}`)]],
    [Array(5).fill(q(`fix ${"login page ".repeat(700)}`))],
    [Array(5).fill(long(`fix ${"login page ".repeat(700)}`))],
    [[long("Fix the login page?")]],
    [[q(LOGIN)], "\n ".repeat(30_000)],
  ];
  for (const [questions, prose] of cases) for (const burst of [false, true]) {
    const ctx: SetContext = { burst, ...(prose ? { prose } : {}) };
    const verdict = classifySet(questions, ctx);
    const t0 = performance.now();
    recordTrial(dir, { questions, ctx, verdict }, { channelId: "c1", redact: (s) => s, log: (s) => { throw new Error(s); } });
    expect(performance.now() - t0).toBeLessThan(2000);
  }
});
