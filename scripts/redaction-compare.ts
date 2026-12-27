#!/usr/bin/env bun
/**
 * Compares the redaction filters of this checkout with those of a base checkout on generated text with a made-up secret.
 * It prints each text where the base hides the secret and this checkout shows it (card ntfy-redaction-json-jwt-gaps).
 * Run it before a review of a change to a redaction rule:
 *
 *   git archive origin/main | tar -x -C /tmp/redaction-base && ln -s "$PWD/node_modules" /tmp/redaction-base/node_modules
 *   NODE_ENV=test bun scripts/redaction-compare.ts /tmp/redaction-base [random cases, default 300000] [seed]
 *
 * Each filter is the whole path to an output, not one function: a rule can hide a label that the next pass needs.
 */
import { join, resolve } from "node:path";

type Filter = (text: string) => string;

const V = "Zq7vWx9Kp2Lm4Rt8";
const ROOT = resolve(import.meta.dir, "..");

async function filters(root: string): Promise<Record<string, Filter>> {
  const load = (file: string) => import(join(root, file));
  const [jobs, owner, core, quick, mail, sec] = await Promise.all(
    ["src/board/finishedjobs.ts", "src/ops/ownerntfy.ts", "src/core/redact.ts", "src/jobs/quickreply.ts", "src/pfeed/mailredact.ts", "src/security/redact.ts"].map(load),
  );
  const push = (card: object): string => {
    let sent = "";
    const payload = jobs.formatFinishedJobNtfy({ id: "c", s: "done", ...card });
    jobs.sendFinishedJobNtfy(payload, { run: (_bin: string, args: string[]) => (sent = args.join("\n")) });
    return `${payload.summary}\n${sent}`;
  };
  return {
    note: (n) => push({ t: "t", n }),
    title: (t) => push({ t, n: "x" }),
    stack: (stack) => push({ t: "t", n: "x", stack }),
    report: (n) => jobs.formatFinishedJobReport({ id: "c", s: "done", t: "t", n }),
    "report title": (t) => jobs.formatFinishedJobReport({ id: "c", s: "done", n: "x", t }),
    redactSecrets: owner.redactSecrets,
    cleanSummary: owner.cleanSummary,
    cleanAction: owner.cleanAction,
    redactString: core.redactString,
    // The base ignores the option.
    terminal: (s) => quick.redactTerminal(sec.redact(s, { plain: true }).text),
    mail: (s) => mail.redactMail(s).text,
  };
}

/** `clean` of kit/bin/fm-needs-ntfy for all texts in one process. */
function pythonClean(root: string, texts: string[]): string[] {
  const code = `
import importlib.machinery, importlib.util, json, sys
l = importlib.machinery.SourceFileLoader("fnn", sys.argv[1])
m = importlib.util.module_from_spec(importlib.util.spec_from_loader("fnn", l)); l.exec_module(m)
print(json.dumps([m.clean(s) for s in json.loads(sys.stdin.read())]))`;
  const p = Bun.spawnSync(["python3", "-B", "-c", code, join(root, "kit/bin/fm-needs-ntfy")], { stdin: Buffer.from(JSON.stringify(texts)) });
  if (p.exitCode !== 0) throw new Error(p.stderr.toString());
  return JSON.parse(p.stdout.toString());
}

const LABELS = [
  "credentials", "new credentials", "use this token", "token", "api_key", "DB_PASSWORD", "secret", "client secret", "passphrase", "auth", "cookie",
  "private key", "login code", "OTP", "x-api-key", "accessToken", "TOKEN_VALUE", "authorization", "**Password**", "`token`", "_secret_", "Bearer", "basic",
  "New [credentials](https://vault.example.com/x)", "credentials (pane wB:p41X)", "Bearer token", "user:token", "type=bearer", "status:done", "sid", "note", "log",
];
const SEPARATORS = [":\n", " :\n", "=\n", "\n", " is\n", ": ", " = ", " ", ":\n- ", ":\n\n", ":\n```\n", ":\n1. ", " # ", ":**\n", ":`\n", ":**\n\n", '":"', '\\":\\"', '":\\"', "='", '="', '\\": '];
const PIECES = [
  ...LABELS, ...SEPARATORS, V, V, V, V, "abc", "login", "sign-in", "verification", "one-time", "code", "x7Kq2pL9", "rotated", "done", "\n", "\n", " ", " ", ". ", ", ",
  '"', "'", '\\"', '\\\\\\"', "`", "```", "{", "}", "[", "]", "(", ")", "\x00", "\x1b[31m", "\u200b", "\ufdd0", "\ufdd1", "\\", "Evidence: ", "Verified: ", "🧹 tab closed", "- ", "# ",
  "https://u:p@x.io/", "https://e.com/?token=q", "link_https://e.com/?key=1", "2https://", ",Bearer ", "sk-AAAAAAAAAAAA", "eyJa.b.c", "eyJ", '{\\"token\\":\\"', '{"cookie":"', '\\",\\"',
];

