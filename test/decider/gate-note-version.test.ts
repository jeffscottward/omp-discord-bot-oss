// Card gate-menu-shortened-note-same-text (2026-12-27): two notes of one card that differ only in the part the question
// leaves out are two decisions. The first approval must not answer the second menu, in any of the three repeat checks of the bot.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { extractAsk, type AskQuestion, type ClosedSet } from "../../src/ask/ask-parse.ts";
import { dropRepeatedQuestions } from "../../src/ask/ask-repeat.ts";
import { questionKey } from "../../src/ask/decider-format.ts";
import { findAnswered } from "../../src/ask/reask.ts";

/** The question as mc-autoclear posts it: r20 of the card, then ask_text. */
function menu(note: string): AskQuestion {
  const py = `
import importlib.machinery, importlib.util, json, sys
sys.path[:0] = ["kit/bin", "scripts"]
l = importlib.machinery.SourceFileLoader("ac", "kit/bin/mc-autoclear")
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("ac", l)); l.exec_module(m)
import mc_decisions
_, note, bullets, head, menu = m.r20({"id": "clean-table", "t": "Clean the table", "s": "backlog", "risk": "destructive", "n": sys.argv[1]}, [])[0][1]
menu = json.loads(menu)
print(mc_decisions.ask_text("clean-table", json.loads(bullets), "", head=head, options=menu["options"], gate=menu["gate"], card_gate=bool(menu.get("approve"))))`;
  const r = Bun.spawnSync(["python3", "-c", py, note], { cwd: join(import.meta.dir, "../..") });
  const { questions, error } = extractAsk(r.stdout.toString());
  if (!questions?.[0]) throw new Error(error ?? r.stderr.toString());
  return questions[0];
}

const CUT = "The table has old rows. Needs owner approval. Next step: drop the production table ";
const LONG = `${"The table has old rows. ".repeat(70)}Needs owner approval. `;

for (const [name, a, b] of [
  ["a note that ends without punctuation", `${CUT}leads`, `${CUT}customers`],
  ["such a note over 300 characters", `${"The table has old rows. ".repeat(15)}${CUT}leads`, `${"The table has old rows. ".repeat(15)}${CUT}customers`],
  ["a note over 1500 characters", `${LONG}Drop leads.`, `${LONG}Drop customers.`],
] as const)
  test(`${name}: the first approval answers only its own note`, () => {
    const [first, second] = [menu(a), menu(b)];
    expect(first.question).toContain("note shortened, version ");
    const now = Date.now();
    const answer = [first.options[0]!];
    const answered = [{ id: "d1", question: first.question, options: first.options, descriptions: first.descriptions, answer, channelId: "1", messageId: "10", answeredAt: now }];
    expect(findAnswered(first, answered, now)).not.toBeNull();
    expect(findAnswered(second, answered, now)).toBeNull();
    const closed = { setId: "s", channelId: "1", questions: [first], messageIds: { "0": "10" }, createdAt: now, closedAt: now, answeredAt: now, answered: true, reason: "answered", answers: { [first.id]: answer } } as unknown as ClosedSet;
    expect(dropRepeatedQuestions([first], [], [closed]).keep).toEqual([]);
    expect(dropRepeatedQuestions([second], [], [closed]).keep).toEqual([second]);
    expect(questionKey(first.question)).toBe(questionKey(first.question.replaceAll("rows. ", "rows.  ")));
    expect(questionKey(second.question)).not.toBe(questionKey(first.question));
  });
