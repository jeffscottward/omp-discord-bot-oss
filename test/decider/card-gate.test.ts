import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answersText, extractAsk, type AskQuestion } from "../../src/ask/ask-parse.ts";
import { APPROVABLE_GATES, approvedCard, CARD_GATE_HEADER, cardGateAllowed, cardGateId, cardGateOf, plainWords, reverseArgs, TRADING_CONTROL, withoutTitleOrders } from "../../src/ask/card-gate.ts";
import { AskStore } from "../../src/ask/ask.ts";
import { classifySet, decide, devDetail, gateOfDecision, GATE_LABEL, tradingGateInText } from "../../src/ask/decider.ts";

// Card gate-menu-auto-approve (owner 2026-12-23): a card gate with no real choice is approved, every other gate asks.
const ROOT = join(import.meta.dir, "../..");
/** The question exactly as mc-autoclear R20 posts it (kit/bin/mc-autoclear r20 + scripts/mc_decisions.py ask_text). */
function r20(note: string, risk = "paid-cost", t = "Move the job host", more: Record<string, unknown> = {}): AskQuestion[] {
  const py = `
import importlib.machinery, importlib.util, json, sys
sys.path[:0] = ["kit/bin", "scripts"]
l = importlib.machinery.SourceFileLoader("ac", "kit/bin/mc-autoclear")
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("ac", l)); l.exec_module(m)
import mc_decisions
it = json.loads(sys.argv[1])
_, note, bullets, head, menu = m.r20(it, [])[0][1]
menu = json.loads(menu)
print(mc_decisions.ask_text(it["id"], json.loads(bullets), it["t"], head=head, options=menu["options"], gate=menu["gate"], card_gate=bool(menu.get("approve"))))`;
  const r = Bun.spawnSync(["python3", "-c", py, JSON.stringify({ id: "job-host.v2", t, s: "backlog", risk, n: note, ...more })], { cwd: ROOT });
  const { questions, error } = extractAsk(r.stdout.toString());
  if (!questions) throw new Error(error ?? r.stderr.toString());
  return questions;
}
const PAY = "Needs owner approval for the paid plan (€40 a month).";

