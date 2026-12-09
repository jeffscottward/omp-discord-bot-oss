#!/usr/bin/env bun
// Non-weakening coverage ratchet gate over ALL non-test `src/**/*.ts` files on disk (Goldfish F4).
//
// Unlike raw lcov summaries, this gate:
//   1. Enumerates every non-test `src/**/*.ts` file on disk (never lets unimported files vanish at 0%).
//   2. Excludes `src/**/*.test.ts` from production coverage denominators.
//   3. Enforces aggregate line/function floors, max unimported file cap, per-file floors, and new-file floor.
//   4. Supports zero coverage exclusions.
//
// Usage:
//   bun run coverage:check                       — run bun test with coverage in a fresh temp dir and verify baseline
//   bun scripts/check-coverage.ts --lcov <path>  — verify a specific lcov.info file against coverage-baseline.json
//   bun scripts/check-coverage.ts --write --lcov <path> — ratchet baseline upward from a verified lcov.info
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

export interface FileCoverage {
  file: string;
  lf: number;
  lh: number;
  fnf: number;
  fnh: number;
  inLcov: boolean;
  linePct: number;
  funcPct: number;
}

export interface CoverageSummary {
  totalFiles: number;
  coveredFiles: number;
  unimportedFiles: string[];
  totalLines: number;
  hitLines: number;
  totalFuncs: number;
  hitFuncs: number;
  linePct: number;
  funcPct: number;
  files: FileCoverage[];
}

export interface CoverageBaseline {
  version: number;
  minAggregateLinePct: number;
  minAggregateFuncPct: number;
  maxUnimportedFiles: number;
  newFileMinLinePct: number;
  perFileMinLinePct: Record<string, number>;
}

const round2 = (n: number): number => Math.floor(n * 100) / 100;

export function parseLcov(lcovText: string): Map<string, { lf: number; lh: number; fnf: number; fnh: number }> {
  const out = new Map<string, { lf: number; lh: number; fnf: number; fnh: number }>();
  let file = "";
  let lf = 0;
  let lh = 0;
  let fnf = 0;
  let fnh = 0;
  for (const raw of lcovText.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      file = line.slice(3).replaceAll("\\", "/");
      lf = 0;
      lh = 0;
      fnf = 0;
      fnh = 0;
    } else if (line.startsWith("LF:")) {
      lf = Number(line.slice(3)) || 0;
    } else if (line.startsWith("LH:")) {
      lh = Number(line.slice(3)) || 0;
    } else if (line.startsWith("FNF:")) {
      fnf = Number(line.slice(4)) || 0;
    } else if (line.startsWith("FNH:")) {
      fnh = Number(line.slice(4)) || 0;
    } else if (line === "end_of_record" && file) {
      out.set(file, { lf, lh, fnf, fnh });
      file = "";
    }
  }
  return out;
}

/** True when a TS module contains only type/interface/re-export declarations (no executable runtime lines). */
export function isTypeOnlyModule(filePath: string): boolean {
  const src = readFileSync(filePath, "utf8");
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const js = transpiler.transformSync(src).replace(/\/\/.*$/gm, "").trim();
  return js.length === 0 || js === "export {};";
}

export function listProductionSourceFiles(rootDir: string, srcSubdir = "src"): string[] {
  const absRoot = resolve(rootDir);
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) {
        out.push(relative(absRoot, full).replaceAll("\\", "/"));
      }
    }
  };
  walk(join(absRoot, srcSubdir));
  return out.sort();
}

