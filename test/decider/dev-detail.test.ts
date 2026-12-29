/**
 * Card ask-no-developer-detail (owner 2026-12-29): the cleanup of test leftovers and test runs get no owner menu; every hard
 * gate and every unknown case still gets one. scripts/test_mc_dev_detail.py reads the same fixture.
 */
import { describe, expect, test } from "bun:test";
import cases from "../fixtures/dev-detail.json";
import type { AskQuestion } from "../../src/ask/ask.ts";
import { OWNER_STACKS, ownerCard } from "../../src/ask/card-gate.ts";
import { classifyDecision, classifySet, DANGEROUS_RISKS, DEV_DETAIL_WHY, devDetail, gateOfDecision } from "../../src/ask/decider.ts";

const OTHER = "✏️ Other (type or dictate a reply)";
/** The first menu of card gr-e2e-messages-cleanup, as the job posted it on 2026-12-29. */
const CLEANUP: AskQuestion = {
  id: "gr-e2e-messages-cleanup-rig",
  question: cases.developerDetail[0]!.split("\n")[0]!,
  options: [cases.developerDetail[0]!.split("\n")[1]!, "Keep the files and the container", OTHER],
  descriptions: [cases.developerDetail[0]!.split("\n")[2]!, "Nothing is deleted. The files keep copies of the test keys on the rig, readable only by your user.", ""],
  multi: false,
  recommended: 0,
  gate: "security",
};
const ask = (question: string, more: Partial<AskQuestion> = {}): AskQuestion => ({ id: "q", question, options: ["Yes", "No", OTHER], multi: false, recommended: 0, ...more });

test("both word readers agree on each case of the fixture", () => {
  for (const t of cases.developerDetail) expect([t, devDetail(t)]).toEqual([t, true]);
  for (const t of cases.ownerQuestion) expect([t, devDetail(t)]).toEqual([t, false]);
});

describe("a job's own menu", () => {
  test("the test cleanup of 2026-12-29 gets no menu", () => {
    expect(classifySet([CLEANUP])).toMatchObject({ owner: false, verdicts: [{ kind: "pick", index: 0, why: DEV_DETAIL_WHY }] });
    const link = "- ⚓ [Chief dashboard ↗](<https://omarchy-rig.example-tailnet.ts.net/reports/chief/>)";
    expect(classifySet([CLEANUP], { prose: `${cases.developerDetail[0]!.split("\n")[3]}\n\n${link}` }).owner).toBe(false);
  });

  test("each hard gate beside a test cleanup keeps the menu", () => {
    const steps: Record<string, string> = {
      money: "Pay the invoice", orders: "Place an order for 2 contracts", arming: "Arm the engine", "risk settings": "Raise the daily loss limit",
      keys: "Rotate the API key", access: "Grant access to the vault", "real data": "Delete the customer database", repos: "Delete the repo example-org-os",
      cost: "Buy a paid plan for $20", harness: "Edit AGENTS.md", unknown: "Install the new bridge",
    };
    for (const [gate, step] of Object.entries(steps)) {
      const q = `${step} and remove the e2e test files?`;
      expect([gate, classifySet([ask(q, { gate: "security" })]).owner]).toEqual([gate, true]);
      expect([gate, classifySet([ask("Remove the e2e test files?", { gate: "security", descriptions: [`${step}.`, "", ""] })]).owner]).toEqual([gate, true]);
      expect([gate, classifySet([ask("Remove the e2e test files?", { gate: "security" })], { prose: `${step}.` }).owner]).toEqual([gate, true]);
      expect([gate, classifySet([ask("Remove the e2e test files?", { gate: "security", options: ["Yes", step, OTHER] })]).owner]).toEqual([gate, true]);
    }
  });

  test("a gate that the job marks on purpose, a risky card and the owner's own card keep the menu", () => {
    for (const gate of ["money", "live-orders", "trading", "risk", "paid-cost", "harness", "owner-fact", "something-new"]) expect([gate, classifySet([{ ...CLEANUP, gate }]).owner]).toEqual([gate, true]);
    for (const cardRisk of DANGEROUS_RISKS) expect([cardRisk, classifySet([CLEANUP], { cardRisk }).owner]).toEqual([cardRisk, true]);
    for (const ctx of [{ off: true }, { cardUnknown: true }, { burst: true }, { ownerCard: true }]) expect(classifySet([CLEANUP], ctx).owner).toBe(true);
  });

  test("text around the question that is not known keeps the menu", () => {
    for (const prose of ["```sh\nrm -rf ~/Documents/listings\n```", `This also wipes the listings.${" ".repeat(700)}`, "These files hold the only copy of the listings."])
      expect([prose.slice(0, 40), classifySet([CLEANUP], { prose }).owner]).toEqual([prose.slice(0, 40), true]);
  });

  test("another option than keeping it is a real choice", () => {
    expect(classifySet([{ ...CLEANUP, options: [CLEANUP.options[0]!, "Delete the apartments folder too", OTHER] }]).owner).toBe(true);
    expect(classifySet([{ ...CLEANUP, options: [CLEANUP.options[0]!, "Rotate the API keys", OTHER] }]).owner).toBe(true);
  });

  test("no recommended option, two questions and our own rig menu keep the menu", () => {
    expect(classifySet([{ ...CLEANUP, recommended: undefined }]).owner).toBe(true);
    expect(classifySet([{ ...CLEANUP, recommended: 2 }]).owner).toBe(true);
    expect(classifySet([CLEANUP, ask("Which color?")]).owner).toBe(true);
    expect(classifySet([ask("🔓 May this job go ahead?\n**Remove the e2e test files**", { gate: "owner-fact" })]).owner).toBe(true);
  });
});

describe("a decided line", () => {
  const d = { question: "Delete the e2e test files?", choice: "Yes", why: "it only cleans up test files or runs tests on the rig" };
  test("passes for a test cleanup", () => {
    expect(gateOfDecision(d)).toBeNull();
    expect(classifyDecision(d).owner).toBe(false);
  });
  test("is refused for real data, a second step or a marked gate", () => {
    expect(gateOfDecision({ ...d, question: "Delete the customer files?" })).not.toBeNull();
    expect(gateOfDecision({ ...d, why: "it cleans up test files and rotates the API key" })).not.toBeNull();
    expect(gateOfDecision({ ...d, gate: "deletion" })).not.toBeNull();
    expect(classifyDecision(d, { cardRisk: "destructive" }).owner).toBe(true);
    expect(classifyDecision(d, { ownerCard: true }).owner).toBe(true);
  });
  test("the owner's errand stacks are those of scripts/mc_gates.py", async () => {
    const py = await Bun.file(new URL("../../scripts/mc_gates.py", import.meta.url)).text();
    const items = [{ id: "a", stack: "example-org" }, { id: "b", stack: "medical" }, { id: "c", stack: "vertex" }, { id: "d", tags: ["owner-manual"] }, { id: "e", owner: true }];
    expect(items.filter((x) => ownerCard(items, x.id)).map((x) => x.id)).toEqual(["b", "c", "d", "e"]);
    expect(ownerCard(null, "a")).toBe(false); // an unreadable tracker: cardUnknown keeps the menu
    expect(py).toContain(`ERRAND_STACKS = (${OWNER_STACKS.map((s) => `"${s}"`).join(", ")})`);
  });
});
