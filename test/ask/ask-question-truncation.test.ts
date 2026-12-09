// Card ask-question-truncation (owner 2026-11-27): an owner question is never cut mid-text.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { extractAsk, MAX_QUESTION_CHARS, shortLabel } from "../../src/ask/ask.ts";
import { prepareOutbound } from "../../src/format/outbound.ts";

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

test("a 1500-char question parses and renders in full across messages", () => {
  const q = `${words(400)}`.slice(0, 1499).replace(/\S*$/, "").trim() + " end?";
  expect(q.length).toBeGreaterThan(1400);
  const a = extractAsk("x\n```ask\n" + JSON.stringify({ questions: [{ id: "a", question: q, options: ["A", "B"] }] }) + "\n```");
  expect(a.questions?.[0]?.question).toBe(q);
  // Same shape as sendQuestions: the question is message content; long content is split, never cut.
  const parts = prepareOutbound(`❓ ${q}\n\n1. A\n2. B`).messages.map((m) => m.content);
  expect(parts.every((p) => p.length <= 2000)).toBe(true);
  const joined = parts.join(" ").replace(/\s+/g, " ");
  for (const w of q.split(" ")) expect(joined).toContain(w);
});

test("an over-cap question is rejected, never sliced", () => {
  const a = extractAsk("```ask\n" + JSON.stringify({ questions: [{ question: "x ".repeat(MAX_QUESTION_CHARS), options: ["A", "B"] }] }) + "\n```");
  expect(a.questions).toBeNull();
  expect(a.error).toContain("never cut");
});

test("shortLabel cuts at a word boundary with an ellipsis; the full text stays in content", () => {
  const full = "[card-start-loopback-header-forge] tailscale serve sets that header, but any local process can send it too";
  const l = shortLabel(full, 45);
  expect(Array.from(l).length).toBeLessThanOrEqual(45);
  expect(l.endsWith("…")).toBe(true);
  const stem = l.slice(0, -1);
  expect(full.startsWith(stem)).toBe(true);
  expect(full[stem.length]).toBe(" "); // ends on a whole word
  expect(shortLabel("short", 45)).toBe("short");
});

test("fm-autoclear R20 and fm_decisions keep the whole card note in the question", () => {
  const note = "Found by x. " + words(120) + " any local process can send it too. Owner gate: security.";
  const py = `
import json, sys, importlib.util, importlib.machinery
sys.path.insert(0, "scripts")
import fm_decisions
b = [${JSON.stringify(note)} + " → How?"]
t = fm_decisions.ask_text("c1", b)
q = json.loads(t.split("\`\`\`ask\\n")[1].split("\\n\`\`\`")[0])["questions"][0]["question"]
print(json.dumps(q))
`;
  const q = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }));
  expect(q).toContain("any local process can send it too.");
  expect(q.endsWith("How?")).toBe(true);
});

test("a tap on a long question keeps the whole question; the picked line goes to its own message", async () => {
  const { pickedUpdate } = await import("../../src/ask/askrows.ts");
  const content = `❓ ${"word ".repeat(398)}end?\n\n1️⃣ A`;
  const u = pickedUpdate(content, "✅ **Picked:** A");
  expect(u.content).toBe(content);
  expect(u.extra).toBe("✅ **Picked:** A");
  const s = pickedUpdate("❓ Q?\n\n1️⃣ A", "✅ **Picked:** A");
  expect(s.content).toBe("❓ Q?\n\n1️⃣ A\n\n✅ **Picked:** A");
  expect(s.extra).toBeUndefined();
});

test("a card note already stored cut goes back to its last full sentence with a card link", () => {
  const py = `
import json, sys
sys.path.insert(0, "scripts")
import fm_decisions as d
n = "Found by x (2026-11-27). tailscale serve sets that header, but any local process can send it too. A test showed the port is reachable (no forged request was sent). POST /firstmate/card-start needs only that header  | Checked: scripts/fm_isolate.py has no"
long = "First sentence here. " + "word " * 600
print(json.dumps([d.whole_note(n, "c1"), d.whole_note("Pick A or B?", "c1"), d.whole_note("no punctuation at all", "c1"), d.whole_note(long, "c1", 300)]))
`;
  const [cutNote, whole, plain, long] = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }));
  expect(cutNote).toBe("Found by x (2026-11-27). tailscale serve sets that header, but any local process can send it too. A test showed the port is reachable (no forged request was sent). (note shortened; full card: https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=c1)");
  expect(whole).toBe("Pick A or B?");
  expect(plain).toBe("no punctuation at all");
  expect(long.length).toBeLessThan(400);
  expect(long).toContain("(note shortened; full card:");
  expect(long).not.toMatch(/wor \(note/);
});

test("receipt bullets keep a question without '?', and abbreviations are no sentence end", () => {
  const py = `
import json, sys
sys.path.insert(0, "scripts")
import fm_decisions as d
b = "The deploy finished and the canary looks healthy on all hosts. Should we promote it to prod now or wait a day"
t = d.ask_text("c1", [b])
q = json.loads(t.split("\`\`\`ask\\n")[1].split("\\n\`\`\`")[0])["questions"][0]["question"]
print(json.dumps([q, d.whole_note("A complete first sentence here. Use the e.g. form here", "c1")]))
`;
  const [q, abbr] = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }));
  expect(q).toBe("[c1] The deploy finished and the canary looks healthy on all hosts. Should we promote it to prod now or wait a day");
  expect(abbr).toBe("A complete first sentence here. (note shortened; full card: https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/?item=c1)");
});

test("notes ending in a ] marker, a URL, a path or ')' stay whole", () => {
  const py = `
import json, sys
sys.path.insert(0, "scripts")
import fm_decisions as d
ns = ["Fix it first. Then ship [parked blocker removed: x-1]", "Fix it first. See https://example.com/a/b", "Fix it first. Edit scripts/fm_isolate.py", "Fix it first. Then ship (see card bwrap-loopback-filter)"]
print(json.dumps([d.whole_note(n, "c1") for n in ns] + ns))
`;
  const out = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }));
  expect(out.slice(0, 4)).toEqual(out.slice(4));
});

test("note writers cap at a sentence or word, never mid-word", () => {
  const py = `
import json, sys
sys.path.insert(0, "scripts")
import fm_decisions as d
a = "Short sentence one. " * 20 + "tail words go on and on " * 20
b = "x" * 10 + " " + "longword " * 100
print(json.dumps([d.fit(a, 560), d.fit(b, 560), d.fit("small", 560)]))
`;
  const [a, b, s] = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }));
  expect(a.length).toBeLessThanOrEqual(562);
  expect(a.endsWith("one. …")).toBe(true);
  expect(b.endsWith("longword…")).toBe(true);
  expect(s).toBe("small");
});
