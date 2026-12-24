import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answersText, extractAsk, type AskQuestion } from "../../src/ask/ask-parse.ts";
import { APPROVABLE_GATES, approvedCard, CARD_GATE_HEADER, cardGateAllowed, cardGateId, cardGateOf, plainWords, reverseArgs, TRADING_CONTROL } from "../../src/ask/card-gate.ts";
import { AskStore } from "../../src/ask/ask.ts";
import { classifySet, GATE_LABEL } from "../../src/ask/decider.ts";

// Card gate-menu-auto-approve (owner 2026-12-23): a card gate with no real choice is approved, every other gate asks.
const ROOT = join(import.meta.dir, "../..");
/** The question exactly as fm-autoclear R20 posts it (kit/bin/fm-autoclear r20 + scripts/fm_decisions.py ask_text). */
function r20(note: string, risk = "paid-cost"): AskQuestion[] {
  const py = `
import importlib.machinery, importlib.util, json, sys
sys.path[:0] = ["kit/bin", "scripts"]
l = importlib.machinery.SourceFileLoader("ac", "kit/bin/fm-autoclear")
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("ac", l)); l.exec_module(m)
import fm_decisions
it = json.loads(sys.argv[1])
_, note, bullets, head, menu = m.r20(it, [])[0][1]
menu = json.loads(menu)
print(fm_decisions.ask_text(it["id"], json.loads(bullets), it["t"], head=head, options=menu["options"], gate=menu["gate"], card_gate=bool(menu.get("approve"))))`;
  const r = Bun.spawnSync(["python3", "-c", py, JSON.stringify({ id: "job-host.v2", t: "Move the job host", s: "backlog", risk, n: note })], { cwd: ROOT });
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

  test("scripts/fm_gates.py reads the same trading words", () => {
    const words = ["Kill-Switch off", "killSwitch", "IBKillSwitch off", "APIKey", "risk_settings", "max_daily_loss", "ﬁx the ORDERS", "in order to publish", "Sort order", "Keep AWS", "engine deploy", "Set DRY_RUN to false", "VaR limit", "Resume Vertex", "go-live", "Move the host"];
    const py = `import json, sys; sys.path.insert(0, "scripts"); import fm_gates as g
print(json.dumps([[g.plain_words(w), bool(g._trading_words()[1].search(g.plain_words(w)))] for w in json.loads(sys.argv[1])]))`;
    const r = Bun.spawnSync(["python3", "-c", py, JSON.stringify(words)], { cwd: ROOT });
    expect(JSON.parse(r.stdout.toString())).toEqual(words.map((w) => [plainWords(w), TRADING_CONTROL.test(plainWords(w))]));
  });

  test("the option names each approvable gate as scripts/fm_gates.py does", () => {
    const r = Bun.spawnSync(["python3", "-c", `import json, sys; sys.path.insert(0, "scripts"); import fm_gates as g; print(json.dumps(g.GATE_LABEL))`], { cwd: ROOT });
    expect(JSON.parse(r.stdout.toString())).toMatchObject(APPROVABLE_GATES);
    expect(GATE_LABEL).toMatchObject(APPROVABLE_GATES);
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
l = importlib.machinery.SourceFileLoader("ac", "kit/bin/fm-autoclear")
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("ac", l)); l.exec_module(m)
print(m._refused(json.loads(sys.argv[1])))`;
      return Bun.spawnSync(["python3", "-c", py, JSON.stringify(it)], { cwd: ROOT, env: { ...process.env, OMP_BOT_STATE_DIR: dir, FM_BOT_STATE_DIR: dir } }).stdout.toString().trim();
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
