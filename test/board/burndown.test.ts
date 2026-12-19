// Card backlog-burndown-autodecide (owner 2026-11-20): daily burn-down line, and the Python park-note gate words
// (scripts/fm_gates.py gate_in_text) read the same GATE_WORDS as the bot (src/decider.ts gateInText).
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { burndownLine, createdMs, GATE_WORDS, gateInText } from "../../src/ask/decider.ts";

const H = 3600_000;
const NOW = Date.parse("2026-11-21T09:00:00");
const SINCE = NOW - 24 * H;

describe("burndownLine", () => {
  const items = [
    { id: "a", s: "backlog", created: NOW - 2 * H, foundBy: "job-x" },
    { id: "b", s: "planned", created: NOW - 30 * H },
    { id: "c", s: "planned", risk: "arming", created: NOW - H },
    { id: "c2", s: "planned", hist: [{ cts: NOW - H }] },
    { id: "d", s: "done", doneAt: NOW - 3 * H, n: "🤖 closed by the auto-decider (card x): obsolete" },
    { id: "e", s: "done", doneAt: String(NOW - 4 * H), n: "receipt" },
    { id: "f", s: "done", doneAt: NOW - 40 * H },
    { id: "h", s: "backlog", risk: "copytrade", created: NOW - 50 * H },
    { id: "g", s: "running", hist: [{ cts: 1 }, { cts: 2 }, { cts: 3 }, { cts: 4 }, { cts: NOW - H }] },
  ];
  test("counts created, done, size and gate holds", () => {
    const r = burndownLine(items, 5, SINCE, NOW);
    expect(r.size).toBe(5);
    expect(r.text).toBe("📉 Burn-down 11-21: +2 created (1 by jobs), -2 done (1 closed or merged by 🤖); backlog + planned 5 (+0 since the last line); 1 held by an owner gate.");
  });
  test("first line has no baseline", () => {
    expect(burndownLine(items, undefined, SINCE, NOW).text).toContain("(first line)");
    expect(burndownLine(items, 3, SINCE, NOW).text).toContain("(+2 since the last line)");
  });
  test("createdMs: only the created field (hist is no creation record)", () => {
    expect(createdMs({ created: 5 })).toBe(5);
    expect(createdMs({ hist: [{ cts: 7 }] } as never)).toBe(0);
    expect(createdMs({})).toBe(0);
  });
});

describe("park-note gate words: Python matches the bot", () => {
  const texts = [
    "parked: needs a paid API plan first",
    "deferred until we have a new api key",
    "on hold: transfer funds to the new broker",
    "do not build yet; delete the old repo after",
    "parked until the loss limit is agreed",
    "later: re-arm the engine after the review",
    "Owner 11-16: parked, nothing will be built now",
    "research the put spread rule later",
    "parked: add a check to the harness",
  ];
  test("Python reads every six-gate GATE_WORDS entry (exact count) and compiles every entry including harness", () => {
    expect(GATE_WORDS.some(([k]) => k === "harness")).toBe(true);
    const want = GATE_WORDS.filter(([k]) => k !== "trading" && k !== "harness").length;
    const code = [
      "import re, sys",
      `sys.path.insert(0, ${JSON.stringify(join(import.meta.dir, "../../scripts"))})`,
      "import fm_gates",
      "w = fm_gates.gate_words()",
      "assert w is not None, 'fm_gates.gate_words() failed closed'",
      "src = open(fm_gates._decider_path(), encoding='utf-8').read()",
      "start = src.index('export const GATE_WORDS')",
      "blk = src[start:src.index('\\n];', start) + 1]",
      "seen = re.findall(r'(?m)^\\s*\\[\\s*\"([\\w-]+)\"\\s*,', blk)",
      "parsed = re.findall(r'\\[\"([\\w-]+)\",\\s*/(.*?)/([a-z]*)\\],[ \\t]*\\n', blk)",
      "assert len(parsed) == len(seen), f'parse mismatch {len(parsed)} != {len(seen)}'",
      "for kind, body, flags in parsed: re.compile(body, re.I if 'i' in flags else 0)",
      "assert any(kind == 'harness' for kind, _, _ in parsed), 'harness entry not parsed'",
      "print(len(w))",
    ].join("\n");
    const r = spawnSync("python3", ["-c", code], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(Number(r.stdout.trim())).toBe(want);
  });
  test("same gate (trading and harness families excluded) for every fixture", () => {
    const code = `import sys, json\nsys.path.insert(0, ${JSON.stringify(join(import.meta.dir, "../../scripts"))})\nimport fm_gates\nprint(json.dumps([ (fm_gates.gate_in_text(t) or [None])[0] for t in json.load(sys.stdin)]))`;
    const r = spawnSync("python3", ["-c", code], { input: JSON.stringify(texts), encoding: "utf8" });
    expect(r.status).toBe(0);
    const py = JSON.parse(r.stdout) as (string | null)[];
    const ts = texts.map((t) => {
      const g = gateInText(t);
      return g && g.gate !== "trading" && g.gate !== "harness" && g.gate !== "owner-fact" ? g.gate : null;
    });
    expect(py).toEqual(ts);
    expect(py.slice(0, 6)).toEqual(["paid-cost", "security", "money", "deletion", "risk", "live-orders"]);
    expect(py.slice(6)).toEqual([null, null, null]);
  });
});
