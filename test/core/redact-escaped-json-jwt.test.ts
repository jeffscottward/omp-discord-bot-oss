import { expect, test } from "bun:test";
import { join } from "node:path";
import { redactString, redactText, replaceJwts } from "../../src/core/redact.ts";
import { redactTerminal } from "../../src/jobs/quickreply.ts";
import { redactMail } from "../../src/pfeed/mailredact.ts";
import { cleanAction, cleanSummary, redactSecrets } from "../../src/ops/ownerntfy.ts";
import { redact } from "../../src/security/redact.ts";

const V = "hunter2hunter2X";
const FAKE_JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJmYWtlIn0", "c2lnbmF0dXJlLWZha2U"].join(".");
const JWT_WITH_KEY = ["eyJhbGci-sk-AAAAAAAAAAAAAAAAAAAA", "eyJzdWIiOiJmYWtlIn0", "c2lnbmF0dXJl"].join(".");
/** JSON put into a string `depth` times. */
const nest = (value: unknown, depth: number): string => {
  let s = JSON.stringify(value);
  for (let i = 0; i < depth; i++) s = JSON.stringify(s);
  return s;
};
const unnest = (s: string, depth: number): unknown => {
  let v: unknown = s;
  for (let i = 0; i <= depth; i++) v = JSON.parse(v as string);
  return v;
};

test("a secret in escaped JSON is redacted at every depth, and the JSON stays valid", () => {
  const values = [V, `ab"${V}`, `${V}\\`, `a\\"b"${V}\\\\`, `it's ${V}`, `line\n${V}`, `x, "n": "${V}`];
  for (const key of ["secret", "api_key", "token", "x-api-key", "cookie", "Authorization", "password"]) {
    for (const value of values) {
      for (const depth of [1, 2, 3]) {
        const out = redactString(nest({ a: "keep", [key]: value, n: "after" }, depth));
        expect(out).not.toContain("hunter2");
        expect(unnest(out, depth)).toEqual({ a: "keep", [key]: "[REDACTED-SECRET]", n: "after" });
        expect(redactText(out)).toEqual({ text: out, redacted: [] });
      }
    }
  }
});

test("escaped JSON: hand-written, cut-off, mixed-quote and unquoted forms", () => {
  const cases = [
    `{\\"secret\\":\\"${V}\\"}`,
    `{\\"secret\\": \\"${V}`,
    `{\\"secret\\":\\"abc "${V}`,
    `{\\'secret\\':\\'${V}\\'}`,
    `{\\"secret\\":"${V}"}`,
    `{"secret":\\"${V}\\"}`,
    `{\\"secret\\":${V}}`,
    `export TOKEN=\\"${V}\\"`,
  ];
  for (const text of cases) {
    expect(redactString(text)).not.toContain("hunter2");
    for (const clean of [redactSecrets, cleanSummary, cleanAction]) expect(clean(text)).not.toContain("hunter2");
  }
  expect(redactString(`{\\"secret\\":\\"${V}\ncut off here\nnext line`)).toBe('{\\"secret\\":\\"[REDACTED-SECRET]\ncut off here\nnext line');
  // The string around it ends: that is where the value was cut off, and the rest of the outer JSON stays.
  expect(redactString(`{"password":"${V} token=\\"abcdefg"}`)).toBe('{"password":"[REDACTED-SECRET]"}');
  expect(redactString('{"msg":"run TOKEN=\\"abcdefgh","next":"keep me","ok":true}')).toBe(
    '{"msg":"run TOKEN=\\"[REDACTED-SECRET]","next":"keep me","ok":true}',
  );
  // An escaped value that is cut off must not keep a plain secret around it or after it readable.
  for (const text of [
    `{"password":"${V} token=\\"abc","ok":true}`,
    `{"password":"${V} token=\\"abcdefg" trailing}`,
    `{"log":"{\\"token\\":\\"abc","password":"p\\"${V}"}`,
    `{"log":"{\\"token\\":\\"","password":"p\\"${V}"}`,
  ]) expect(redactString(text)).not.toContain("hunter2");
  // A value split over the strings of one line (streamed parts).
  for (const text of [`[{"delta":"{\\"password\\":\\""},{"delta":"${V}\\"}"}]`, `["{\\"password\\":\\"hunt","er2${V}\\"}"]`]) {
    expect(redactString(text)).not.toContain("hunter2");
    expect(() => JSON.parse(redactString(text))).not.toThrow();
  }
  for (const depth of [1, 2, 3, 5, 6]) expect(redactSecrets(nest({ otp: "987654" }, depth))).not.toContain("987654");
  expect(redactSecrets('{\\"otp\\":\\"123456\\"}')).not.toContain("123456");
});

