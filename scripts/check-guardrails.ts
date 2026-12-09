#!/usr/bin/env bun
/**
 * Hard static repo guardrails (card x-0xg4tsby-system-improvements).
 * Turns recurring agent mistakes and AGENTS.md hard rules into deterministic CI failures.
 *
 * Rules:
 *   1. no-test-only    — bans test.only / it.only / describe.only in test files
 *   2. no-pgrep-f      — bans pgrep/pkill with -f or --full in non-test code (self-matches over SSH)
 *   3. no-no-verify    — bans git commit/push/merge/rebase/cherry-pick/am with --no-verify in non-test code
 *   4. no-force-push   — bans git push --force / -f in non-test code (allows --force-with-lease)
 *   5. no-debugger     — bans standalone debugger statements in non-test src/ and scripts/
 *   6. no-tls-disable  — bans NODE_TLS_REJECT_UNAUTHORIZED="0" in non-test src/ and scripts/
 *
 * Escape hatch: append `guardrail-ok: <reason>` on a line when a validator intentionally references a pattern.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative, resolve } from "node:path";

export interface GuardrailViolation {
  file: string;
  line: number;
  rule: string;
  message: string;
  snippet: string;
}

const SCAN_ROOTS = ["src", "test", "scripts", "kit/bin"];
const ALLOWED_EXTS: Record<string, true> = { ".ts": true, ".tsx": true, ".js": true, ".mjs": true, ".cjs": true, ".sh": true, ".py": true };
const SELF_FILE = "scripts/check-guardrails.ts";
const TEST_FILE_RE = /(?:^|\/)(?:test\/|.*(?:\.test|\.spec)\.[cm]?[jt]sx?$|test_[^/]+\.py$|[^/]+_test\.py$)/;
const COMMENT_LINE_RE = /^\s*(?:#|\/\/|\*)/;
const ESCAPE_RE = /guardrail-ok:\s*\S/;
const PY_SELF_TEST_DEF_RE = /^def\s+_?self_?test\w*\b/;
const PY_TOP_LEVEL_RE = /^(?:def|class|if\s+__name__\b|\S)/;

const RULE_TEST_ONLY = /\b(?:test|it|describe)\.only\s*\(/;
const RULE_PGREP_F = /\b(?:pgrep|pkill)\b[^\n]*(?:\s-[a-zA-Z]*f(?![-\w])|\s--full(?![-\w]))/;
const RULE_NO_VERIFY = /\bgit\s+(?:commit|push|merge|rebase|cherry-pick|am)\b[^\n]*--no-verify(?![-\w])/;
const RULE_FORCE_PUSH = /\bgit\s+push\b[^\n]*(?:--force(?![-\w])|\s-f(?![-\w]))/;
const RULE_DEBUGGER = /^\s*debugger\s*;?\s*$/;
const RULE_TLS_DISABLE = /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0["']?(?!\d)/;

export function isTestFile(relPath: string): boolean {
  return TEST_FILE_RE.test(relPath.replaceAll("\\", "/"));
}

export function scanSourceText(relPath: string, text: string): GuardrailViolation[] {
  const norm = relPath.replaceAll("\\", "/");
  if (norm === SELF_FILE) return [];

  const testFile = isTestFile(norm);
  const inSrcOrScripts = norm.startsWith("src/") || norm.startsWith("scripts/");
  const isPython = norm.endsWith(".py") || text.startsWith("#!/usr/bin/env python");
  const lines = text.split(/\r?\n/);
  const out: GuardrailViolation[] = [];

  let inPySelfTest = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    if (isPython) {
      if (PY_SELF_TEST_DEF_RE.test(raw)) {
        inPySelfTest = true;
      } else if (inPySelfTest && raw.trim() !== "" && !raw.startsWith("#") && !raw.startsWith(" ") && !raw.startsWith("\t") && PY_TOP_LEVEL_RE.test(raw)) {
        inPySelfTest = false;
      }
    }

    if (ESCAPE_RE.test(raw)) continue;
    const isComment = COMMENT_LINE_RE.test(raw);
    const lineNo = i + 1;
    const snippet = raw.trim().slice(0, 120);

    if (testFile && !isComment && RULE_TEST_ONLY.test(raw)) {
      out.push({
        file: norm,
        line: lineNo,
        rule: "no-test-only",
        message: "Remove .only() so CI does not silently skip the rest of the suite.",
        snippet,
      });
    }

    if (testFile || inPySelfTest || isComment) continue;

    if (RULE_PGREP_F.test(raw)) {
      out.push({
        file: norm,
        line: lineNo,
        rule: "no-pgrep-f",
        message: "Avoid pgrep/pkill -f/--full (self-matches over SSH); use exact PIDs, pgrep -x, or [P]attern.",
        snippet,
      });
    }
    if (RULE_NO_VERIFY.test(raw)) {
      out.push({
        file: norm,
        line: lineNo,
        rule: "no-no-verify",
        message: "Do not pass --no-verify to git commands.",
        snippet,
      });
    }
    if (RULE_FORCE_PUSH.test(raw)) {
      out.push({
        file: norm,
        line: lineNo,
        rule: "no-force-push",
        message: "Do not force-push (git push --force / -f).",
        snippet,
      });
    }
    if (inSrcOrScripts && RULE_DEBUGGER.test(raw)) {
      out.push({
        file: norm,
        line: lineNo,
        rule: "no-debugger",
        message: "Remove leftover debugger statement.",
        snippet,
      });
    }
    if (inSrcOrScripts && RULE_TLS_DISABLE.test(raw)) {
      out.push({
        file: norm,
        line: lineNo,
        rule: "no-tls-disable",
        message: "Do not disable TLS certificate verification with NODE_TLS_REJECT_UNAUTHORIZED=0.",
        snippet,
      });
    }
  }
  return out;
}

function collectFiles(root: string, dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "__pycache__") continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(root, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name);
    if (ALLOWED_EXTS[ext]) {
      out.push(full);
    } else if (ext === "") {
      // Extensionless scripts in scripts/ or kit/bin/
      try {
        const st = statSync(full);
        if (st.size <= 2 * 1024 * 1024) out.push(full);
      } catch {
        continue;
      }
    }
  }
}

export function scanRepo(root: string): { filesScanned: number; violations: GuardrailViolation[] } {
  const files: string[] = [];
  for (const sub of SCAN_ROOTS) collectFiles(root, join(root, sub), files);
  files.sort();

  const violations: GuardrailViolation[] = [];
  for (const full of files) {
    const rel = relative(root, full).replaceAll("\\", "/");
    let text: string;
    try {
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    if (text.includes("\0")) continue; // skip binary files
    violations.push(...scanSourceText(rel, text));
  }
  return { filesScanned: files.length, violations };
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? process.cwd());
  const { filesScanned, violations } = scanRepo(root);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[${v.rule}] ${v.file}:${v.line}: ${v.message}\n  ${v.snippet}`);
    }
    console.error(`\nguardrails FAILED: ${violations.length} violation(s) across ${filesScanned} files`);
    process.exit(1);
  }
  console.log(`guardrails OK (${filesScanned} files scanned)`);
}
