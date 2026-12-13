#!/usr/bin/env bun
// Impacted tests for LOCAL runs (card safo-impacted-tests). CI always runs the full suite; this only shortens local
// verify loops. Rules:
// - Changed files = diff of the working tree (staged, unstaged, untracked) against merge-base with origin/main.
// - A changed .ts file selects every test file in its reverse import closure.
// - A changed .ts file is also mapped by text: a test or .ts file that names its repo path or basename (e.g. a test that
//   spawns scripts/stack-add.ts) as a string literal depends on it, so the closure also covers what launched scripts import.
// - ALL tests run when a changed file is not TS/JS (shell/Python scripts import each other and tests build their paths
//   from segments, so text matching can miss users), maps to no test, is in the preload's import closure
//   (bunfig.toml preload test/setup.ts), or is a global input (package.json, bun.lock, bunfig.toml, tsconfig,
//   test/fixtures/**).
// - Guard tests always run.
// Usage: bun scripts/impacted-tests.ts [--base <ref>] [--list] [--explain] [-- <bun test args>]
//   default: runs `bun test <files>` (or the whole suite when ALL); --list prints the files only.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, dirname, basename } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SKIP_DIRS = new Set(["node_modules", ".git", "sandbox", "heeler-link"]);
export const GUARD_TESTS = ["test/core/guardrails.test.ts", "test/core/tmproot.test.ts"];
const GLOBAL = [/^package\.json$/, /^bun\.lock$/, /^bunfig\.toml$/, /^tsconfig\.json$/, /^test\/fixtures\//];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) walk(join(dir, e.name), out);
    } else if (/\.(ts|tsx|js|mjs)$/.test(e.name)) out.push(relative(ROOT, join(dir, e.name)));
  }
  return out;
}

const isTest = (f: string) => /\.test\.(ts|tsx|js)$/.test(f);
const SPEC = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["'`]([^"'`$]+)["'`]/g;

function resolveSpec(from: string, spec: string, files: Set<string>): string | null {
  if (!spec.startsWith(".")) return null;
  const base = relative(ROOT, resolve(ROOT, dirname(from), spec));
  for (const c of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`]) if (files.has(c)) return c;
  return null;
}

export type Selection = { all: boolean; reason: string[]; tests: string[] };