/** Every label with every separator and a value, inside texts that need the label, a quote or a line break of the value. */
function* structured(): Generator<string> {
  const heads = ["", "Fixed login. ", "Basic auth is on, ", "Bearer token: rotated. ", "See https://u:p@x.io/,Bearer ", "Verified: ok. ", "Basic auth: bot. Bearer token: "];
  const tails = ["", '" (staging)', "' there", "\nTests pass.", "\nEvidence: run.log", " on staging", `. Verified: ok\n${V}.\n`];
  for (const label of LABELS) {
    for (const sep of SEPARATORS) {
      for (const tail of tails) {
        for (const head of heads) yield head + label + sep + V + tail;
        yield `Staging credentials: "admin / ${V}\nBasic auth: ${label}${sep}${V}${tail}"`;
        yield `Set auth='${V} Basic auth: ${label}${sep}${V}${tail}'`;
        yield `password is '${label}${sep}${V}'\n${V}${tail}`;
      }
    }
  }
  const keys = ["secret", "token", "cookie", "auth", "credentials", "Authorization", "otp", "sid", "secret_value"];
  const values = [V, "abc", "", `Bearer ${V}`, `x "${V}`, `abc: ${V}`, "Evidence: abc", `password=${V}`, "new credentials:\n", "login\ncode"];
  const wraps: Filter[] = [
    (s) => s, (s) => `{"cookie":"${s}"}`, (s) => `{"log":"${s}","password":"p\\"${V}"}`, (s) => `{"auth":"${s}`, (s) => `${s}\n${V}`, (s) => `${s}: ${V}`,
    (s) => `Bearer token: ${s}`, (s) => `password is '${s}'\n${V}`, (s) => `https://u:p@x.io/,${s}`, (s) => `credentials="${s}`, (s) => `api_key:\n${s}`, (s) => `{"credentials":"${s}\x00 ${V}"}`,
  ];
  for (const level of [0, 1, 3]) {
    const q = `${"\\".repeat(level)}"`;
    for (const k1 of keys) for (const v1 of values) for (const wrap of wraps) {
      yield wrap(`{${q}${k1}${q}:${q}${v1}`);
      for (const k2 of keys) yield wrap(`{${q}${k1}${q}:${q}${v1}${q},${q}${k2}${q}:${q}${k1 === k2 ? "abc" : V}${q}}`);
    }
  }
}

function* random(count: number, seed: number): Generator<string> {
  let state = seed;
  const next = (n: number) => (state = (state * 48271) % 2147483647) % n;
  for (let i = 0; i < count; i++) yield Array.from({ length: 3 + next(9) }, () => PIECES[next(PIECES.length)]!).join("");
}

const baseDir = process.argv[2];
if (!baseDir) throw new Error("usage: redaction-compare.ts <base checkout> [random cases] [seed]");
const base = await filters(resolve(baseDir));
const head = await filters(ROOT);
const texts = [...structured(), ...random(Number(process.argv[3] ?? 300_000), Number(process.argv[4] ?? 7))];
const copies = (s: string) => s.split(V).length - 1;
const leaks: Record<string, [text: string, base: string, head: string][]> = {};
const hidden: Record<string, number> = {};
const compare = (name: string, text: string, was: string, is: string) => {
  if (copies(is) > copies(was)) (leaks[name] ??= []).push([text, was, is]);
  else if (copies(is) < copies(was)) hidden[name] = (hidden[name] ?? 0) + 1;
};
for (const text of texts) for (const name in head) compare(name, text, base[name]!(text), head[name]!(text));
const [was, is] = [pythonClean(resolve(baseDir), texts), pythonClean(ROOT, texts)];
texts.forEach((text, i) => compare("fm-needs-ntfy", text, was[i]!, is[i]!));

const total = Object.values(leaks).reduce((n, l) => n + l.length, 0);
console.log(`${texts.length} texts, ${Object.keys(head).length + 1} filters: ${total} show a secret that the base hides`);
console.log("texts that hide more than the base:", hidden);
for (const [name, list] of Object.entries(leaks)) {
  console.log(`\n${name}: ${list.length}`);
  for (const leak of list.sort((a, b) => a[0].length - b[0].length).slice(0, 5)) console.log(leak.map((s) => `  ${JSON.stringify(s)}`).join("\n"), "\n");
}
process.exit(total ? 1 : 0);