test("the escaped rule never takes a quote that a plain rule needs", () => {
  // Commit 130c8057 cut the line at the inner token label and showed the sid value.
  expect(redactSecrets(`{"cookie":"{\\"sid\\":\\"${V}\\",\\"token\\":\\"abc\\"}"}`)).not.toContain("hunter2");
  // Lists, objects and labels of more than one word; the text behind the value stays.
  for (const value of [`[\\"${V}\\",\\"b]\\"]`, `{\\"value\\":\\"${V}\\"}`, `\\"${V}\\"`, "123456"]) {
    const out = redactSecrets(`{\\"login code\\":${value},\\"n\\":1}`);
    expect(out).not.toMatch(/hunter2|123456|b]/);
    expect(out).toContain(',\\"n\\":1}');
  }
  expect(redactSecrets('{\\"key\\":\\"name\\",\\"author\\":\\"jeff\\"}')).toBe('{\\"key\\":\\"name\\",\\"author\\":\\"jeff\\"}');
  // A metadata label in a hidden value stays: the text from there on is cut from the push.
  expect(redactSecrets(`{\\"token\\":\\"abc Evidence: x\\"}\n${V}`)).toContain("Evidence:");
});

test("every name that is hidden in plain JSON is hidden in escaped JSON, and the whole value goes", () => {
  for (const key of ["secret_value", "api_key_id", "password_hash", "authHeader", "DB_PASSWORD_PROD", "Bearer token", "api key", "private key"]) {
    for (const depth of [1, 2, 3, 4]) expect(redactSecrets(nest({ [key]: V }, depth))).not.toContain("hunter2");
  }
  // The start of the value is a token that another rule redacts.
  const aws = "AKIA" + "A".repeat(16);
  for (const clean of [redactString, redactSecrets]) expect(clean(`{\\"secret\\":\\"${aws}:${V}\\"}`)).not.toContain("hunter2");
});

test("filters with more rules behind the core rules keep every label for them", () => {
  expect(redactMail(`{\\"credential\\":\\"your verification code\\",\\"v\\":\\"${V}\\"}`).text).not.toContain("hunter2");
  expect(redactMail(`{\\"secret\\":\\"${V}\\"}`).text).not.toContain("hunter2");
  const log = redact(`{\\"secret\\":\\"rotate the token:\n${V}`, { plain: true }).text;
  expect(redactTerminal(log)).not.toContain("hunter2");
});

test("a value on the line after its label is hidden", () => {
  for (const text of [
    `api_key:\n${V}`,
    `Password:\n${V}\nTests pass.`,
    `**New token:**\n${V}`,
    `New token:\n\`\`\`\n${V}\n\`\`\``,
    `client secret =\n- ${V}`,
    `Passphrase:**\n${V}`,
    `api_key:\nmy-secret-${V}`,
    `api_key:\n1. ${V}`,
    `Authorization:\n${V}`,
    `api_key:\n${V}2z9 on staging`,
    `DB_PASSWORD:\nP@ss:${V}=1x`,
  ]) {
    expect(redactSecrets(text)).not.toContain("hunter2");
  }
  expect(redactSecrets(`Password:\n${V}\nTests pass.`)).toContain("\nTests pass.");
  for (const rest of ["step-2 login\nok", "12 of 14 tests pass", "All tests are green"]) expect(redactSecrets(`Fixed api_key:\n${rest}`)).toContain(rest);
  // The next line holds a label itself.
  expect(redactSecrets(`api_key:\n{\\"id\\":\\"a1b2c3d4\\",\\"secret\\": \\"correct horse ${V}\\"}`)).not.toContain("hunter2");
  for (const text of ["Basic auth: staging-pass-", "Basic auth: admin:", "Bearer token: tokenfob", "New bearer token: my-token-"]) expect(redactSecrets(text + "9f" + V)).not.toContain("hunter2");
  // The internal marks never come from the input.
  expect(redactSecrets(`done\uFDD0Bearer ${V} \uFDD1x`)).toBe("done\uFFFD[redacted credential] [redacted credential]");
  expect(cleanSummary(`Deployed\uFDD1Evidence: x`)).toBe("Deployed\uFFFDEvidence: x");
  // Both quotes of a longer value stay for the rule that hides it.
  expect(cleanSummary(cleanSummary(`Staging credentials: "admin / ${V}\nBasic auth: API token:**\n\n${V}"`).replace(/\s+/g, " "))).not.toContain("hunter2");
});

test("the token rules match the same text as the regex they replace", () => {
  const re = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g;
  const parts = ["eyJ", "eyJ", "-", ".", ".", "_", "a", "A1a", "sk-", "sk-aaaaaaaaaaaaaaaa", "ghp_" + "a".repeat(20), " ", "/"];
  let seed = 11;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 30_000; i++) {
    const text = Array.from({ length: 3 + next(12) }, () => parts[next(parts.length)]!).join("");
    // The core rules run after the replaced regex.
    expect(redactSecrets(text)).toBe(redactString(text.replace(re, "[redacted credential]")));
  }
});