export function computeCoverageSummary(rootDir: string, lcovText: string, srcSubdir = "src"): CoverageSummary {
  const absRoot = resolve(rootDir);
  const diskFiles = listProductionSourceFiles(absRoot, srcSubdir);
  const lcovMap = parseLcov(lcovText);

  const files: FileCoverage[] = [];
  const unimportedFiles: string[] = [];
  let totalLines = 0;
  let hitLines = 0;
  let totalFuncs = 0;
  let hitFuncs = 0;

  for (const rel of diskFiles) {
    const rec = lcovMap.get(rel);
    if (rec) {
      totalLines += rec.lf;
      hitLines += rec.lh;
      totalFuncs += rec.fnf;
      hitFuncs += rec.fnh;
      files.push({
        file: rel,
        lf: rec.lf,
        lh: rec.lh,
        fnf: rec.fnf,
        fnh: rec.fnh,
        inLcov: true,
        linePct: rec.lf > 0 ? round2((100 * rec.lh) / rec.lf) : 100,
        funcPct: rec.fnf > 0 ? round2((100 * rec.fnh) / rec.fnf) : 100,
      });
    } else if (isTypeOnlyModule(join(absRoot, rel))) {
      // Pure type-only modules compile to zero runtime JS lines and never appear in lcov.
      files.push({
        file: rel,
        lf: 0,
        lh: 0,
        fnf: 0,
        fnh: 0,
        inLcov: false,
        linePct: 100,
        funcPct: 100,
      });
    } else {
      unimportedFiles.push(rel);
      files.push({
        file: rel,
        lf: 0,
        lh: 0,
        fnf: 0,
        fnh: 0,
        inLcov: false,
        linePct: 0,
        funcPct: 0,
      });
    }
  }

  return {
    totalFiles: diskFiles.length,
    coveredFiles: diskFiles.length - unimportedFiles.length,
    unimportedFiles,
    totalLines,
    hitLines,
    totalFuncs,
    hitFuncs,
    linePct: totalLines > 0 ? round2((100 * hitLines) / totalLines) : 100,
    funcPct: totalFuncs > 0 ? round2((100 * hitFuncs) / totalFuncs) : 100,
    files,
  };
}

export function buildBaselineFromSummary(
  summary: CoverageSummary,
  newFileMinLinePct = 80,
): CoverageBaseline {
  const perFileMinLinePct: Record<string, number> = {};
  for (const f of summary.files) {
    if (f.inLcov && f.lf > 0) {
      perFileMinLinePct[f.file] = f.linePct;
    }
  }
  return {
    version: 1,
    minAggregateLinePct: summary.linePct,
    minAggregateFuncPct: summary.funcPct,
    maxUnimportedFiles: summary.unimportedFiles.length,
    newFileMinLinePct,
    perFileMinLinePct,
  };
}

export function validateCoverageBaseline(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ["Invalid coverage baseline: expected a JSON object"];
  }
  const b = raw as Record<string, unknown>;
  const errs: string[] = [];
  for (const key of ["minAggregateLinePct", "minAggregateFuncPct", "maxUnimportedFiles", "newFileMinLinePct"] as const) {
    if (typeof b[key] !== "number" || !Number.isFinite(b[key])) {
      errs.push(`Invalid coverage baseline: ${key} must be a finite number`);
    }
  }
  if (!b.perFileMinLinePct || typeof b.perFileMinLinePct !== "object" || Array.isArray(b.perFileMinLinePct)) {
    errs.push("Invalid coverage baseline: perFileMinLinePct must be an object");
  } else {
    for (const [file, floor] of Object.entries(b.perFileMinLinePct as Record<string, unknown>)) {
      if (typeof floor !== "number" || !Number.isFinite(floor)) {
        errs.push(`Invalid coverage baseline: perFileMinLinePct["${file}"] must be a finite number`);
      }
    }
  }
  return errs;
}