describe("card gate with no real choice", () => {
  test("the R20 question is approved for money, cost, access and deletion", () => {
    for (const risk of ["paid-cost", "money", "secrets", "destructive"]) {
      const qs = r20(PAY, risk);
      expect(qs[0]!.gate).toBeTruthy();
      expect(cardGateId(qs)).toBe("job-host.v2");
      expect(classifySet(qs, { cardGate: "job-host.v2", cardRisk: risk, prose: "🔐 Owner gate on card job-host.v2" })).toMatchObject({ owner: false, verdicts: [{ kind: "pick", index: 0 }] });
    }
  });

  test("a trading risk or note is an owner menu from R20 on", () => {
    for (const [note, risk] of [[PAY, "arming"], [PAY, "orders"], [PAY, "risk-settings"], [`${PAY} Disable the kill switch.`, "paid-cost"], [`${PAY} Go live with the strategy.`, "paid-cost"]] as const) {
      const qs = r20(note, risk);
      expect(qs[0]!.cardGate).toBeUndefined();
      expect(cardGateId(qs)).toBeNull();
      expect(classifySet(qs).owner).toBe(true);
    }
  });

  test("the bot refuses a marked question on a trading card by itself", () => {
    const [q] = r20(PAY) as [AskQuestion];
    for (const gate of [undefined, "live-orders", "risk", "trading", "harness", "owner-fact", "new"]) expect(cardGateId([{ ...q, gate }])).toBeNull();
    for (const cardText of ["Disable the kill switch", "Raise the daily loss limit to $500", "Increase leverage", "Go live with the strategy", "max_daily_loss up", "killSwitch off", "Deploy the engine", "Change the harness rules", "Turn on trading", "Edit risk.yaml", "Reboot the engine"])
      for (const cardRisk of [undefined, "code", "paid-cost"]) expect(classifySet([q], { cardGate: "job-host.v2", cardRisk, cardText })).toMatchObject({ owner: true });
    expect(classifySet([q], { cardGate: "job-host.v2", cardText: "Move the job host" }).owner).toBe(false);
    for (const it of [{ stack: "trading" }, { area: "trading: research" }, { tags: ["Trading"] }, { stack: "vertex" }, { area: "vertex-ui" }, { tags: ["vertex-x"] }, { tags: ["ibkr"] }, { tags: ["copy-trading"] }, { risk: "arming" }, { risk: "orders" }, { risk: "risk-settings" }, { risk: "engine-deploy" }, { risk: "unknown" }, { gateSeen: ["risk"] }])
      expect(cardGateAllowed({ id: "a", s: "backlog", ...it })).toBe(false);
    expect(cardGateOf([q], undefined, () => [{ id: "job-host.v2", s: "backlog", t: "T", n: "N" } as { id: string }])).toEqual({ cardGate: "job-host.v2", cardText: "T\nN" });
    expect(cardGateOf([q], undefined, () => null)).toEqual({});
  });

  // Card gate-label-db-migration (2026-12-30): the menu of gr-parity-builder-release asked for a "harness and agent-behavior"
  // gate. The title is the real one. The first note is the real one of its sister card gr-parity-messages-merge, which the
  // bot approved by itself; the others name the agents of that product, and gave the harness label before.
  const MIGRATION = "Example Org: run migration 0038 on production, then merge PR #350 (own AI agents, contact buttons) and check it live";
  const SISTER = "Example Org: run migration 0037_message_features in production (needs the owner's database login), take in main, fresh review of the head of PR #346, then merge";
  const LOGIN_NOTE = "Not fixed on the spot (owner-gate): a production migration needs the owner's approval for the live database login";
  const AGENT_NOTES = [
    "Not fixed on the spot (owner-gate): production migration 0038_contact_choices_agents needs the owner's approval. It adds the agent instructions of the own AI agents.",
    "Needs owner approval. Migration 0038 creates the table for agent prompts, then merge PR #350. Password in 1Password.",
    "🚨⚠️ Harness change (it changes `apps/web/src/app/dashboard/agents/custom/page.tsx`): needs owner approval.",
  ];
  const DB_OPTION = "Approve: go ahead (owner gate: changing the production database)";

  test("a production database migration stays an owner menu with its own label", () => {
    for (const [t, note] of [[MIGRATION, LOGIN_NOTE], [SISTER, LOGIN_NOTE], ...AGENT_NOTES.map((n) => [MIGRATION, n]), [MIGRATION, "Needs owner approval."], ["Finish the lead page", LOGIN_NOTE], ["Example Org: run migration 0038 on the live Example Org database", "Needs owner approval for the database password."], ["Finish the lead page", "Needs owner approval: the`production migration`."]] as [string, string][])
      for (const risk of ["", "secrets"]) {
        const qs = r20(note, risk, t);
        expect([t, note, qs[0]!.gate, qs[0]!.options[0], qs[0]!.cardGate]).toEqual([t, note, "database", DB_OPTION, undefined]);
        expect(classifySet(qs)).toMatchObject({ owner: true, gate: "database" });
        // Also with the approval flag forced on, and without the gate mark.
        expect(cardGateId([{ ...qs[0]!, cardGate: true }])).toBeNull();
        expect(classifySet([{ ...qs[0]!, gate: undefined, recommended: 0 }]).owner).toBe(true);
      }
    for (const cardText of [MIGRATION, LOGIN_NOTE]) expect(classifySet(r20(PAY), { cardGate: "job-host.v2", cardText })).toMatchObject({ owner: true, gate: "database" });
  });

  test("a migration card whose note changes AGENTS.md or an agent tool names both", () => {
    for (const note of ["Needs owner approval. Edit AGENTS.md too.", "Needs owner approval. 🚨⚠️ Harness change (it changes `kit/bin/mc_prguard.py`): ask first."])
      expect(r20(note, "code", MIGRATION)[0]).toMatchObject({ gate: "database", options: expect.arrayContaining(["Approve: go ahead (owner gate: changing the production database + harness and agent-behavior changes)"]) });
    const task = join(mkdtempSync(join(tmpdir(), "gateboth-")), "t.md");
    writeFileSync(task, "# Lead files\n\n## Goal\nEdit AGENTS.md: add a rule for jobs.\n");
    for (const more of [{ task }, { gateSeen: ["database", "harness", "harness-change"] }])
      expect(r20(LOGIN_NOTE, "secrets", MIGRATION, more)[0]!.options[0]).toBe("Approve: go ahead (owner gate: changing the production database + harness and agent-behavior changes)");
    expect(r20(`Change the harness rules. ${LOGIN_NOTE}`, "code", "Finish PR #382")[0]).toMatchObject({ gate: "harness", options: expect.arrayContaining(["Approve: go ahead (owner gate: harness and agent-behavior changes + changing the production database)"]) });
    // The title names both, or the agent prompts are those of our own jobs.
    for (const t of ["Edit AGENTS.md, then run migration 0038 on production", "Update the agent prompts of our rig jobs, then run migration 0038 on production"])
      expect(r20("Needs owner approval.", "code", t)[0]).toMatchObject({ gate: "harness", options: expect.arrayContaining(["Approve: go ahead (owner gate: harness and agent-behavior changes + changing the production database)"]) });
    expect(r20(LOGIN_NOTE, "code", "Update the agent prompts of our rig jobs")[0]!.gate).toBe("harness");
    for (const note of ["Needs owner approval. Then update the agent instructions in ~/.omp/agent", "Needs owner approval. Change the omp agent instructions.", "Needs owner approval. Update the agent instructions\nof our rig jobs."])
      expect(r20(note, "code", MIGRATION)[0]).toMatchObject({ gate: "database", options: expect.arrayContaining(["Approve: go ahead (owner gate: changing the production database + harness and agent-behavior changes)"]) });
    // The task file cannot be read: the title or the note still names the gate.
    for (const t of [MIGRATION, "Finish PR #382"]) expect(r20(LOGIN_NOTE, "secrets", t, { task: "/nonexistent/t.md" })[0]).toMatchObject({ gate: "database", options: expect.arrayContaining([DB_OPTION]) });
    // Words about the agents of the product, in the title or on a card with another title.
    for (const [t, note] of [["Run migration 0038 on production, then merge PR #350 (new agent prompts)", LOGIN_NOTE], ["Finish PR #350", AGENT_NOTES[0]!]] as const)
      expect(r20(note, "code", t)[0]).toMatchObject({ gate: "database", options: expect.arrayContaining([DB_OPTION]) });
  });

  test("a real harness card keeps the harness label, also when its note names a production migration", () => {
    for (const [t, note] of [
      ["Change the auto-decider rules", "Needs owner approval."],
      ["Change the harness rules for migrations", LOGIN_NOTE],
      ["Finish PR #382", "Needs owner approval. 🚨⚠️ Harness change (it changes `kit/bin/mc_prguard.py`): ask first."],
    ] as const) {
      const [q] = r20(note, "secrets", t);
      expect([t, q!.gate, q!.options[0]]).toEqual([t, "harness", "Approve: go ahead (owner gate: harness and agent-behavior changes)"]);
    }
  });

  test("the task file of a card can name the production migration; an earlier note keeps it", () => {
    const task = join(mkdtempSync(join(tmpdir(), "gatedb-")), "t.md");
    writeFileSync(task, "# Lead files\nFlow: full\n\n## Goal\nMerge the PR and run migration 0024\non production.\n");
    for (const more of [{ task }, { gateSeen: ["database"] }]) expect(r20(PAY, "paid-cost", "Lead files", more)[0]).toMatchObject({ gate: "database", options: expect.arrayContaining([DB_OPTION]) });
  });

  // Card gate-label-title-orders (2026-12-30): the menu of gr-title-old-mock-orders had the trading label. The title is the real one.
  const TITLE_CARD = "Example Org OS: read-only production check: title orders with provider mock-title (they look sent, but no company got them), and Worker secrets named TITLE_PROVIDER or BLUEPRINT_INTAKE_EMAIL";
  const REAL_ORDERS = [
    "Submit the title order and place the SPY order", "Fix the title orders label, then place the limit order", "Arm the node after the title order check", "Send the title orders and raise the daily loss limit",
    "Submit the title order bridge orders", "Place the title order to buy at the open", "Cancel the live orders", "Submit orders with the subtitle", "Title\nOrders: place the order at the open", "Place an order for the title race",
    "Submit the title order through IBKR",
    "Submit a limit order for the title insurer shares", "Cancel the stop order for title company stock", "Place the title insurance order for 100 FNF at 45.20", "Place a market order for the title company", "Place an order for title insurer calls", "Submit the title order GTC",
  ];
  const TITLE_TEXTS = [TITLE_CARD, "Submit the title order?", "Cancel the 3 mock-title orders", "Send title-company orders again", "Place the order with the title company", "Submit the order to our title agent", "Read title_orders and titleOrders", "Place the title insurance order", "Cancel the title company's order"];

  test("an order to a title company is no trading gate; a hard gate on such a card stays an owner menu", () => {
    for (const [note, risk, gate] of [
      ["Needs owner approval to read the Worker secrets.", "", "security"], ["Needs owner approval.", "secrets", "security"], ["Needs owner approval: delete the mock-title orders.", "", "deletion"],
      ["Needs owner approval: pay the title company for the title orders.", "", "money"], ["Needs owner approval for the paid plan (€40 a month).", "paid-cost", "paid-cost"], ["Needs owner approval: run migration 0040 for title orders on production.", "", "database"],
    ] as const) {
      const [q] = r20(note, risk, TITLE_CARD) as [AskQuestion];
      expect([note, q.gate, q.options[0], q.cardGate]).toEqual([note, gate, `Approve: go ahead (owner gate: ${GATE_LABEL[gate]})`, undefined]);
      expect(classifySet([q])).toMatchObject({ owner: true, gate });
      // Also with the approval flag forced on: the bot reads the card itself.
      if (gate !== "database") expect(classifySet([{ ...q, cardGate: true }], { cardGate: "job-host.v2", cardText: `${TITLE_CARD}\n${note}` })).toMatchObject({ owner: true, gate });
    }
    // It names no hard gate: still his menu, never approved by R20.
    const label = `Approve: go ahead (owner gate: ${GATE_LABEL["title-order"]})`;
    expect(r20("Needs owner approval to submit the title order.", "", "Send orders to the title company")[0]).toMatchObject({ gate: "title-order", options: expect.arrayContaining([label]) });
    for (const t of ["Submit the title orders and place live orders", "Arm the node after the title orders check"]) expect(["live-orders", "trading"]).toContain(r20("Needs owner approval for the secrets.", "", t)[0]!.gate!);
    expect(r20("Needs owner approval.", "orders", TITLE_CARD)[0]!.gate).toBe("live-orders");
    // The hard gate stands only in the title or the task file, or the card names title orders only in a tag.
    const task = join(mkdtempSync(join(tmpdir(), "gatetitle-")), "t.md");
    writeFileSync(task, "# Title orders\nFlow: full\n\n## Goal\nSet the API key of the title company.\n");
    const SEND = "Needs owner approval to submit the title order again.";
    expect(r20(SEND, "", "Delete the mock-title orders")[0]!.gate).toBe("deletion");
    expect(r20(SEND, "", "Send orders to the title company", { task })[0]!.gate).toBe("security");
    for (const risk of ["destructive", "secrets", "money"]) expect(r20("Needs owner approval.", risk, "Clean up the old rows", { tags: ["title-orders"] })[0]!.cardGate).toBeUndefined();
    // The ID of the card itself is no other order; an ID with a trading word and a real order keep the trading gate.
    const ID = "gr-title-old-mock-orders", own = `import json, sys; sys.path.insert(0, "scripts"); import mc_gates as g
print(json.dumps([(g.approval_block({"id": i, "t": t, "n": n}) or [None])[0] for i, t, n in json.loads(sys.argv[1])]))`;
    const rows = [
      [ID, TITLE_CARD, `Needs owner approval to read the Worker secrets (card ${ID}).`], [ID, TITLE_CARD, `Needs owner approval for the API key. Report: ${ID}-2026-12-30.md`],
      [ID, TITLE_CARD, `Card ${ID}: place the SPY order.`], ["arm-title-orders", TITLE_CARD, "Card arm-title-orders: needs the API key."], [ID, "Fix the list", `Card ${ID}`],
      ...["gr-title-live-orders", "gr-title-place-orders", "gr-title-ib-orders", "fix-title-bar-live-orders", "app-title-close-orders"].map((i) => [i, "Check the list", `Needs owner approval (card ${i}).`]),
      [ID, "Check the list", `See ${ID}-2`],
    ];
    expect(JSON.parse(Bun.spawnSync(["python3", "-c", own, JSON.stringify(rows)], { cwd: ROOT }).stdout.toString())).toEqual(["security", "security", "live-orders", "live-orders", "title-order", "live-orders", "live-orders", "trading", "live-orders", "trading", "trading"]);
    // A mention of the harness does not hide the money gate, and a later note does not lose it.
    const py = `import json, sys; sys.path.insert(0, "scripts"); import mc_gates as g
it = {"id": "a", "t": "Title orders.", "n": "Read AGENTS.md. Pay for the title orders."}
a = g.approval_block(it); g.keep_gates(it); it["n"] = "Go on"; b = g.approval_block({**it, "t": "Go on"})
print(json.dumps([a[0], it["gateSeen"], b[0]]))`;
    expect(JSON.parse(Bun.spawnSync(["python3", "-c", py], { cwd: ROOT }).stdout.toString())).toEqual(["money", ["money"], "money"]);
  });

  // Card gate-label-hold-note-risk-word (2026-12-31): the notice of mc-spawn says "owner/risk rule" and "record it: mc field <id> risk money".
  const queueHold = (gate: string, more = "") => `🛡️ mc-spawn queue did not start this sweep hand-off (sweep cap): autogrind's owner/risk rule holds it: ${gate}. Start it by hand (mc-spawn) only when that hold is wrong, or record the gate (mc field job-host.v2 risk <value>);${more} needs check`;
  const parkHold = (label: string, risk: string) => `owner gate in a park note: ${label} (record it: mc field job-host.v2 risk ${risk})`;
  const HELD = [["money", "money"], ["security", "secrets"], ["deletion", "destructive"], ["paid-cost", "paid-cost"], ["database", "destructive"]] as const;
  const NEED = " The card field host could not be set to: rig.";

  test("a card that mc-spawn held keeps an owner menu with the label of its own gate", () => {
    for (const [gate, value] of HELD) {
      const hold = parkHold(GATE_LABEL[gate]!, value);
      for (const [note, risk, t] of [
        [queueHold(hold), "", "Clean the old exports"], [queueHold(hold), value, "Clean the old exports"], [queueHold(hold), "", "Send orders to the title company"],
        [queueHold(hold, NEED), "", "Clean the old exports"], [`[autogrind: skip rule held it 24+ h: ${hold}]`, value, "Clean the old exports"],
      ] as const) {
        const [q] = r20(note, risk, t) as [AskQuestion];
        // "database" has the risk value of deletion: the notice names the right one.
        expect([note, risk, t, q.gate, q.options[0], q.cardGate]).toEqual([note, risk, t, gate, `Approve: go ahead (owner gate: ${GATE_LABEL[gate]})`, undefined]);
        expect(classifySet([q])).toMatchObject({ owner: true, gate });
      }
    }
    // The gate stands only in the task file (its Risk: line): the notice has the short reason.
    for (const gate of ["money", "paid-cost"] as const)
      for (const [risk, more] of [["", ""], ["code", ""], ["", NEED], [gate, NEED]] as const) {
        const [q] = r20(queueHold(`owner gate: ${GATE_LABEL[gate]}`, more), risk, "Clean the old exports") as [AskQuestion];
        expect([gate, risk, more, q.gate, q.cardGate]).toEqual([gate, risk, more, gate, undefined]);
        expect(classifySet([q])).toMatchObject({ owner: true, gate });
      }
  }, 30_000);

  test("a held card that names a trading control keeps the trading label", () => {
    const TRADING = /^(?:live-orders|trading|risk)$/, money = parkHold(GATE_LABEL.money!, "money");
    for (const [note, risk, t, more] of [
      [queueHold(parkHold(GATE_LABEL["live-orders"]!, "arming")), "", "Clean the old exports", {}],
      [queueHold(parkHold(GATE_LABEL.risk!, "risk-settings")), "", "Clean the old exports", {}],
      [queueHold(money), "", "Raise the daily loss limit", {}],
      [queueHold(money), "money", "Clean the old exports", { stack: "vertex" }],
      [queueHold(money), "", "Clean the old exports", { gateSeen: ["trading"] }],
      [`${queueHold(money)} Then arm the node.`, "", "Clean the old exports", { task: "/nonexistent/t.md" }],
      [queueHold(money, " The card field rigNeed could not be set to: the kill switch page."), "", "Clean the old exports", {}],
      [queueHold(money).replace("(sweep cap)", "(arm the node)"), "", "Clean the old exports", {}],
      // A failed card field keeps the hand-off text of a notice with another gate too.
      [queueHold(`owner gate in a park note: ${GATE_LABEL.harness}`, " The card field rigNeed could not be set to: the signed-in Chrome.").replace("(sweep cap)", "(arm the node)"), "", "Clean the old exports", {}],
      // The hint of another gate, and the same words outside the notice, are no hint.
      [queueHold("owner gate in a park note: money movement (record it: mc field job-host.v2 risk arming)"), "", "Clean the old exports", {}],
      [`${PAY} Record it: raise the risk.`, "", "Clean the old exports", {}],
    ] as const) {
      const [q] = r20(note, risk, t, more) as [AskQuestion];
      expect([note, t, q.gate, q.cardGate]).toEqual([note, t, expect.stringMatching(TRADING), undefined]);
      expect(classifySet([q]).owner).toBe(true);
    }
  }, 30_000);

  test("mc keeps the gate of the hold notice on the card, not a trading mark; the next note does not lose it", () => {
    const py = `import json, sys; sys.path.insert(0, "scripts"); import mc_gates as g
out = []
for n in json.loads(sys.argv[1]):
    it = {"id": "job-host.v2", "t": "Clean the old exports", "n": n}
    g.keep_gates(it); it["n"] = "Go on"
    out.append([it.get("gateSeen"), g.approval_block(it)[0]])
print(json.dumps(out))`;
    const notes = [
      ...HELD.map(([gate, value]) => queueHold(parkHold(GATE_LABEL[gate]!, value))), queueHold(`owner gate: ${GATE_LABEL.money}`, NEED),
      // The other reasons with such a card field have no gate word of their own: the notice keeps the mark that it had.
      queueHold("needs secrets/sign-in not on the rig", NEED), queueHold("owner gate in a park note: turning on real calls, texts or emails to the public", NEED),
    ];
    const r = Bun.spawnSync(["python3", "-c", py, JSON.stringify(notes)], { cwd: ROOT });
    const NO = (gate: string) => expect.arrayContaining([gate]); // "could not be set" also reads as a no of the owner, as before
    expect(JSON.parse(r.stdout.toString())).toEqual([...HELD.map(([gate]) => [[gate], gate]), [NO("money"), "money"], [NO("risk"), "risk"], [NO("risk"), "risk"]]);
  });

  test("title order words in a question, a decided line and a test cleanup", () => {
    for (const t of TITLE_TEXTS) expect([t, tradingGateInText(t)?.gate]).toEqual([t, "title-order"]);
    for (const t of REAL_ORDERS) expect([t, tradingGateInText(t)?.gate]).toEqual([t, expect.stringMatching(/^(?:live-orders|trading|risk)$/)]);
    const ask = (question: string): AskQuestion => ({ id: "a", question, options: ["Yes", "No"], recommended: 0, multi: false });
    for (const [t, gate] of [
      ["Submit the title order again?", "title-order"], ["Submit the title order and wire the earnest money?", "title-order"], ["Submit the title order and drop title_orders?", "title-order"],
      ["Submit the title order and pay the invoice?", "money"], ["Submit the title order with the new API key?", "security"], ["Submit the title order and delete the old one?", "deletion"], ["Submit the title order and run migration 0040 on production?", "database"],
      ["Submit the title order and the SPY order?", "live-orders"], ["Submit the title order and after that today the SPY order?", "live-orders"], ["Submit a limit order for the title insurer shares?", "live-orders"],
      ["Submit the title order and resume Vertex?", "trading"], ["Submit the title order and start trading?", "trading"], ["Submit the title order and arm the node?", "live-orders"],
    ] as const)
      expect([t, decide(ask(t))]).toMatchObject([t, { kind: "owner", gate }]);
    const decided = (question: string, why = "It is ready") => gateOfDecision({ question, choice: "Yes", why, options: [] })?.gate;
    expect(decided("Submit the title order now?")).toBe("title-order");
    expect(decided("Submit the title order now?", "The invoice is paid")).toBe("money");
    expect(decided("Submit the orders now?", "The title order is done")).toBe("live-orders");
    // A text without an owner gate gets none from the title order.
    expect(decided("Which color does the title order list have?")).toBeUndefined();
    expect(decide(ask("Show the contract date in the title order list?")).kind).toBe("pick");
    expect(devDetail("Delete the title orders of the e2e test?")).toBe(false);
  });

  test("scripts/mc_gates.py reads title-company orders the same way", () => {
    const words = [...TITLE_TEXTS, ...REAL_ORDERS, "Sort order", "mock_title ORDER", "titleOrderId", "title-orders", "Closing: submit the title order", "# Submit title orders\nFlow: full", "the title companies’ orders"];
    const py = `import json, sys; sys.path.insert(0, "scripts"); import mc_gates as g
print(json.dumps([[g.without_title_orders(w), bool(g._trading_hit(g.without_title_orders(w))), bool(g._trading_hit(w))] for w in json.loads(sys.argv[1])]))`;
    const r = Bun.spawnSync(["python3", "-c", py, JSON.stringify(words)], { cwd: ROOT });
    expect(JSON.parse(r.stdout.toString())).toEqual(words.map((w) => [withoutTitleOrders(w), ![undefined, "title-order"].includes(tradingGateInText(w)?.gate), !!tradingGateInText(w)]));
  });

  test("scripts/mc_gates.py reads the same trading words", () => {
    const words = ["Kill-Switch off", "killSwitch", "IBKillSwitch off", "APIKey", "risk_settings", "max_daily_loss", "ﬁx the ORDERS", "in order to publish", "Sort order", "Keep AWS", "engine deploy", "Set DRY_RUN to false", "VaR limit", "Resume Vertex", "go-live", "Move the host"];
    const py = `import json, sys; sys.path.insert(0, "scripts"); import mc_gates as g
print(json.dumps([[g.plain_words(w), bool(g._trading_words()[1].search(g.plain_words(w)))] for w in json.loads(sys.argv[1])]))`;
    const r = Bun.spawnSync(["python3", "-c", py, JSON.stringify(words)], { cwd: ROOT });
    expect(JSON.parse(r.stdout.toString())).toEqual(words.map((w) => [plainWords(w), TRADING_CONTROL.test(plainWords(w))]));
  });

  test("the option names each approvable gate as scripts/mc_gates.py does", () => {
    const r = Bun.spawnSync(["python3", "-c", `import json, sys; sys.path.insert(0, "scripts"); import mc_gates as g; print(json.dumps(g.GATE_LABEL))`], { cwd: ROOT });
    expect(JSON.parse(r.stdout.toString())).toMatchObject(APPROVABLE_GATES);
    expect(GATE_LABEL).toMatchObject(APPROVABLE_GATES);
    expect(GATE_LABEL).toMatchObject(JSON.parse(r.stdout.toString()));
    expect(Object.keys(APPROVABLE_GATES)).not.toContain("database");
  });

  test("a real choice stays an owner menu", () => {
    const qs = r20("Needs owner approval. Owner decision: use plan A or plan B.");
    expect(qs[0]!.options.slice(0, 2)).toEqual(["Use plan A", "Plan B"]);
    expect(cardGateId(qs)).toBeNull();
    expect(classifySet(qs).owner).toBe(true);
  });

  test("the flag approves no other question, and the marked gate alone still asks", () => {
    const [q] = r20(PAY) as [AskQuestion];
    const others: AskQuestion[][] = [
      [{ ...q, cardGate: undefined }],
      [{ ...q, question: "[job-host.v2] Approve $20 a month for the plan?" }],
      [{ ...q, question: q.question.replace("[job-host.v2] ", "") }],
      [{ ...q, options: ["Approve: go ahead", "Buy it now", q.options[2]!] }],
      [{ ...q, options: ["Pay $20", "Keep it parked", q.options[2]!] }],
      [{ ...q, multi: true }],
      [q, q],
    ];
    // Review of !326: the first option names the marked gate in the fixed words only, and a description cannot carry a control.
    for (const gate of ["arm the live node and raise the daily loss limit", "change AGENTS.md harness rules", "plan A for $20 or plan B for $900", "money movement"])
      others.push([{ ...q, options: [`Approve: go ahead (owner gate: ${gate})`, "Keep it parked", q.options[2]!] }]);
    for (const set of others) expect(cardGateId(set)).toBeNull();
    expect(classifySet([{ ...q, descriptions: ["Disables the kill switch and places live orders", "", ""] }], { cardGate: "job-host.v2" }).owner).toBe(true);
    expect(classifySet([q]).owner).toBe(true);
  });

  test("kill switch, unreadable tracker and burst limit keep the menu", () => {
    const qs = r20(PAY);
    for (const ctx of [{ off: true }, { cardUnknown: true }, { burst: true }]) expect(classifySet(qs, { cardGate: "job-host.v2", ...ctx }).owner).toBe(true);
  });

  test("the card itself can refuse: errand, owner field, gate card, live or finished card, approved before", () => {
    expect(cardGateAllowed({ id: "a", s: "backlog", tags: ["infra"] })).toBe(true);
    for (const it of [undefined, { tags: ["owner-manual"] }, { tags: ["macos-manual"] }, { owner: true }, { gate: "yes" }, { t: "Gate: money" }, { s: "running" }, { s: "done" }, { autoApproved: "x" }])
      expect(cardGateAllowed(it)).toBe(false);
  });

  test("the answer turn says what is approved and what still needs an ask", () => {
    const qs = r20(PAY);
    const text = answersText({ questions: qs, answers: { [qs[0]!.id]: [qs[0]!.options[0]!] } }, true, CARD_GATE_HEADER);
    expect(text).toContain("never counts as owner approval to pay money, set a budget, arm or place orders, change risk settings, delete data");
    expect(text).toContain("Approve: go ahead (owner gate: new paid costs)");
  });

  test("approvedCard: only for its own card and a readable tracker", () => {
    const qs = r20(PAY);
    const items = () => [{ id: "job-host.v2", s: "backlog" }];
    expect(approvedCard(qs, undefined, items)).toBe("job-host.v2");
    expect(approvedCard(qs, "job-host.v2", items)).toBe("job-host.v2");
    expect(approvedCard(qs, "other", items)).toBeUndefined();
    expect(approvedCard(qs, undefined, () => null)).toBeUndefined();
    expect(approvedCard(qs, undefined, () => [])).toBeUndefined();
  });

  test("R20 reads a \"Not now\" that the ask store keeps without an answer", () => {
    const dir = mkdtempSync(join(tmpdir(), "gateno-"));
    const it = { id: "job-host.v2", t: "Move the job host", s: "backlog", risk: "paid-cost", n: PAY };
    const store = new AskStore(dir);
    const set = store.create("c1", [{ id: "a", question: "Buy the plan?", options: ["Yes", "Other"], multi: false }]);
    store.setCard(set.setId, it.id);
    store.recordMessage(set.setId, 0, "601");
    const refused = () => {
      const py = `import importlib.machinery, importlib.util, json, sys
sys.path[:0] = ["kit/bin", "scripts"]
l = importlib.machinery.SourceFileLoader("ac", "kit/bin/mc-autoclear")
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("ac", l)); l.exec_module(m)
print(m._refused(json.loads(sys.argv[1])))`;
      return Bun.spawnSync(["python3", "-c", py, JSON.stringify(it)], { cwd: ROOT, env: { ...process.env, OMP_BOT_STATE_DIR: dir, MC_BOT_STATE_DIR: dir } }).stdout.toString().trim();
    };
    expect(refused()).toBe("False");
    store.touch(["601"]);
    expect(refused()).toBe("True");
  });

  test("the bot's answer repair never moves an auto-approved card", () => {
    const store = new AskStore();
    const sets: [string, AskQuestion[]][] = [["job-host.v2", r20(PAY)], ["other", [{ id: "a", question: "Rebase?", options: ["Yes", "Other"], multi: false }]]];
    for (const [card, qs] of sets) {
      const s = store.create("c1", qs);
      store.setCard(s.setId, card);
      store.answerAuto(s.setId, { [qs[0]!.id]: [qs[0]!.options[0]!] });
    }
    expect(store.answeredCards().map((x) => x.card)).toEqual(["other"]);
  });

  test("Reverse ends the release first and keeps the note; other decisions as before", () => {
    const set = (note: string) => ["set", "c", "waiting", note, "--action", "Pick in the reversed menu"];
    expect(reverseArgs("c", "u", { n: "Do the work" })).toEqual([["field", "c", "autostart", "-"], ["q", "c", "u"], set("↩️ owner reversed the auto-decision. Before: Do the work")]);
    expect(reverseArgs("c", "u")).toEqual([["q", "c", "u"], set("↩️ owner reversed the auto-decision")]);
  });
});