export function select(changed: string[]): Selection {
  const files = walk(ROOT);
  const fileSet = new Set(files);
  const text = new Map(files.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
  const rev = new Map<string, Set<string>>();
  const fwd = new Map<string, Set<string>>();
  for (const [f, src] of text) {
    for (const m of src.matchAll(SPEC)) {
      const dep = resolveSpec(f, m[1]!, fileSet);
      if (!dep) continue;
      (rev.get(dep) ?? rev.set(dep, new Set()).get(dep)!).add(f);
      (fwd.get(f) ?? fwd.set(f, new Set()).get(f)!).add(dep);
    }
  }
  // Text links: a file that names another file's path or basename (spawn, readFileSync, path joins) depends on it, so a
  // test that launches a script also depends on what that script imports.
  // Single-pass O(N) scan equivalent to matching ["'`/](?:<path>|<basename>)["'`] for every file (avoids O(N^2) timeout).
  const byBase = new Map<string, string[]>();
  for (const g of files) {
    const name = basename(g);
    if (name.length >= 5) {
      let arr = byBase.get(name);
      if (!arr) byBase.set(name, (arr = []));
      arr.push(g);
    }
  }
  const textRef = /["'`/]([^"'`\r\n]+\.(?:ts|tsx|js|mjs))(?=["'`])/g;
  for (const [f, src] of text) {
    for (const m of src.matchAll(textRef)) {
      const tok = m[1]!;
      for (let idx = 0; ; ) {
        const sub = idx === 0 ? tok : tok.slice(idx);
        if (fileSet.has(sub) && sub !== f) (rev.get(sub) ?? rev.set(sub, new Set()).get(sub)!).add(f);
        const next = tok.indexOf("/", idx);
        if (next === -1) break;
        idx = next + 1;
      }
      const slash = tok.lastIndexOf("/");
      const base = slash === -1 ? tok : tok.slice(slash + 1);
      if (base.length >= 5) {
        for (const g of byBase.get(base) ?? []) if (g !== f) (rev.get(g) ?? rev.set(g, new Set()).get(g)!).add(f);
      }
    }
  }
  const preload = new Set(["test/setup.ts"]);
  for (const q = [...preload]; q.length; ) for (const d of fwd.get(q.pop()!) ?? []) if (!preload.has(d)) (preload.add(d), q.push(d));
  const closure = (start: string[]) => {
    const seen = new Set(start);
    const q = [...start];
    while (q.length) for (const p of rev.get(q.pop()!) ?? []) if (!seen.has(p)) (seen.add(p), q.push(p));
    return seen;
  };
  const reason: string[] = [];
  const picked = new Set<string>();
  let all = false;
  for (const c of changed) {
    if (GLOBAL.some((r) => r.test(c))) { all = true; reason.push(`ALL: global input ${c}`); continue; }
    if (preload.has(c)) { all = true; reason.push(`ALL: ${c} is loaded by the test preload`); continue; }
    if (!/\.(ts|tsx|js|mjs)$/.test(c)) { all = true; reason.push(`ALL: non-TS file ${c}`); continue; }
    const tests = [...closure([c])].filter(isTest);
    if (!tests.length) { all = true; reason.push(`ALL: no test maps to ${c}`); continue; }
    reason.push(`${c} -> ${tests.length} test(s)`);
    tests.forEach((t) => picked.add(t));
  }
  if (all) return { all, reason, tests: files.filter(isTest).sort() };
  if (picked.size) GUARD_TESTS.filter((g) => fileSet.has(g)).forEach((g) => picked.add(g));
  return { all, reason, tests: [...picked].sort() };
}

function git(args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", ROOT, ...args]);
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString();
}

export function changedFiles(base: string): string[] {
  const mb = git(["merge-base", base, "HEAD"]).trim();
  const out = new Set<string>();
  for (const l of git(["diff", "--name-only", "--no-renames", mb]).split("\n")) if (l) out.add(l);
  for (const l of git(["ls-files", "--others", "--exclude-standard"]).split("\n")) if (l) out.add(l);
  return [...out].sort();
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  // Own flags: --base <ref>, --list, --explain. Every other arg goes to `bun test` (bun drops a leading `--`).
  const own: string[] = [];
  const extra: string[] = [];
  let base = "origin/main";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--base") base = argv[++i] ?? base;
    else if (a === "--list" || a === "--explain") own.push(a);
    else if (a !== "--") extra.push(a);
  }
  let changed: string[];
  try {
    changed = changedFiles(base);
  } catch (e) {
    console.error(`impacted-tests: cannot diff against ${base} (${String(e).trim()}); running ALL`);
    changed = ["package.json"];
  }
  const sel = select(changed);
  if (own.includes("--explain")) for (const r of sel.reason) console.error(r);
  if (own.includes("--list")) {
    if (sel.all) console.log("ALL");
    else console.log(sel.tests.join("\n"));
    process.exit(0);
  }
  if (!changed.length) { console.error("impacted-tests: no changes against " + base + "; nothing to run"); process.exit(0); }
  console.error(`impacted-tests: ${sel.all ? "ALL" : sel.tests.length} test file(s) for ${changed.length} changed file(s)`);
  const args = sel.all ? ["bun", "test", ...extra] : ["bun", "test", ...extra, ...sel.tests.map((t) => `./${t}`)];
  const r = Bun.spawnSync(args, { cwd: ROOT, stdio: ["inherit", "inherit", "inherit"] });
  process.exit(r.exitCode ?? 1);
}
