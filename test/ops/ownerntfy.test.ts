import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redactText, refreshSecretValues } from "../../src/core/redact.ts";
import { cleanAction, cleanSummary, ownerNtfy, redactSecrets } from "../../src/ops/ownerntfy.ts";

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
    "--workspace", "Chief",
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
  const url = "https://discord.com/channels/1450000000016777216/1450000000037748736/1450000001551892480";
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
    expect(cleanSummary("Using SyntheticRuntime\x00Secret42XYZ in config")).not.toContain("SyntheticRuntime");
    expect(cleanSummary("Encoded https://example.com/cb?%74oken=SuperSecret99")).toBe("Encoded [redacted credential URL]");
    expect(cleanSummary("Ctrl https://example.com/cb?to\x00ken=MySecret123")).toBe("Ctrl [redacted credential URL]");
    expect(cleanSummary("EncDrop https://omarchy-rig.ts.net/%73ecret-drop/AbCdEf1234567890")).toBe("EncDrop [redacted credential URL]");

    expect(cleanAction("https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")).toBe("[redacted credential URL]");
    expect(cleanAction("https://omarchy-rig.ts.net/secret-drop/AbCdEf1234567890")).toBe("[redacted credential URL]");
    for (const n of ["firstmate", "chief"]) expect(cleanAction(`https://omarchy-rig.ts.net/${n}/setup/AbCdEf1234567890`)).toBe("[redacted credential URL]");
    expect(cleanAction("https://example.com/cb?pass=MySuperSecret99")).toBe("[redacted credential URL]");
    expect(cleanAction("https://example.com/cb?%74oken=SuperSecret99")).toBe("[redacted credential URL]");
    expect(cleanAction("https://example.com/cb?to\x00ken=MySecret123")).toBe("[redacted credential URL]");
    // Diff/list/punctuation prefixes and adjacent glued URLs without whitespace
    expect(cleanSummary("+https://user:SuperPass99@private.example/repo")).not.toContain("SuperPass99");
    expect(cleanSummary("-https://example.com/cb?%74oken=SuperSecret99")).not.toContain("SuperSecret99");
    expect(cleanSummary("1.https://example.com/cb?sig=SuperSecret99")).not.toContain("SuperSecret99");
    expect(cleanSummary("+https://omarchy-rig.ts.net/%73ecret-drop/AbCdEf123456")).not.toContain("AbCdEf123456");
    expect(cleanSummary("See https://safe.example/ok,https://mySecretToken@private.example/repo")).not.toContain("mySecretToken");
    expect(cleanSummary("See 'https://safe.example/ok','https://mySecretToken@private.example/repo'")).not.toContain("mySecretToken");
    expect(cleanSummary("[ok](https://safe.example/ok)[auth](https://mySecretToken@private.example/repo)")).not.toContain("mySecretToken");
    expect(cleanSummary("See https://safe.example/ok?a=1,https://omarchy-rig.ts.net/%73ecret-drop/AbCdEf123456")).not.toContain("AbCdEf123456");
    expect(cleanAction("open -https://user:SuperPass99@private.example/repo")).not.toContain("SuperPass99");
    expect(cleanSummary("https://u1:p1@localhosthttps://u2:p2@host")).not.toContain("u2:p2");
  } finally {
    refreshSecretValues([], { includeKnownSecrets: false });
  }
});

test("cleanSummary & cleanAction enforce UTF-16 length limits without splitting surrogates and stay O(N) on adversarial inputs", () => {
  const emojis = "🎉".repeat(700);
  const s = cleanSummary(emojis, 600);
  expect(s.length).toBeLessThanOrEqual(600);
  expect(s.isWellFormed()).toBe(true);
  const a = cleanAction(emojis, 400);
  expect(a.length).toBeLessThanOrEqual(400);
  expect(a.isWellFormed()).toBe(true);

  const t0 = performance.now();
  cleanSummary("a".repeat(20_000) + "." + "b".repeat(20_000), 600);
  cleanSummary("a.".repeat(10_000), 600);
  cleanSummary("-----BEGIN ".repeat(4_000) + "PRIVATE KEY", 600);
  cleanSummary("https://example.com/" + ")".repeat(20_000), 600);
  cleanSummary("AAAAAAAAAAAAAAAA\n".repeat(4_000), 600);
  cleanSummary("-----BEGIN CERTIFICATE-----\n" + ("A".repeat(64) + "\n").repeat(4_000) + "-----END CERTIFICATE-----", 600);
  cleanSummary(("A".repeat(64) + "\n").repeat(4_000) + "\n-----END PRIVATE KEY-----", 600);
  expect(performance.now() - t0).toBeLessThan(1_000);
});

test("under bun test, no push without an injected runner and file", () => {
  expect(process.env.NODE_ENV).toBe("test");
  expect(ownerNtfy("ask:guard", "input", "x", undefined)).toBe(false);
});