export function verifyAgainstBaseline(
  summary: CoverageSummary,
  baseline: CoverageBaseline,
): { ok: boolean; violations: string[] } {
  const schemaErrs = validateCoverageBaseline(baseline);
  if (schemaErrs.length > 0) return { ok: false, violations: schemaErrs };
  const violations: string[] = [];
  if (summary.linePct < baseline.minAggregateLinePct) {
    violations.push(`Aggregate line coverage regressed: ${summary.linePct}% < baseline ${baseline.minAggregateLinePct}%`);
  }
  if (summary.funcPct < baseline.minAggregateFuncPct) {
    violations.push(`Aggregate function coverage regressed: ${summary.funcPct}% < baseline ${baseline.minAggregateFuncPct}%`);
  }
  if (summary.unimportedFiles.length > baseline.maxUnimportedFiles) {
    violations.push(
      `Unimported non-test src/ files increased: ${summary.unimportedFiles.length} > max ${baseline.maxUnimportedFiles} (${summary.unimportedFiles.join(", ")})`,
    );
  }
  for (const f of summary.files) {
    if (!f.inLcov && f.linePct === 100) continue; // pure type-only module
    const floor = baseline.perFileMinLinePct[f.file];
    if (floor !== undefined) {
      if (f.linePct < floor) {
        violations.push(`${f.file}: line coverage ${f.linePct}% < baseline ${floor}%`);
      }
    } else if (f.inLcov && f.lf > 0 && f.linePct < baseline.newFileMinLinePct) {
      violations.push(`New module ${f.file}: line coverage ${f.linePct}% < required ${baseline.newFileMinLinePct}%`);
    }
  }
  return { ok: violations.length === 0, violations };
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const args = process.argv.slice(2);
  const writeMode = args.includes("--write");
  const lcovIdx = args.indexOf("--lcov");
  if (lcovIdx >= 0 && (!args[lcovIdx + 1] || args[lcovIdx + 1]!.startsWith("-"))) {
    console.error("coverage:check FAIL: --lcov requires a file path");
    process.exit(1);
  }
  const explicitLcov = lcovIdx >= 0;
  const baselinePath = join(root, "coverage-baseline.json");

  let lcovPath: string;
  let tempCovDir: string | null = null;
  if (explicitLcov) {
    lcovPath = resolve(args[lcovIdx + 1]!);
    if (!existsSync(lcovPath)) {
      console.error(`coverage:check FAIL: lcov file not found: ${lcovPath}`);
      process.exit(1);
    }
  } else {
    tempCovDir = mkdtempSync(join(tmpdir(), "omp-cov-"));
    lcovPath = join(tempCovDir, "lcov.info");
    const res = Bun.spawnSync(
      ["bun", "test", "--timeout", "20000", "--coverage", "--coverage-reporter=lcov", `--coverage-dir=${tempCovDir}`],
      { cwd: root, stdio: ["ignore", "inherit", "inherit"] },
    );
    const hasLcov = existsSync(lcovPath);
    if (res.exitCode !== 0 || !hasLcov) {
      rmSync(tempCovDir, { recursive: true, force: true });
      console.error(`coverage:check FAIL: bun test exited ${res.exitCode} (lcov produced: ${hasLcov})`);
      process.exit(1);
    }
  }

  let lcovText: string;
  try {
    lcovText = readFileSync(lcovPath, "utf8");
  } finally {
    if (tempCovDir) rmSync(tempCovDir, { recursive: true, force: true });
  }
  const summary = computeCoverageSummary(root, lcovText);
  if (writeMode) {
    const next = buildBaselineFromSummary(summary);
    writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(
      `coverage:write OK (${summary.hitLines}/${summary.totalLines} lines = ${summary.linePct}%, ${summary.hitFuncs}/${summary.totalFuncs} funcs = ${summary.funcPct}%, unimported: ${summary.unimportedFiles.length})`,
    );
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    console.error("coverage:check FAIL: coverage-baseline.json missing");
    process.exit(1);
  }
  let baseline: CoverageBaseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8")) as CoverageBaseline;
  } catch {
    console.error("coverage:check FAIL: coverage-baseline.json is invalid JSON");
    process.exit(1);
  }
  const check = verifyAgainstBaseline(summary, baseline);
  if (!check.ok) {
    for (const v of check.violations) console.error(`coverage:check FAIL: ${v}`);
    process.exit(1);
  }
  console.log(
    `coverage:check OK (${summary.hitLines}/${summary.totalLines} lines = ${summary.linePct}% >= ${baseline.minAggregateLinePct}%, funcs = ${summary.funcPct}% >= ${baseline.minAggregateFuncPct}%, unimported: ${summary.unimportedFiles.length}/${baseline.maxUnimportedFiles})`,
  );
}
