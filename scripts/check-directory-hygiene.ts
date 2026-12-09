#!/usr/bin/env bun
/**
 * Directory-tree hygiene gate (card tree-sweep-omp-discord-bot).
 *
 * Rules:
 *   1. no-duplicate-sibling-dirs   — blocks near-duplicate sibling directories anywhere in tracked git tree
 *                                    (e.g. test/ vs tests/, infra/quant-vps/ vs infra/remote-vps/).
 *   2. no-ts-tests-outside-test    — blocks *.test.{ts,tsx,js,mjs,cjs} and *.spec.{ts,tsx,js,mjs,cjs} outside test/
 *                                    (keeps src/ purely production code; preserves CI-pinned Python tests).
 *   3. no-systemd-units-in-scripts — blocks *.service / *.timer / *.path unit files inside scripts/.
 *   4. no-tracked-bytecode         — blocks tracked __pycache__/ entries and *.pyc / *.pyo files.
 */
import { spawnSync } from "node:child_process";
import { dirname, posix, resolve } from "node:path";

export interface HygieneViolation {
  rule:
    | "no-duplicate-sibling-dirs"
    | "no-ts-tests-outside-test"
    | "no-systemd-units-in-scripts"
    | "no-tracked-bytecode";
  path: string;
  message: string;
}

const TS_TEST_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SYSTEMD_UNIT_RE = /\.(?:service|timer|path)$/;
const BYTECODE_RE = /(?:^|\/)__pycache__(?:\/|$)|\.py[co]$/;

/**
 * Deterministic directory-name normalizer for sibling collision checks.
 * - Case-insensitive
 * - Strips hyphens, underscores, and whitespace (keeps `.` intact so `.path.d` !== `.service.d`)
 * - Strips a single trailing plural `s` when the stem has >= 2 chars before it (e.g. `tests` -> `test`)
 * - Zero fuzzy/Levenshtein/prefix heuristics (so `bin` !== `bin-trusted`, `bin` !== `ci`, `router` !== `router-...`).
 */
export function normalizeDirName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[-_\s]+/g, "")
    .replace(/(?<=.{2})s$/, "");
}

export function checkDirectoryHygiene(trackedFiles: readonly string[]): HygieneViolation[] {
  const violations: HygieneViolation[] = [];
  const allDirs = new Set<string>();

  for (const raw of trackedFiles) {
    const rel = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (!rel) continue;

    if (BYTECODE_RE.test(rel)) {
      violations.push({
        rule: "no-tracked-bytecode",
        path: rel,
        message: `Tracked Python bytecode file/directory is forbidden: ${rel}`,
      });
    }

    if (TS_TEST_RE.test(rel) && !rel.startsWith("test/")) {
      violations.push({
        rule: "no-ts-tests-outside-test",
        path: rel,
        message: `TS/JS test file must live under test/, not ${rel}`,
      });
    }

    if (rel.startsWith("scripts/") && SYSTEMD_UNIT_RE.test(rel)) {
      violations.push({
        rule: "no-systemd-units-in-scripts",
        path: rel,
        message: `Systemd unit file belongs in systemd/ or kit/systemd/, not ${rel}`,
      });
    }

    let cur = posix.dirname(rel);
    while (cur && cur !== ".") {
      allDirs.add(cur);
      cur = posix.dirname(cur);
    }
  }

  // Group child directory names by parent directory
  const siblingsByParent = new Map<string, string[]>();
  for (const dir of [...allDirs].sort()) {
    const parent = posix.dirname(dir);
    const base = posix.basename(dir);
    const list = siblingsByParent.get(parent) ?? [];
    list.push(base);
    siblingsByParent.set(parent, list);
  }

  for (const [parent, children] of [...siblingsByParent.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const byNorm = new Map<string, string[]>();
    for (const child of children) {
      const norm = normalizeDirName(child);
      const bucket = byNorm.get(norm) ?? [];
      bucket.push(child);
      byNorm.set(norm, bucket);
    }
    for (const [norm, colliding] of [...byNorm.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (colliding.length > 1) {
        const prefix = parent === "." ? "" : `${parent}/`;
        const formatted = colliding.map((c) => `${prefix}${c}/`).join(" vs ");
        violations.push({
          rule: "no-duplicate-sibling-dirs",
          path: parent,
          message: `Near-duplicate sibling directories in ${parent === "." ? "repo root" : `${parent}/`}: ${formatted} (normalized key: "${norm}")`,
        });
      }
    }
  }

  return violations;
}

export function listTrackedFiles(root: string): string[] {
  const res = spawnSync("git", ["-C", root, "ls-files"], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ls-files failed in ${root}: ${res.stderr || res.error?.message || "unknown error"}`);
  }
  return res.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

export function checkRepoDirectoryHygiene(root: string): {
  filesChecked: number;
  violations: HygieneViolation[];
} {
  const files = listTrackedFiles(root);
  return { filesChecked: files.length, violations: checkDirectoryHygiene(files) };
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? dirname(import.meta.dir));
  const { filesChecked, violations } = checkRepoDirectoryHygiene(root);
  if (violations.length > 0) {
    for (const v of violations) {
      console.error(`[${v.rule}] ${v.path}: ${v.message}`);
    }
    console.error(`\ndirectory-hygiene FAILED: ${violations.length} violation(s) across ${filesChecked} tracked files`);
    process.exit(1);
  }
  console.log(`directory-hygiene OK (${filesChecked} tracked files checked, 0 violations)`);
}