// Card ntfy-on-job-finish, review 2026-12-25: control chars are word boundaries, `'` is legal in a URL.
const FAKE_SECRET = ["zQ8vK3mPx7Lw", "2Nc9RtYb4HsD"].join("");

test("redactSecrets redacts a token glued to the previous word by a control char, and one split by it", () => {
  for (const ctrl of ["\x00", "\x01", "\x7f"]) {
    for (const token of [`sk-ant-${FAKE_SECRET}`, `ghp_${FAKE_SECRET}${FAKE_SECRET.slice(0, 12)}`, `Bearer ${FAKE_SECRET}`]) {
      expect(cleanSummary(`env dump HOME=/root${ctrl}${token} ok`)).not.toContain(FAKE_SECRET.slice(0, 8));
    }
  }
  expect(cleanSummary(`key sk-a\x00nt-${FAKE_SECRET}`)).not.toContain(FAKE_SECRET.slice(0, 8));
  expect(cleanSummary(`https://ok.io/a\x01Bearer ${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  expect(cleanSummary(`https://ok.io/a\x01?code=${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  expect(cleanSummary(`https://u:pw12345678@example.com/p,Bearer ${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  expect(cleanSummary(`\x1b[32msk-ant-${FAKE_SECRET}\x1b[0m`)).toBe("[redacted credential]");
  expect(cleanAction(`https://app.io/\x1b[32msk-ant-${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  expect(cleanSummary("one\x00two")).toBe("one two");
});

test("redactSecrets checks the whole URL past an apostrophe and with a long scheme", () => {
  expect(cleanSummary(`Reset https://app.io/O'Brien/reset?code=${FAKE_SECRET} ok`)).toBe("Reset [redacted credential URL] ok");
  expect(cleanSummary(`File https://b.example/f?name='a.pdf'&X-Amz-Signature=${FAKE_SECRET}`)).toBe("File [redacted credential URL]");
  expect(cleanAction(`https://app.io/O'Brien/reset?code=${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  expect(cleanSummary(`x ${"a".repeat(40)}://h.io/?code=${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
  expect(cleanSummary(`see 'https://app.io/?code=${FAKE_SECRET}' now`)).toBe("see '[redacted credential URL]' now");
  expect(cleanSummary("see 'https://app.io/O'Brien' now")).toBe("see 'https://app.io/O'Brien' now");
});

test("redactText redacts every line of a truncated PEM tail after a lone CR, U+2028 or U+2029", () => {
  const b64 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(2);
  const end = ["-----END", "PRIVATE KEY-----"].join(" ");
  for (const sep of ["\r", "\r\n", "\u2028", "\u2029"]) {
    expect(redactText(`50%${sep}${b64}\n${b64}\n${end} tail`).text).toBe(`50%${sep}[REDACTED-PRIVATE-KEY] tail`);
  }
});

test("a credential URL that ends in token_type=bearer does not hide the next secret or eat the next word", () => {
  const url = "https://app.io/cb#access_token=abc123&token_type=bearer";
  expect(cleanSummary(`${url}\npassword: ${FAKE_SECRET}`)).toBe("[redacted credential URL]\n[redacted credential]");
  expect(cleanSummary(`${url} Bearer ${FAKE_SECRET}`)).toBe("[redacted credential URL] [redacted credential]");
  expect(cleanSummary(`${url} please approve`)).toBe("[redacted credential URL] please approve");
  expect(cleanSummary(`https://admin:hunter2@example.com/auth/basic password: ${FAKE_SECRET}`)).toBe("[redacted credential URL] [redacted credential]");
});

test("the bearer rule leaves a label word to the label rules, so its value is redacted", () => {
  for (const pre of ["", "\x1b[1;36m", "Login ok\n"]) {
    for (const label of ["Bearer token: ", "Bearer token:\x1b[0m ", "Bearer token = ", "Bearer token is ", "Basic password: ", "Basic auth:", "Bearer access_token=", 'Bearer "token": ']) {
      expect(cleanSummary(`${pre}${label}${FAKE_SECRET}`)).not.toContain(FAKE_SECRET);
    }
  }
  expect(cleanSummary(`Bearer ${FAKE_SECRET}= ok`)).toBe("[redacted credential] ok");
});

test("card ntfy-on-job-finish-land: a value after a Bearer label word is redacted, on its line and on the next", () => {
  const V = "made-up-value-Zq81";
  for (const text of [
    // Open review finding on 3d33c2e7: `code=` alone is no label for the later rules.
    `Bearer\ncode=${V}`,
    `basic\nauth = ${V}`,
    `Bearer token: ${V}`,
    `Bearer verification code: ${V}`,
    `Bearer **code**: ${V}`,
    `Bearer\naccess token:\n${V}`,
    `Bearer token: password:\n${V}`,
    `Bearer token: Bearer\n${V}`,
    `Bearer token: my password\n= ${V}`,
    `https://example.test/?token=x,Bearer code: ${V}`,
    `Basic auth: bot. Bearer token: ${V}`,
    `Basic auth: admin:${V}`,
    `Bearer token: abc=${V}`,
  ]) {
    expect(redactSecrets(text), JSON.stringify(text)).not.toContain(V);
  }
  // Two labels on one line: no internal mark stays in the text.
  expect(cleanSummary("Bearer token is rotated and basic auth is off")).not.toMatch(/[\uE000-\uE002\uFFFD]/);
  // The next line stays when the label line has its value.
  expect(redactSecrets(`Bearer token: ${V}\n- 3 tests pass`)).toBe("[redacted credential]: [redacted credential]\n- 3 tests pass");
  expect(redactSecrets(`cookie: ${V}\n- 3 tests pass`)).toBe("[redacted credential]\n- 3 tests pass");
  expect(redactSecrets("https://example.test/docs?a=1 is live")).toBe("https://example.test/docs?a=1 is live");
});

test("card ntfy-on-job-finish-land: the extra passes never bring back what the basic rules redact", () => {
  const V = "Zq7vWx9Kp2Lm4Rt8";
  for (const text of [
    // The end of a credential URL can look like a label.
    `https://example.test/?code=${V}-otp: sent`,
    `See https://example.test/secret-drop/${V}-otp: expires soon`,
    // A cut color code takes the first letter of the next word.
    `\x1b[sk-${V}${V}`,
    `\x1b[password: ${V}`,
    `\x1b[31;Cookie: ${V}`,
    `\x1b[31mhttps://example.test/?token="${V}`,
    // A URL after `_`, and a label glued to a URL inside another URL.
    `_https://example.test/?password=correct ${V}`,
    `https://example.test/?a=1/https://u:p@example.com/**otp: ${V}`,
    // An auth word glued to a redacted URL must not take the label of the next value.
    `https://u:p@example.com/x,Bearer my-long-app-service-token: ${V}`,
    `https://u:p@example.com/x,Bearer token=\n${V}`,
    `https://u:p@example.com/x,Bearer bearer ${V}`,
    `https://u:p@example.com/x,Bearer ${V}`,
    // The basic pass reads a URL as it is: a decoded check would take the label at its end.
    `https://example.test/cb?%74oken=abc,password: ${V}`,
    `https://example.test/%73ecret-drop/abc;token: ${V}`,
    // A closing quote after a redacted URL must not break the quoted-value rules.
    `{"authorization": "${V} https://u:p@example.com'"}`,
    `credentials: "login ${V} at https://u:p@example.com'"`,
    `auth="https://example.test/?token=x' ${V}"`,
    // A key rule takes a part of what the Bearer rule wrote.
    `auth=Bearer code: ${V}`,
    `auth=Bearer\ncode=a!${V}`,
    `1://auth:ab@${V}`,
    `-----BEGIN ${"x ".repeat(45)}PRIVATE KEY-----\nshort ${V}\n-----END PRIVATE KEY-----`,
    `a${"1".repeat(40)}://bob:${V}"@example.com`,
  ]) {
    const out = redactSecrets(text);
    expect(out, JSON.stringify(text)).not.toContain(V);
    expect(out).not.toMatch(/[\uE000-\uE002]/);
  }
  // Lines can be joined and checked again: `token` must stay the label of the next value.
  expect(redactSecrets("https://u:p@example.com/a,Bearer token\nx")).toBe("[redacted credential URL] token\nx");
  expect(redactSecrets("https://u:p@example.com/x,basic passport\nAB123456")).not.toContain("AB123456");
  // The next line can be the label of a personal ID.
  expect(redactSecrets("secret=abc=\nPassport number\nXK48213")).toBe("[redacted credential]\nPassport number\n[REDACTED-ID]");
});

test("card ntfy-on-job-finish-land: the label rules stay linear on long input", () => {
  for (const unit of ["a-", "2-", "key-", "token-", "....", "1.", "token:\n", "basic ", "Bearer token: ", "token: x \n= ", "cookie:   ", "https://h.test/?token= ", "is\n", "x: \n"]) {
    const text = unit.repeat(Math.ceil(60_000 / unit.length));
    const t0 = performance.now();
    redactSecrets(text);
    expect(performance.now() - t0, JSON.stringify(unit)).toBeLessThan(1_500);
  }
  const t0 = performance.now();
  redactSecrets(`Bearer${" ".repeat(60_000)}x token:${" ".repeat(60_000)}\n`);
  expect(performance.now() - t0).toBeLessThan(1_500);
});
