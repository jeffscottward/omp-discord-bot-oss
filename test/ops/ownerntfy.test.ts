import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanAction, cleanSummary, ownerNtfy } from "../../src/ops/ownerntfy.ts";


test("one push per key, persisted across calls (restart)", () => {
  const file = join(mkdtempSync(join(tmpdir(), "ntfy-")), "sent.json");
  const calls: string[][] = [];
  const run = (_b: string, a: string[]) => void calls.push(a);
  expect(ownerNtfy("ask:1", "input", "Pick a plan?", "https://discord.com/channels/1/2/3", { file, run })).toBe(true);
  expect(ownerNtfy("ask:1", "input", "Pick a plan?", undefined, { file, run })).toBe(false);
  expect(ownerNtfy("approval:x", "approval", "Approve x", undefined, { file, run })).toBe(true);
  expect(calls.length).toBe(2);
  expect(calls[0]).toEqual([
    "--kind", "input",
    "--workspace", "FIRSTMATE",
    "--tab", "Needs you",
    "--summary", "Pick a plan?",
    "--action", "https://discord.com/channels/1/2/3",
  ]);
  expect(calls[1]).toContain("Open Discord and answer it"); // the sender requires --action for input/approval
});

test("summary preserves bullets, neutralizes control/bidi chars, redacts before word-boundary truncation", () => {
  expect(cleanSummary("**Acct** 123456789\n- next\titem\u202e")).toBe("Acct …\n- next item");
  expect(cleanSummary("a".repeat(700)).length).toBe(600);
  expect(cleanSummary("Alpha beta gamma delta epsilon zeta", 24)).toBe("Alpha beta gamma delta…");
  const boundarySecret = `${"x".repeat(585)} sk-\u200bsyntheticBoundarySecret12345678`;
  expect(cleanSummary(boundarySecret, 600)).not.toContain("syntheticBoundary");
  expect(cleanSummary("Heading\n---\nBody\n===")).toBe("Heading\n\nBody");
  // cleanAction preserves Discord snowflake IDs, redacts credentials, and falls back when empty
  const url = "https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001535115264";
  expect(cleanAction(url)).toBe(url);
  expect(cleanAction("https://example.test/cb?token=secret123")).toBe("[redacted credential URL]");
  expect(cleanAction("\u200b   \t")).toBe("Open Discord and answer it");
});

test("under bun test, no push without an injected runner and file", () => {
  expect(process.env.NODE_ENV).toBe("test");
  expect(ownerNtfy("ask:guard", "input", "x", undefined)).toBe(false);
});