test("escaped JSON without a secret stays as it is", () => {
  for (const text of [
    nest({ author: "someone", tokens: "123456", secretary: "Jane Doe", note: "all tests are green" }, 1),
    nest({ token: "", secret: null, password: "abc" }, 2),
    "path C:\\\\tokens\\\\file and \\\"quoted words\\\"",
  ]) {
    expect(redactText(text)).toEqual({ text, redacted: [] });
  }
});

test("replaceJwts matches the same text as the regex it replaces", () => {
  const re = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g;
  const parts = ["eyJ", "eyJ", "eyJ", "-", "_", ".", ".", ".", "a", "aaaaaaaa", "aaaaaaaa.", "bbbbbbbbb.", " ", "/"];
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  let hits = 0;
  for (let i = 0; i < 30_000; i++) {
    const text = Array.from({ length: 4 + next(16) }, () => parts[next(parts.length)]!).join("");
    const want = text.replace(re, "[X]");
    if (want !== text) hits++;
    expect(replaceJwts(text, "[X]")).toBe(want);
  }
  expect(hits).toBeGreaterThan(300);
});

test("JWTs are redacted by every filter and counted", () => {
  for (const clean of [redactString, redactSecrets, redactTerminal]) {
    const out = clean(`a ${FAKE_JWT}, x-${FAKE_JWT}\nend`);
    expect(out).not.toContain("eyJ");
    expect(out).toContain("end");
  }
  expect(redactSecrets(JWT_WITH_KEY)).toBe("[redacted credential]");
  expect(redact(`${FAKE_JWT} ${FAKE_JWT}`).hits).toEqual({ jwt: 2 });
});

test("long runs take linear time", () => {
  // Quadratic, these take more than 10 s each at this size.
  const n = 400_000;
  const units = ["eyJ-", "eyJa-", "eyJaaaaaaaa.", "eyJ-.", "\\", '\\"', '\\"secret\\":', '\\"secret\\":\\"', '\\"token\\":\\"abcdef\\"', "\\'", 'token=\\"'];
  for (const clean of [redactString, redactSecrets, redactTerminal, (s: string) => redact(s).text]) {
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(n / unit.length));
      const t0 = performance.now();
      clean(text);
      expect({ unit, slow: performance.now() - t0 > 3_000 }).toEqual({ unit, slow: false });
    }
  }
}, 60_000);

test("fm-needs-ntfy (card pushes) has the same two fixes", () => {
  const py = `
import importlib.machinery, importlib.util, json, sys, time
l = importlib.machinery.SourceFileLoader("fnn", sys.argv[1])
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("fnn", l)); l.exec_module(m)
t = time.time(); m.clean("eyJ-" * 50000); m.clean("api_key:\\n" + "a" * 100000 + " x"); m.clean("api_key:\\n\`\`\`" + "\\n" * 100000 + "!"); slow = time.time() - t > 3
print(json.dumps({"slow": slow, "out": [m.clean(s) for s in json.loads(sys.stdin.read())]}))`;
  const inputs = [`{\\"secret\\":\\"${V}\\"}`, `{\\\\\\"api_key\\\\\\":\\\\\\"${V}\\\\\\"}`, `a ${FAKE_JWT} end`, "eyJ.a eyJab.cd stays", `see https://u:${V}@example.com/x, 2-api_key=${V}`, "https://example.com/a?page=2 stays", JWT_WITH_KEY, `api_key:\n${V}`, `{"cookie":"{\\"sid\\":\\"${V}\\"}"}`, `link_https://e.com/?token=q pw ${V}`, `Basic auth: staging-pass-9f${V}`, `{\\"Bearer token\\": \\"${V}\\"}`, `{\\"Bearer token\\": \\"x\\"}, api_key:\n${V}`, `api_key:\n{\\"id\\":\\"a1\\",\\"secret\\": \\"${V}\\"}`];
  const p = Bun.spawnSync(["python3", "-B", "-c", py, join(import.meta.dir, "../../kit/bin/fm-needs-ntfy")], {
    stdin: Buffer.from(JSON.stringify(inputs)),
  });
  expect(p.stderr.toString()).toBe("");
  const res = JSON.parse(p.stdout.toString()) as { slow: boolean; out: string[] };
  expect(res.slow).toBe(false);
  expect(res.out.join("\n")).not.toContain("hunter2");
  expect(res.out[2]).toBe("a [redacted credential] end");
  expect(res.out[3]).toBe(inputs[3]!);
  expect(res.out[5]).toBe(inputs[5]!);
  expect(res.out[6]).toBe("[redacted credential]");
});
