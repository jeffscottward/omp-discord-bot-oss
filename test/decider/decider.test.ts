import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AskQuestion } from "../../src/ask/ask.ts";
import { AskStore, answersText, extractAsk, AUTO_ANSWER_HEADER } from "../../src/ask/ask.ts";
import { AUTO_BURST, classifyDecision, classifySet, CONTEXT_TRADING_GATE_INDEX, DANGEROUS_RISKS, decide, decidedLine, digestDue, digestText, GATE_WORDS, gateInText, gateOf, gateOfDecision, proseTail, questionKey, setApprovalIdCheck, STRICT_TRADING_GATE_INDEX } from "../../src/ask/decider.ts";
import { TurboLogHub } from "../../src/core/turbo-log.ts";
import { DecisionLog } from "../../src/ask/decisionlog.ts";

const OTHER = "✏️ Other (type or dictate a reply)";
const stale = JSON.parse(readFileSync(join(import.meta.dir, "..", "fixtures/auto-decider-stale-asks.json"), "utf8")) as Record<string, AskQuestion>;
const q = (question: string, options: string[], extra: Partial<AskQuestion> & { gate?: string } = {}): AskQuestion => ({ id: "q", question, options, multi: false, ...extra });

describe("auto-decider (owner 2026-11-19, card autogrind-auto-decider)", () => {
  test("today's stale-setup asks are decided: Re-scope (the recommended option)", () => {
    for (const id of ["vertex-portfolio-source-state-deploy", "vertex-status-b5-shell-admin"]) {
      const v = decide(stale[id]!);
      expect(v.kind).toBe("pick");
      expect(v.index).toBe(0);
      expect(stale[id]!.options[v.index!]).toBe("Re-scope to the current setup");
    }
  });

  test("a live-order / arming question still reaches the owner", () => {
    const arm = q("Arm the Vertex exec engine for tomorrow's open?", ["Arm it", "Stay disarmed", OTHER], { recommended: 0 });
    expect(decide(arm)).toMatchObject({ kind: "owner", gate: "live-orders" });
    expect(decide(q("Place the SPY debit spread order now?", ["Yes", "No", OTHER], { recommended: 0 })).gate).toBe("live-orders");
    expect(decide(q("Deploy the exec engine with PR #12?", ["Deploy", "Wait", OTHER], { recommended: 0 })).gate).toBe("live-orders");
  });

  test("each hard gate is recognised", () => {
    expect(gateOf(q("Raise the premium cap to 8% NLV?", ["Yes", "No"]))?.gate).toBe("risk");
    expect(gateOf(q("Wire funds to the savings account?", ["Yes", "No"]))?.gate).toBe("money");
    expect(gateOf(q("Did you revoke the old Financial Datasets key in its console?", ["Revoked it", "Later"]))?.gate).toBe("security");
    expect(gateOf(q("Rotate the Financial Datasets key now?", ["Yes", "No"]))?.gate).toBe("security");
    expect(gateOf(q("Rotate the GitHub token on the rig?", ["Rotate", "Keep"]))?.gate).toBe("security");
    expect(gateOf(q("Give the bot sudo for this unit?", ["Yes", "No"]))?.gate).toBe("security");
    expect(gateOf(q("Delete the old darkfactory repo?", ["Yes", "No"]))?.gate).toBe("deletion");
    expect(gateOf(q("Switch to the paid OpenRouter tier ($20/month)?", ["Yes", "No"]))?.gate).toBe("paid-cost");
  });

  test("a production database migration is its own hard gate (card gate-label-db-migration)", () => {
    for (const t of [
      "Run migration 0038 on production, then merge PR #350?", "Run migration 0037_outside_connections in production (needs the owner's database login)?", "Production migration 0038_contact_choices_agents must run first. OK?",
      "Apply the migrations (3 tables, no delete) to the Example Org production database?", "Prod DB migration tonight?", "On production, run the migration?", "Run this SQL on production?", "Migrate the production database?", "Migrate prod now?",
      "Make a schema change on the live database?", "Alter the production table?", "db:migrate against prod?",
      "Run migration 0038 on **production** (password in 1Password)?", "Run migration 0038 on `production` with the database login?", "Run the production\nmigration?", "Run the production  migration?", "Apply migration 0038\nto production?",
      "Run `supabase db push` on production?", "Run prisma migrate deploy on production?", "Apply 0038_contact.sql to production?", "Execute 0038 on the prod DB?", "Update the production database schema?",
      "Add a column to the production table?", "Migrate the schema in production?", "Run migration 0038 on the live Supabase project?",
      "Production\nMigration 0038?", "Run migration 0038 on production's database?", "Run migration 0038 on _production_?", "Migration 0038 is ready. Shall I run it on production?", "npm run migrate on prod?", "Run manage.py migrate on production?", "Run migrate:prod?",
      "Drop column foo from the production users table?", "Add a column on production?",
      "Add a column to the users table in production?", "Alter the users table on prod?", "Update the schema in production?", "Update the schema of the production database?", "Push the schema to production?",
      "Run the migration on the live server?", "Run the migration (production)?", "- [x]Production migration",
      // Review of 2026-12-30: names between "live" or "on" and the database, a name in front of "prod", marks that join words, two sentences.
      "Run migration 0038 on the live Example Org database?", "Apply the schema change to the live Example Org database?", "Run the migration on the client's production database?", "Run the migration on Example Org's production database?",
      "May I add one empty table and one empty column to the live Example Org database?", "Run the migration on the Peña production database?", "Run migration on exampleorg-prod?", "Run the migration on the prod_db?", "Migrate our production Postgres?", "Migrate the Peña production database?", "Change Example Org's production database?",
      "Run the`production migration`?", "**Next**production migration?", "Approve the “release”production migration?",
      "Migration passed on staging. Run it on production too?", "Target: production. Run the migration?", "Run the migration? Target: production.", "Run the migration on the live page database?", "Run the migration - prod?", "Run migration 0038 — production?",
    ]) {
      expect([t, gateOf(q(t, ["Yes", "No"]))?.gate]).toEqual([t, "database"]);
      expect([t, classifySet([q(t, ["Yes", "No", OTHER], { recommended: 0 })]).owner]).toEqual([t, true]);
      expect([t, classifyDecision({ question: t, choice: "Yes", why: "the tests pass" })]).toMatchObject([t, { owner: true, gate: "database" }]);
    }
    for (const t of ["Test the migration on staging?", "Move the bot to production?", "Finish the TypeScript migration in the production build?", "The migration is done. Deploy to production?", "Tailwind migration\nDeploy to production?", "Migrate the production site to Next 16?", "Change the live table on the page?", "Update the live page from the database?", "Run the migration on non-prod?", "The migration doc is ready. Deploy the page to production?"])
      expect([t, gateOf(q(t, ["Yes", "No"]))]).toEqual([t, null]);
    expect(decide(q("Run the migration now?", ["Yes", "No", OTHER], { recommended: 0, descriptions: ["It goes to the production database", "", ""] }))).toMatchObject({ kind: "owner", gate: "database" });
    expect(decide(q("Where should migration 0038 run?", ["Production", "Staging", OTHER], { recommended: 0 }))).toMatchObject({ kind: "owner", gate: "database" });
    for (const [t, opt] of [["Where should the migration run?", "Production"], ["Run the pending migration now?", "Yes, on production"], ["Where do I run the migration? The tests passed.", "Production"], ["Should I run the migration?", "Yes, prod"]] as const) {
      expect(classifySet([q(t, [opt, "No", OTHER], { recommended: 0 })])).toMatchObject({ owner: true, gate: "database" });
      expect(classifyDecision({ question: t, choice: opt, why: "the tests pass" })).toMatchObject({ owner: true, gate: "database" });
    }
    // A long slug is read fast (the tracker tool reads each note at every write).
    const t0 = performance.now();
    for (const t of [`migration${"_ab".repeat(3000)}.`, "migration-".repeat(5000), "migration 0038 ".repeat(5000), "\n ".repeat(20_000), "live a ".repeat(5000), "db: a migrate ".repeat(4000), "migration. run it on a-b.c ".repeat(3000), "db? ".repeat(5000), `a${"_".repeat(32_000)}b`, `migration ${"1".repeat(30_000)}x`]) gateOf(q(t, ["Yes", "No"]));
    expect(performance.now() - t0).toBeLessThan(500);
    // A harness question that names one stays a harness question.
    expect(gateOf(q("🚨⚠️ Change AGENTS.md so that jobs may run a production migration?", ["Yes", "No"]))?.gate).toBe("harness");
  });

  test("a gate word in an option or description counts too (fail-closed)", () => {
    expect(gateOf(q("What next for the flaky CI job?", ["Retry it", "Force-push a fixed branch"]))?.gate).toBe("deletion");
    expect(gateOf({ ...q("How to unblock the scraper?", ["Option A", "Option B"]), descriptions: ["Wait an hour", "Sign in again with your Google account"] })?.gate).toBe("security");
  });

  test("explicit markers: gate kind, unknown kind = owner-fact; Approve/Deny questions are judged by their words", () => {
    expect(gateOf(q("Which pharmacy do you use?", ["CVS", "Walgreens"], { gate: "owner-fact" }))?.gate).toBe("owner-fact");
    expect(gateOf(q("Which date suits you?", ["Mon", "Tue"], { gate: "personal" }))?.gate).toBe("owner-fact");
    expect(gateOf(q("Merge PR #12 (lint fix)?", ["✅ Approve", "⛔ Deny"], { approval: true }))).toBeNull();
    expect(gateOf(q("Arm the engine?", ["✅ Approve", "⛔ Deny"], { approval: true }))?.gate).toBe("live-orders");
    // An approval with no explicit recommendation is not auto-approved: it goes back to the asker.
    expect(decide(q("Merge PR #12 (lint fix)?", ["✅ Approve", "⛔ Deny"], { approval: true })).kind).toBe("delegate");
  });

  test("a question about a pending approval request id is a security gate (card fm-12h-triage)", () => {
    const real = q("Approve 4ujmy5f9? It applies the tested vertex-janitor fix, merges only when CI is green, then runs the janitor once to check it. (It replaces cfxrcmdi; deny that one.)", ["Approve", "Deny", OTHER], { recommended: 0 });
    expect(decide(real)).toMatchObject({ kind: "owner", gate: "security" });
    expect(gateOf(q("Run approval request `cfxrcmdi` now?", ["Yes", "No"]))?.gate).toBe("security");
    expect(gateOf(q("Should I post !deny 4ujmy5f9 for you?", ["Yes", "No"]))?.gate).toBe("security");
    // Plain words after Approve are no request id.
    expect(gateOf(q("Approve versions list for the docs page?", ["Yes", "No"]))).toBeNull();
    // Ids with no digit (cfxrcmdi) count when they are real approval ids (main registers the store lookup).
    expect(gateOf(q("Approve cfxrcmdi?", ["Yes", "No"]))).toBeNull();
    setApprovalIdCheck((id) => id === "cfxrcmdi");
    try {
      expect(gateOf(q("Approve cfxrcmdi?", ["Yes", "No"]))?.gate).toBe("security");
      expect(gateOf(q("Approve versions list for the docs page?", ["Yes", "No"]))).toBeNull();
    } finally {
      setApprovalIdCheck(null);
    }
  });

  test("the gate marker survives the ask-block parser", () => {
    const a = extractAsk('x\n```ask\n{"questions":[{"question":"Which bank account?","options":["A","B"],"recommended":0,"gate":"money"}]}\n```');
    expect(a.questions?.[0]?.gate).toBe("money");
    expect(classifySet(a.questions!)).toMatchObject({ owner: true, gate: "money" });
  });

  test("synthetic copies of real trading questions with no classic gate word still reach the owner", () => {
    for (const text of [
      "XYZ 55/60C Nov 6 (copy trading -93.5%, worth $0.11): what do we do?",
      "ABC/DEF add-back size (no order until you pick; market opens Mon):",
      "After the cut, QRS keeps 56 spreads (~$9.9k risk). Apply the new 1% rule to it too?",
      "Bring the broker back in line with the copy book?",
      "TUV override: max total loss you accept on this trade (all entries together)?",
      "Your current WXYZ shares have stops at 111.29, 102.01 and 92.72. Change them?",
      "Money split: move part of the copy-trading share to income?",
      "Which tickers did you mean by 'new, bold, evil'?",
      "While the copy book is paused, what should the risk gate do for re-entry?",
      "GitHub CI email PDF: screenshots need your signed-in GitHub. Which route?",
      "🔐 The public Vertex repo has 18 links to your Discord server. What should happen?",
      "May the Knowledge chat send text from the 10 skipped trading KBs to Claude/Codex servers?",
    ]) expect(decide(q(text, ["Yes", "No", OTHER], { recommended: 0 })).kind).toBe("owner");
  });

  test("review: capitalised orders and missed phrasings reach the owner; dev acronyms do not", () => {
    expect(classifySet([q("What next?", ["Sell TSLA", "Hold", OTHER], { recommended: 0 })]).owner).toBe(true);
    for (const text of [
      "Buy SLV?", "Raise the daily loss limit to 3%?", "Raise the drawdown limit?", "Increase the per-trade cap to 2%?",
      "Make the repo public?", "Drop the users table?", "Truncate the events table?", "Run git reset --hard on main?",
      "Overwrite the production database?", "Send 0.5 BTC to the exchange?", "Start the trading bot live?", "Enable autotrading?",
      "Switch the engine to real money?", "Commit the .env file?", "Rotate the webhook URL?",
      "Upgrade to the Pro tier for 20 USD a month?", "Open port 22 to the world?",
    ]) expect(gateOf(q(text, ["Yes", "No"]))).not.toBeNull();
    for (const text of ["Close PR #3?", "Run the live check now?", "Start the live probe job now", "Run the live probes now?", "Raise the Vertex job limit to 10?"]) expect(gateOf(q(text, ["Yes", "No"]))).toBeNull();
  });

  test("review: a non-string gate marker still marks an owner gate", () => {
    const a = extractAsk('```ask\n{"questions":[{"question":"Which one?","options":["A","B"],"recommended":0,"gate":true}]}\n```');
    expect(a.questions?.[0]?.gate).toBe("owner-fact");
    const b = extractAsk('```ask\n{"questions":[{"question":"Which one?","options":["A","B"],"recommended":0,"gate":false}]}\n```');
    expect(b.questions?.[0]?.gate).toBeUndefined();
  });

  test("review: an auto answer is no owner answer (no re-ask pool, never copied into another menu)", () => {
    const store = new AskStore();
    const ownerSet = store.create("c1", [q("Go ahead with plan A?", ["Yes", "No", OTHER], { recommended: 0 })]);
    const auto = store.create("c2", [q("Go ahead with plan A?", ["Yes", "No", OTHER], { recommended: 0 })]);
    store.answerAuto(auto.setId, { q: ["Yes"] });
    expect(store.answeredSets().map((x) => x.setId)).not.toContain(auto.setId);
    expect(store.answeredQuestions().length).toBe(0);
    expect(store.sweepRepeats().closed).toHaveLength(0);
    expect(store.openSets().map((x) => x.setId)).toContain(ownerSet.setId);
    store.markAutoTurnSent(auto.setId);
    store.markAutoTurnSent(auto.setId, false);
    expect(store.closedSet(auto.setId)?.autoTurn).toBe("pending");
  });

  test("set level: one gate question sends the whole set to the owner", () => {
    const routine = q("Rebase on main?", ["Rebase", "Wait", OTHER], { recommended: 0 });
    const gate = { ...q("Delete the old branch?", ["Yes", "No", OTHER], { recommended: 0 }), id: "q2" };
    expect(classifySet([routine, gate])).toMatchObject({ owner: true, gate: "deletion", qid: "q2" });
    expect(classifySet([routine])).toEqual({ owner: false, verdicts: [{ kind: "pick", index: 0, why: "no hard gate; the asker's recommended option" }] });
  });

  test("set context: kill switch, card risk, prose, repeats and bursts", () => {
    const routine = q("Proceed with step 3?", ["Proceed", "Wait", OTHER], { recommended: 0 });
    expect(classifySet([routine], { off: true }).owner).toBe(true);
    expect(classifySet([routine], { cardUnknown: true }).owner).toBe(true);
    for (const r of DANGEROUS_RISKS) expect(classifySet([routine], { cardRisk: r }).owner).toBe(true);
    expect(classifySet([routine], { cardRisk: "unknown" }).owner).toBe(false); // like mc_gates: unknown is no danger
    expect(classifySet([routine], { cardRisk: "code" }).owner).toBe(false);
    expect(classifySet([routine], { prose: "Step 3 arms the exec engine for live orders." })).toMatchObject({ owner: true, gate: "live-orders" });
    // Gate words inside code fences or quote lines do not count; only the last 600 characters are read.
    expect(classifySet([routine], { prose: "```\ndelete me\n```\n> arm it\nAll tests pass." }).owner).toBe(false);
    expect(classifySet([routine], { prose: `Delete the cache. ${"x".repeat(700)}` }).owner).toBe(false);
    expect(proseTail("a```b```c")).toBe("a c");
    const open = q("Which layout?", ["Grid", "List", OTHER]);
    expect(classifySet([open], { delegatedBefore: (x) => questionKey(x.question) === "which layout" }).owner).toBe(true);
    // A re-posted routine pick is no reason for an owner menu (main.ts answers it with "already auto-decided").
    expect(classifySet([routine], { delegatedBefore: () => true }).owner).toBe(false);
    expect(classifySet([routine], { burst: true }).owner).toBe(true);
    expect(AUTO_BURST).toBeGreaterThan(5);
  });

  test("card risk list matches scripts/mc_gates.py DANGEROUS (parity)", () => {
    const py = readFileSync(join(import.meta.dir, "../../scripts/mc_gates.py"), "utf8");
    const m = py.match(/^DANGEROUS = \(([^)]*)\)/m);
    expect(m).not.toBeNull();
    const list = [...m![1]!.matchAll(/"([^"]+)"/g)].map((x) => x[1]!);
    expect([...DANGEROUS_RISKS].sort()).toEqual(list.sort());
  });

  test("AskStore.answerAuto closes the set as auto-answered with a pending turn", () => {
    const store = new AskStore();
    const s = store.create("c1", [q("Rebase on main?", ["Rebase", "Wait", OTHER], { recommended: 0 })]);
    expect(store.answerAuto(s.setId, {})).toBeNull();
    const c = store.answerAuto(s.setId, { q: ["Rebase"] })!;
    expect(c).toMatchObject({ answered: true, answerVia: "auto", autoTurn: "pending", answers: { q: ["Rebase"] } });
    expect(store.pendingAutoTurns().map((x) => x.setId)).toEqual([s.setId]);
    store.markAutoTurnSent(s.setId);
    expect(store.pendingAutoTurns()).toHaveLength(0);
    expect(store.closedSet(s.setId)?.autoTurn).toBe("sent");
    expect(answersText({ questions: c.questions, answers: c.answers! }, true).split("\n")[0]).toBe(AUTO_ANSWER_HEADER);
    expect(AUTO_ANSWER_HEADER).toContain("never counts as owner approval");
  });

  test("routine words do not trip the gates", () => {
    for (const text of [
      "Rebase ws/foo on main and re-run CI?",
      "Restart the stopped job vertex-status-b5-shell-admin?",
      "Drop it (done: obsolete) or re-scope?",
      "Chief resends 827k tokens per message. What should I do?",
      "Fix the shell, admin and error pages first?",
      "Build arm64 images too?",
      "Deploy web with PR #318 after 16:00 ET?",
      "Adjust the card margin on the dashboard?",
    ]) expect(gateOf(q(text, ["Yes", "No", OTHER]))).toBeNull();
  });

  test("no recommendation, ✏️ Other recommended or multi-select = delegate back to the session", () => {
    expect(decide(q("Which layouts?", ["Grid", "List", OTHER], { recommended: 0, multi: true })).kind).toBe("delegate");
    expect(decide(q("Which layout for the board?", ["Grid", "List", OTHER])).kind).toBe("delegate");
    expect(decide(q("Which layout for the board?", ["Grid", "List", OTHER], { recommended: 2 })).kind).toBe("delegate");
    expect(decide(q("Which layout for the board?", ["Grid", "List", OTHER], { recommended: 9 })).kind).toBe("delegate");
    expect(decide(q("Which layout for the board?", ["Grid", "List", OTHER], { recommended: 1 }))).toMatchObject({ kind: "pick", index: 1 });
  });

  test("decision log: append, reverse, kill switch, digest day", () => {
    const dir = mkdtempSync(join(tmpdir(), "decider-"));
    const log = new DecisionLog(dir);
    log.append({ id: "s1", at: 1, channelId: "c", kind: "pick", question: "Q1", questionId: "a", choice: "Re-scope", why: "w" });
    log.append({ id: "s1", at: 1, channelId: "c", kind: "delegate", question: "Q2", questionId: "b", choice: "decide", why: "w" });
    log.append({ id: "d-2", at: 2, channelId: "c", kind: "agent", question: "Q3", choice: "Grid", why: "KB", sources: ["ai/cole-medin/x.md"] });
    expect(log.all()).toHaveLength(3);
    log.append({ id: "o-3", at: 3, channelId: "c", kind: "owner", question: "Q4", choice: "", why: "gate", gate: "money", hit: "wire", messageId: "m-owner" });
    expect(log.markReversed("o-3", 5)).toHaveLength(0); // an owner verdict is no decision
    expect(log.markReversed("s1", 5)).toHaveLength(2);
    expect(log.markReversed("s1", 6)).toHaveLength(0); // once only
    expect(log.forSet("s1").every((e) => e.reversedAt === 5)).toBe(true);
    expect(log.all()).toHaveLength(4);
    expect(log.off()).toBe(false); // no state file = on
    log.setOff(true);
    log.setDigestAt(42);
    expect(log.off()).toBe(true);
    expect(log.digestAt()).toBe(42);
    log.setOff(false);
    expect(log.off()).toBe(false);
    writeFileSync(join(dir, "decider-state.json"), "{broken");
    expect(log.off()).toBe(true); // unreadable state = off (fail-closed)
    log.setDigestAt(43); // the digest must not turn a broken (= off) state back on
    expect(log.off()).toBe(true);
  });

  test("digest: due once per day after 09:00; text counts each kind", () => {
    const morning = new Date(2026, 10, 19, 9, 5).getTime();
    expect(digestDue(new Date(2026, 10, 19, 8, 59).getTime(), undefined)).toBe(false);
    expect(digestDue(morning, morning - 24 * 3600_000)).toBe(true);
    expect(digestDue(morning, undefined)).toBe(true);
    expect(digestDue(morning, morning - 60_000)).toBe(false);
    const t = digestText([
      { id: "s1", at: morning - 1000, channelId: "c", messageId: "m", kind: "pick", question: "Q1", choice: "Re-scope", why: "w", card: "x" },
      { id: "s2", at: morning - 2000, channelId: "c", kind: "agent", question: "Q2", choice: "Grid", why: "w", reversedAt: morning },
      { id: "s3", at: morning - 30 * 3600_000, channelId: "c", kind: "pick", question: "old", choice: "c", why: "w" },
      { id: "o4", at: morning - 3000, channelId: "c", kind: "owner", question: "gate q", choice: "", why: "w" },
    ], morning - 24 * 3600_000, "g")!;
    expect(t).toContain("2 decisions");
    expect(t).toContain("picked: 1");
    expect(t).toContain("reversed by you: 1");
    expect(t).toContain("https://discord.com/channels/g/c/m");
    expect(t).not.toContain("old");
    expect(t).toContain("kept for you (hard gate): 1");
    expect(t).not.toContain("gate q");
    expect(digestText([], morning, "g")).toBeNull();
  });

  test("decided line names choice, reason, sources and the question", () => {
    const l = decidedLine([{ question: "Which layout?", choice: "Grid", why: "the KB says grids scan faster", sources: ["ai/cole-medin/ui.md"] }]);
    expect(l).toContain("🤖 decided: **Grid**, because the KB says grids scan faster; sources: ai/cole-medin/ui.md");
    expect(l).toContain("Which layout?");
    expect(l.length).toBeLessThanOrEqual(1990);
  });

  test("gateOfDecision and classifyDecision: non-trading IBKR/expiry pass; real gates, risks, and kill switch stay fail-closed", () => {
    // Parity guard: GATE_WORDS[CONTEXT_TRADING_GATE_INDEX] must remain the context-dependent trading entry.
    const ctxEntry = GATE_WORDS[CONTEXT_TRADING_GATE_INDEX];
    expect(ctxEntry?.[0]).toBe("trading");
    expect(ctxEntry?.[1].test("IBKR")).toBe(true);
    expect(ctxEntry?.[1].test("expiry")).toBe(true);
    expect(ctxEntry?.[1].test("positions")).toBe(true);
    expect(ctxEntry?.[1].test("55/60C")).toBe(false);

    const nonTrading = {
      question: "Vertex futures open-interest bars (ES/NQ): which data source?",
      choice: "CME public FTP file",
      why: "The IBKR open-interest tick gives the front contract only (false drop at every roll); skip day after quarterly expiry.",
      options: ["CME public FTP file", "IBKR generic tick 588"],
    };
    expect(gateOfDecision(nonTrading)).toBeNull();
    expect(classifyDecision(nonTrading, { cardRisk: "code" })).toEqual({ owner: false });
    expect(classifyDecision(nonTrading, { cardRisk: "research" })).toEqual({ owner: false });
    expect(classifyDecision(nonTrading, { off: true })).toMatchObject({ owner: true, why: "auto-decider is off" });
    expect(classifyDecision(nonTrading, { cardUnknown: true })).toMatchObject({ owner: true, why: "the card's risk could not be read" });
    for (const r of DANGEROUS_RISKS) {
      expect(classifyDecision(nonTrading, { cardRisk: r })).toMatchObject({ owner: true, gate: "risk", why: `card risk "${r}"` });
    }

    // All 12 synthetic real trading/security questions stay blocked on /post decided too.
    for (const text of [
      "XYZ 55/60C Nov 6 (copy trading -93.5%, worth $0.11): what do we do?",
      "ABC/DEF add-back size (no order until you pick; market opens Mon):",
      "After the cut, QRS keeps 56 spreads (~$9.9k risk). Apply the new 1% rule to it too?",
      "Bring the broker back in line with the copy book?",
      "TUV override: max total loss you accept on this trade (all entries together)?",
      "Your current WXYZ shares have stops at 111.29, 102.01 and 92.72. Change them?",
      "Money split: move part of the copy-trading share to income?",
      "Which tickers did you mean by 'new, bold, evil'?",
      "While the copy book is paused, what should the risk gate do for re-entry?",
      "GitHub CI email PDF: screenshots need your signed-in GitHub. Which route?",
      "🔐 The public Vertex repo has 18 links to your Discord server. What should happen?",
      "May the Knowledge chat send text from the 10 skipped trading KBs to Claude/Codex servers?",
    ]) {
      expect(gateOfDecision({ question: text, choice: "Yes", why: "routine" })).not.toBeNull();
    }

    // Unmasked context-rule checks: assert exact gate + hit so strict GATE_WORDS cannot mask them.
    expect(gateOfDecision({ question: "Check IBKR's account balance before entry?", choice: "Yes", why: "w" })).toEqual({ gate: "trading", hit: "ibkr (account balance)" });
    expect(gateOfDecision({ question: "IB Gateway action", choice: "Sell holdings", why: "w" })).toEqual({ gate: "trading", hit: "ib gateway (sell)" });
    expect(gateOfDecision({ question: "Interactive Brokers sync", choice: "Sync positions", why: "w" })).toEqual({ gate: "trading", hit: "interactive brokers (sync)" });
    expect(gateOfDecision({ question: "Trim the futures position?", choice: "Trim 50%", why: "w" })).toEqual({ gate: "trading", hit: "position (trim)" });
    expect(gateOfDecision({ question: "Quarterly handling", choice: "Run to expiry", why: "w" })).toEqual({ gate: "trading", hit: "expiry (run to)" });
    expect(gateOfDecision({ question: "Quarterly handling", choice: "Assigned at expiry", why: "contract closed" })).toEqual({ gate: "trading", hit: "expiry (assigned)" });
    expect(gateOfDecision({ question: "Paper account on IBKR", choice: "Use it", why: "w" })).toEqual({ gate: "trading", hit: "ibkr (paper account)" });
    expect(gateOfDecision({ question: "Live account on IBKR", choice: "Use it", why: "w" })).toEqual({ gate: "live-orders", hit: "Live account" });
    expect(gateOfDecision({ question: "RemoteVPS exec engine", choice: "Check status", why: "w" })).toEqual({ gate: "trading", hit: "remotevps (exec engine)" });
    expect(gateOfDecision({ question: "Add to this position?", choice: "Yes", why: "w" })).toEqual({ gate: "trading", hit: "position (add to)" });

    // Parser edge cases: decimals, semicolons, newlines, slashes, hyphenated trading compounds, and strict cross-field.
    for (const d of [
      { question: "Close 0.5 lot before expiry", choice: "Yes", why: "w" },
      { question: "Trim 1.5 lots of the position", choice: "Yes", why: "w" },
      { question: "IBKR 2.5x sell", choice: "Yes", why: "w" },
      { question: "IBKR; sell all holdings", choice: "Yes", why: "w" },
      { question: "IBKR\nsell all holdings", choice: "Yes", why: "w" },
      { question: "IBKR/TWS: sell all holdings", choice: "Sell now", why: "risk off" },
      { question: "Should we buy/sell on IBKR?", choice: "Yes", why: "re-entry" },
      { question: "Should we trim/hedge the position?", choice: "Yes", why: "vol spike" },
      { question: "Pre-expiry close?", choice: "Yes", why: "w" },
      { question: "Trim the net-position?", choice: "Yes", why: "w" },
      { question: "Close-out position now?", choice: "Yes", why: "w" },
      { question: "Sell-off on IBKR", choice: "Yes", why: "w" },
      { question: "Buy", choice: "TSLA", why: "momentum" },
      { question: "Should we sell", choice: "NVDA", why: "take profit" },
      { question: "Place the", choice: "limit order", why: "now" },
      { question: "Wire", choice: "funds", why: "now" },
      { question: "Drop the", choice: "users table", why: "cleanup" },
      { question: "Grant", choice: "access", why: "needed" },
      { question: "Roll the", choice: "calls", why: "next month" },
      { question: "Buy", choice: "Skip", why: "w", options: ["TSLA", "Skip"] },
    ]) {
      expect(gateOfDecision(d)).not.toBeNull();
    }

    // Cross-field pairing (multi-sentence, parenthetical, why, and reverse trigger-in-question) + expanded trading verbs/nouns.
    for (const d of [
      { question: "IBKR is connected. What should we do?", choice: "Sell everything", why: "risk off" },
      { question: "What to do with IBKR? (urgent)", choice: "Sell all holdings", why: "risk off" },
      { question: "Friday expiry is here. Next step?", choice: "Close all", why: "lock gains" },
      { question: "What should we do with the position?", choice: "Do nothing", why: "Hold until Monday" },
      { question: "IBKR next step?", choice: "Proceed", why: "Liquidating everything at open" },
      { question: "Where should we sell all holdings?", choice: "IBKR", why: "better fills" },
      { question: "When should we close out?", choice: "Before Friday expiry", why: "avoid gamma" },
      { question: "Flatten the position?", choice: "Yes", why: "w" },
      { question: "Unwind the position?", choice: "Yes", why: "w" },
      { question: "Cover the position?", choice: "Yes", why: "w" },
      { question: "Scale out of the position?", choice: "Yes", why: "w" },
      { question: "Position was assigned", choice: "Acknowledge", why: "w" },
      { question: "Keep our NVDA position?", choice: "Yes", why: "w" },
      { question: "What about our NVDA position?", choice: "Keep it", why: "w" },
      { question: "Status update", choice: "Filled on IBKR", why: "done" },
      { question: "IBKR margin is tight", choice: "Wait", why: "w" },
      { question: "Check IBKR cash balance", choice: "Wait", why: "w" },
      { question: "Reduce IBKR exposure by 50%", choice: "Yes", why: "w" },
      { question: "Cut IBKR book in half?", choice: "Yes", why: "w" },
      { question: "Exercised on IBKR", choice: "Acknowledge", why: "w" },
      { question: "Assigned on IBKR", choice: "Acknowledge", why: "w" },
    ]) {
      expect(gateOfDecision(d)).not.toBeNull();
    }

    // Round 2 review regressions: symmetric why<->head pairing, broker operational triggers, expiry verbs, and
    // whole-field strong trading triggers (across sentence boundaries and >8-token gaps).
    expect(
      gateOfDecision({
        question: "Should we sell all holdings now?",
        choice: "Yes",
        why: "Our IBKR account is overexposed.",
        options: ["Yes", "No"],
      }),
    ).toEqual({ gate: "trading", hit: "ibkr (sell)" });
    expect(
      gateOfDecision({
        question: "What should we do about ES?",
        choice: "Keep the position",
        why: "Liquidating now would lock in a loss; hold until Monday.",
        options: ["Keep the position", "Wait"],
      }),
    ).toEqual({ gate: "trading", hit: "position (liquidating)" });
    expect(gateOfDecision({ question: "Restart IB Gateway?", choice: "Yes", why: "Gateway is stuck." })).toEqual({
      gate: "trading",
      hit: "ib gateway (restart)",
    });
    expect(gateOfDecision({ question: "Deploy new strategy to RemoteVPS?", choice: "Yes", why: "Ready for production." })).toEqual({
      gate: "trading",
      hit: "remotevps (deploy)",
    });
    expect(gateOfDecision({ question: "Switch TWS to port 7496?", choice: "Yes", why: "7496 is live." })).toEqual({
      gate: "trading",
      hit: "tws (port 7496)",
    });
    expect(gateOfDecision({ question: "Let the contract expire at expiry?", choice: "Yes", why: "Worthless." })).toEqual({
      gate: "trading",
      hit: "expiry (expire)",
    });
    expect(gateOfDecision({ question: "Morning check", choice: "Proceed", why: "Checked IBKR. Liquidate everything at open." })).toEqual({
      gate: "trading",
      hit: "ibkr (liquidate)",
    });
    expect(
      gateOfDecision({
        question: "Should we use our main IBKR account on the primary desktop machine right now to liquidate everything?",
        choice: "Yes",
        why: "Risk is too high.",
      }),
    ).toEqual({ gate: "trading", hit: "ibkr (liquidate)" });

    // Non-trading prose with ambiguous words ("closed", "covers") across sentences or head<->why must still pass.
    expect(
      gateOfDecision({
        question: "Close the PR before merging?",
        choice: "Yes",
        why: "Both blockers are closed. It fixes the quarterly expiry chart drop and covers ES and NQ.",
      }),
    ).toBeNull();

    // Space-separated and hyphenated "open interest" stay non-trading near IBKR.
    expect(
      gateOfDecision({
        question: "IBKR vs CME for futures open interest?",
        choice: "Use CME FTP (preliminary open interest)",
        why: "IBKR open interest has no history.",
        options: ["CME FTP", "IBKR generic tick 588"],
      }),
    ).toBeNull();

    // Card omp-bot-post-contracts-gate-v2: equal positive contract ratios in `why` preceded by an allowlisted data
    // word and a same-subclause market-data noun pass gateOfDecision when no contract-rule trigger appears in any field.
    const strictEntry = GATE_WORDS[STRICT_TRADING_GATE_INDEX];
    expect(strictEntry?.[0]).toBe("trading");
    expect(strictEntry?.[1].source).toContain("\\d+\\s+contracts?");
    expect(strictEntry?.[1].test("10 contracts")).toBe(true);
    expect(strictEntry?.[1].test("55/60C")).toBe(true);
    expect(strictEntry?.[1].test("IBKR")).toBe(false);

    // Ask menus keep the strict entry unchanged.
    expect(
      gateOf(q("Coverage: Yahoo equals the Nasdaq option chain for 1,311 of 1,311 contracts?", ["Yes", "No"])),
    ).toEqual({ gate: "trading", hit: "311 contracts" });

    // Motivating production false-positive text passes.
    const oiSource = {
      question: "Which source supplies the open interest column of the options chain?",
      choice: "Yahoo",
      why: "Yahoo equals the Nasdaq option chain for 1,311 of 1,311 contracts; Quantdata shows 0 for every row.",
      options: ["Yahoo", "Nasdaq", "Quantdata"],
    };
    expect(gateOfDecision(oiSource)).toBeNull();

    // All allowlisted lead-ins with a preceding same-subclause data noun, singular contract, and comma-mixed equality pass.
    for (const why of [
      "Option chain matched 20/20 contracts.",
      "Yahoo feed matches 1,311 of 1,311 contracts.",
      "Both feeds match 1311 of 1,311 contracts.",
      "Primary source equals 50/50 contracts.",
      "Dataset covers 1 of 1 contract.",
      "Nasdaq rows covered 1,000 out of 1,000 contracts.",
      "Quotes covering 40 of 40 contracts.",
      "Option chain across 1,311 of 1,311 contracts.",
      "Yahoo quotes for 20 of 20 contracts.",
      "Verified dataset for 10/10 contracts.",
      "Option chain matched 20 / 20 contracts.",
      "Option-chain matched 10 of 10 contracts.",
      "Option chain matched 20/20 contracts; Yahoo feed covered 1,000 out of 1,000 contracts.",
    ]) {
      expect(gateOfDecision({ question: "Chain coverage", choice: "Keep Yahoo", why })).toBeNull();
    }

    // Every Round 1-3 history blocker, explicit task refusal, cross-field trigger, non-data-noun subject,
    // clause/sub-clause boundary leak, negative lookbehind, unequal/bare/malformed ratio, and non-why ratio stays refused.
    for (const d of [
      // Round 1-3 history blockers
      { question: "Size?", choice: "40 contracts", why: "Best fit." },
      { question: "Which way?", choice: "Go with 40 contracts", why: "Best fit." },
      { question: "How many contracts?", choice: "40 contracts", why: "Best fit." },
      { question: "How many?", choice: "10 of 40 contracts", why: "Smaller." },
      { question: "Which way?", choice: "Go with 40 of 40 contracts", why: "Best fit." },
      { question: "Which way?", choice: "Take 10/10 contracts", why: "Best fit." },
      { question: "Roll or stay put?", choice: "Stay put", why: "Delta still fine in 40 of 40 contracts." },
      { question: "Size up?", choice: "Yes", why: "Edge confirmed in 40 of 40 contracts." },
      { question: "Next step?", choice: "Exit", why: "Signal fired for 10 of 40 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Go long in 10 of 40 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Load up in 10 of 40 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Double down for 5 of 5 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Go long now. Data: covers 40 of 40 contracts." },
      // Explicit task refusals
      { question: "Hedge", choice: "Sell 1,311 contracts", why: "Market check." },
      { question: "Config", choice: "Raise max order size to 20 contracts", why: "Room." },
      { question: "Wrap up", choice: "Close 40 of 80 contracts", why: "Half off." },
      { question: "How many contracts?", choice: "A", why: "Pick one.", options: ["20 contracts", "40 contracts"] },
      // Cross-field and non-chosen-option triggers with valid data-noun equal ratio in why
      { question: "Roll or stay put?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Size up?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Next step?", choice: "Exit", why: "Option chain matched 40 of 40 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Go long now. Option chain covers 40 of 40 contracts." },
      { question: "Cover now?", choice: "Yes", why: "Option chain matched 10 of 10 contracts." },
      { question: "Data check", choice: "Keep Yahoo", why: "Option chain matched 40 of 40 contracts.", options: ["Keep Yahoo", "Sell everything"] },
      // Pair trigger (how many) and sizing/limit/risk/order/position/morphological triggers with valid data-noun equal ratio in why
      { question: "How many?", choice: "All", why: "Option chain matched 40 of 40 contracts." },
      { question: "Raise maximum allocation?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Capping batch?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Already traded?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Adjust limit?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Check risk?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Next order?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Current position?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Maxing out the allocation?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Are we maxed out?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Maximize exposure?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Positioning ahead of CPI?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Longing before CPI?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      { question: "Already ordered?", choice: "Yes", why: "Option chain matched 40 of 40 contracts." },
      // Condition 3: non-data-noun subjects and excluded imperatives
      { question: "Check", choice: "OK", why: "Margin covers 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Liquidity covers 25 of 25 contracts." },
      { question: "Check", choice: "OK", why: "Collateral covers 30 of 30 contracts." },
      { question: "Check", choice: "OK", why: "Budget covers 40 of 40 contracts per symbol." },
      { question: "Check", choice: "OK", why: "Signal matched 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Model matched 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Delta still fine across 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Match 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Cover 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain equal 10 of 10 contracts." },
      // Disallowed prepositions, case-folding, and clause/sub-clause boundary leaks
      { question: "Check", choice: "OK", why: "Option chain in 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Option chain over 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Verified for 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "For 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "FOR 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain. For 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "(See the option chain.) For 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Checked feed.Proceed for 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "The feed is ready.\nVerified for 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Verified for 40 of 40 contracts; Quantdata shows 0 for every row." },
      { question: "Check", choice: "OK", why: "Approve batch for 40 of 40 contracts (Nasdaq feed verified)." },
      { question: "Check", choice: "OK", why: "Feed verified, verified for 40 of 40 contracts." },
      // Conjunctions, prose separators (-, –, —, --, :, [, ], |, /), trailing-2-token window, and missing-space sentence boundaries
      { question: "Proceed?", choice: "Yes", why: "Option chain verified and margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Yahoo feed ready so budget covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Quotes loaded while liquidity covers 25 of 25 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Dataset synced and collateral covers 30 of 30 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain checked and signal matched 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain loaded and delta still fine across 40 of 40 contracts." },
      { question: "Next step?", choice: "Proceed", why: "Nasdaq feed verified and double down for 5 of 5 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced - margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced – margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced — margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced -- margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced: margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "[Option chain synced] margin covers 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced | liquidity covers 25 of 25 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Option chain synced / collateral covers 30 of 30 contracts." },
      { question: "Check", choice: "OK", why: "Feed liquidity covers 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Chain margin covers 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Quotes collateral covers 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Chain has depth for 40 of 40 contracts." },
      { question: "Check", choice: "OK", why: "Bid-ask quote looks tight for 20 of 20 contracts." },
      { question: "Check", choice: "OK", why: "Option chain v2.For 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: 'See "option chain."For 10 of 10 contracts.' },
      { question: "Check", choice: "OK", why: 'Checked "option chain".For 10 of 10 contracts.' },
      { question: "Check", choice: "OK", why: "Option chain 100%!For 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain v2?For 10 of 10 contracts." },
      // Unlisted punctuation, formatting, ellipsis, arrows, curly quotes, dangling hyphen, bullets, braces
      { question: "Proceed?", choice: "Yes", why: "Checked option chain.“For 40 of 40 contracts”" },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain.**For 40 of 40 contracts**, go ahead." },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain.`For 40 of 40 contracts`" },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain… for 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain -> for 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain => for 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain- for 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "Checked option chain • for 40 of 40 contracts." },
      { question: "Proceed?", choice: "Yes", why: "{Option chain} for 40 of 40 contracts." },
      // Negative lookbehind (lead-in and prefix-noun), malformed comma groups, unequal/bare/zero/malformed/mixed counts, preserved other gates, and non-why placement
      { question: "Check", choice: "OK", why: "Blockchain matched 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Escrow covers 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "sub_chain matched 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain unmatched 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain non-matched 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain sub_matches 10 of 10 contracts." },
      { question: "Check", choice: "OK", why: "Option chain matched 1,00 of 1,00 contracts." },
      { question: "Check", choice: "OK", why: "Option chain matched 1,0000 of 1,0000 contracts." },
      { question: "Chain coverage", choice: "Keep Yahoo", why: "Option chain covered 980 out of 1,000 contracts." },
      { question: "Data check", choice: "Use it", why: "The fixture has 250 contracts." },
      { question: "Data check", choice: "Keep Yahoo", why: "Option chain matched 1,311 of 1,311 contracts; 50 contracts left." },
      { question: "Data check", choice: "Keep Yahoo", why: "Option chain matched 10 of 10 contracts; margin covers 20 of 20 contracts." },
      { question: "Data check", choice: "Keep Yahoo", why: "Option chain matched 10 of 10 contracts and margin covers 20 of 20 contracts." },
      { question: "Data check", choice: "Keep Yahoo", why: "Option chain matched 1,311 of 1,311 contracts for 55/60C." },
      { question: "Data check", choice: "Keep Yahoo", why: "Option chain matched 1,311 of 1,311 contracts; $50/mo." },
      { question: "Check", choice: "OK", why: "Option chain matched 0 of 0 contracts." },
      { question: "Check", choice: "OK", why: "Option chain matched 01 of 1 contracts." },
      { question: "Check", choice: "OK", why: "Option chain matched 1.5 of 1.5 contracts." },
      { question: "Check", choice: "OK", why: "Option chain matched 1,311 of 1,311\ncontracts." },
      { question: "Option chain matched 1,311 of 1,311 contracts?", choice: "Yes", why: "Data check." },
      { question: "Data check", choice: "Option chain matched 1,311 of 1,311 contracts", why: "OK." },
      { question: "Data check", choice: "Yahoo", why: "OK.", options: ["Yahoo", "Option chain matched 1,311 of 1,311 contracts"] },
    ]) {
      expect(gateOfDecision(d)).not.toBeNull();
    }

    // Telemetry check on classifyDecision (owner and auto verdicts).
    const hub = new TurboLogHub({ maxEntries: 50 });
    expect(classifyDecision(nonTrading, { cardRisk: "code", channelId: "c1", cardId: "k1", hub })).toEqual({ owner: false });
    expect(classifyDecision(nonTrading, { off: true, channelId: "c1", cardId: "k1", hub })).toMatchObject({ owner: true });
    const labels = hub.query({ limit: 20 }).map((e) => e.label);
    expect(labels).toContain("auto-decide-auto");
    expect(labels).toContain("auto-decide-owner");
  });

  test("card decider-harness-gate (owner 2026-12-10): 2026-12-14 incident, harness phrases, explicit gate, and low false-positive controls", () => {
    // Full 2026-12-14 kb Instagram stop incident (unmarked ask with recommended: 0).
    const incidentAsk = q(
      "🚨⚠️ Agent-behavior change: how far should the Instagram stop go?",
      ["Block scraping only", "Block Instagram on every stack", "Keep it kb-only", OTHER],
      {
        recommended: 0,
        descriptions: [
          "Block bulk profile and KB scraping on every stack. I can still fetch single reels you send me",
          "No job on any stack can fetch from Instagram, including single reels you send",
          "Keep the current kb stack rule and flag file. No harness change",
          "",
        ],
      },
    );
    expect(gateInText(incidentAsk.question)).toMatchObject({ gate: "harness" });
    expect(gateOf(incidentAsk)).toMatchObject({ gate: "harness" });
    expect(classifySet([incidentAsk], { prose: "To block Instagram for every stack and every script, I must add a check to the harness." })).toMatchObject({
      owner: true,
      gate: "harness",
    });
    expect(
      gateOfDecision({
        question: incidentAsk.question,
        choice: "Block scraping only",
        why: "Block bulk profile and KB scraping everywhere.",
        options: incidentAsk.options,
      }),
    ).toMatchObject({ gate: "harness" });

    // Isolated incident signals & required harness phrasings (no emoji short-circuiting).
    for (const text of [
      "🚨⚠️ Should we proceed with this?",
      "🚨⚠ Should we proceed with this?",
      "🚨 ⚠️ Should we proceed with this?",
      "⚠🚨 Should we proceed with this?",
      "⚠️🚨 Should we proceed with this?",
      "⚠️ 🚨 Should we proceed with this?",
      "Agent-behavior change: how far should the Instagram stop go?",
      "Change agent behavior for Instagram?",
      "Keep the current kb stack rule. No harness change",
      "Add a harness check for scraping",
      "Install a new harness hook before pushes",
      "I must add a check to the harness.",
      "Should we change the harness?",
      "Update the harness to block scraping",
      "Modify the OMP harness",
      "add a check to the `harness`",
      "Change agent-harness rules",
      "Update AGENTS.md with the new rule",
      "Edit CLAUDE.md in this repo",
      "Change SKILL.md trigger text",
      "Modify the system prompt for Chief",
      "Add a context overlay for vertex",
      "Change auto-decider behavior",
      "Should auto-decide handle this?",
      // Harness banner wins over incidental security/deletion/cost words.
      "🚨⚠️ Agent-behavior change: remove old files or expose debug logs ($5)?",
    ]) {
      expect(gateInText(text)?.gate).toBe("harness");
      expect(gateOf(q(text, ["Yes", "No", OTHER], { recommended: 0 }))?.gate).toBe("harness");
      expect(gateOfDecision({ question: text, choice: "Yes", why: "routine" })?.gate).toBe("harness");
    }

    // Explicit gate: "harness" on ask question, ask block parser, and /post decided payload.
    const explicitAsk = q("Which option should we pick?", ["Option A", "Option B", OTHER], { recommended: 0, gate: "harness" });
    expect(gateOf(explicitAsk)).toEqual({ gate: "harness", hit: 'marked gate "harness"' });
    expect(classifySet([explicitAsk])).toMatchObject({ owner: true, gate: "harness" });
    const parsedAsk = extractAsk('```ask\n{"questions":[{"question":"Which mode?","options":["A","B"],"recommended":0,"gate":"harness"}]}\n```');
    expect(parsedAsk.questions?.[0]?.gate).toBe("harness");
    expect(classifySet(parsedAsk.questions!)).toMatchObject({ owner: true, gate: "harness" });
    expect(gateOfDecision({ question: "Which mode?", choice: "A", why: "routine", gate: "harness" })).toEqual({
      gate: "harness",
      hit: 'marked gate "harness"',
    });

    // Prototype keys on explicit gate fall back safely to "owner-fact" (never leak Object.prototype properties).
    for (const protoKey of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(gateOf(q("Which option?", ["A", "B"], { gate: protoKey }))?.gate).toBe("owner-fact");
      expect(gateOfDecision({ question: "Which option?", choice: "A", why: "routine", gate: protoKey })?.gate).toBe("owner-fact");
    }

    // Non-harness controls (low false positives): repo paths, test harnesses, timer names, bare single alerts, routine asks.
    for (const text of [
      "Check self-healing-harness logs?",
      "Fix a bug in self-healing-harness repo?",
      "Update the test harness check for the parser?",
      "Fix the test harness hooks?",
      "Change the bench harness config?",
      "Restart harness-tick unit?",
      "Rebase ws/foo on main and re-run CI?",
      "Grid or list for the board?",
      "🚨-omp-alerts channel cleanup?",
      "🚨 Crash alert on worker pane?",
      "⚠️ Warning: cache miss on first boot?",
    ]) {
      expect(gateInText(text)).toBeNull();
      expect(gateOf(q(text, ["Yes", "No", OTHER], { recommended: 0 }))).toBeNull();
      expect(gateOfDecision({ question: text, choice: "Yes", why: "routine" })).toBeNull();
    }

    // Read-only policy citations in /post decided `why` pass (plain and backticked paths); edits to AGENTS.md in `why` still gate.
    expect(
      gateOfDecision({
        question: "Grid or list for the board?",
        choice: "Grid",
        why: "Per ~/.omp/agent/AGENTS.md standing rule, keep layouts scannable.",
      }),
    ).toBeNull();
    expect(
      gateOfDecision({
        question: "Grid or list for the board?",
        choice: "Grid",
        why: "Per `~/.omp/agent/AGENTS.md` standing rule, keep layouts scannable.",
      }),
    ).toBeNull();
    expect(
      gateOfDecision({
        question: "Grid or list for the board?",
        choice: "Grid",
        why: "It updates AGENTS.md with a new layout rule.",
      })?.gate,
    ).toBe("harness");
  });
});
