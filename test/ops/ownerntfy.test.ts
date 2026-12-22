import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshSecretValues } from "../../src/core/redact.ts";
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
  const url = "https://discord.com/channels/1450000000012582912/1450000000029360128/1450000001543503872";
  expect(cleanAction(url)).toBe(url);
  expect(cleanAction("https://example.test/cb?token=secret123")).toBe("[redacted credential URL]");
  expect(cleanAction("\u200b   \t")).toBe("Open Discord and answer it");
  expect(cleanAction("\u200b   \t", 400, "Open ✅-finished-jobs in Discord")).toBe("Open ✅-finished-jobs in Discord");
});

test("cleanSummary and cleanAction redact provider tokens, webhooks, one-time URLs, ?pass=, PII, PEM tails, and runtime secrets", () => {
  refreshSecretValues(["SyntheticRuntimeSecret42XYZ"], { includeKnownSecrets: false });
  try {
    expect(cleanSummary("Token MTIzNDU2Nzg5MDEyMzQ1Njc4OTAxMjM0.GhIjKl.abcdefghijklmnopqrstuvwxyz0 ok")).not.toContain("MTIzNDU2");
    expect(cleanSummary("Hook https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")).toBe("Hook [redacted credential URL]");
    const fakeGlpat = ["glpat", "AbCdEfGhIjKl" + "MnOpQrStUvWx"].join("-");
    const fakeSsn = ["123", "45", "6789"].join("-");
    const fakeAcct = "DU" + "1234567";
    expect(cleanSummary(`GitLab ${fakeGlpat}`)).not.toContain("glpat-");
    expect(cleanSummary("Key unr_sk_AbCdEfGhIjKlMnOpQrStUvWxYz")).not.toContain("AbCdEfGhIjKl");
    expect(cleanSummary("Drop https://omarchy-rig.ts.net/secret-drop/AbCdEf1234567890")).toBe("Drop [redacted credential URL]");
    expect(cleanSummary("Setup https://omarchy-rig.ts.net/firstmate/setup/AbCdEf1234567890")).toBe("Setup [redacted credential URL]");
    expect(cleanSummary("Link https://example.com/cb?pass=MySuperSecret99")).toBe("Link [redacted credential URL]");
    expect(cleanSummary(`SSN ${fakeSsn} and acct ${fakeAcct}`)).not.toMatch(new RegExp(`${fakeSsn}|DU123`));
    expect(cleanSummary("MIIEpAIBAAKCAQEA1234567890abcdef\n-----END RSA PRIVATE KEY-----")).not.toContain("MIIEpAIBAAK");
    expect(cleanSummary("Using SyntheticRuntime\u200bSecret42XYZ in config")).not.toContain("SyntheticRuntime");

    expect(cleanAction("https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")).toBe("[redacted credential URL]");
    expect(cleanAction("https://omarchy-rig.ts.net/secret-drop/AbCdEf1234567890")).toBe("[redacted credential URL]");
    expect(cleanAction("https://omarchy-rig.ts.net/firstmate/setup/AbCdEf1234567890")).toBe("[redacted credential URL]");
    expect(cleanAction("https://example.com/cb?pass=MySuperSecret99")).toBe("[redacted credential URL]");
  } finally {
    refreshSecretValues([], { includeKnownSecrets: false });
  }
});

test("under bun test, no push without an injected runner and file", () => {
  expect(process.env.NODE_ENV).toBe("test");
  expect(ownerNtfy("ask:guard", "input", "x", undefined)).toBe(false);
});
