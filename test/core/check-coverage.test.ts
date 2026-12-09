import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildBaselineFromSummary,
  computeCoverageSummary,
  isTypeOnlyModule,
  parseLcov,
  verifyAgainstBaseline,
} from "../../scripts/check-coverage.ts";

describe("scripts/check-coverage.ts coverage ratchet gate (Goldfish F4)", () => {
  test("parseLcov extracts LF/LH/FNF/FNH per file", () => {
    const lcov = [
      "SF:src/a.ts",
      "FNF:4",
      "FNH:3",
      "LF:10",
      "LH:9",
      "end_of_record",
      "SF:src/a.test.ts",
      "FNF:2",
      "FNH:2",
      "LF:20",
      "LH:20",
      "end_of_record",
    ].join("\n");
    const m = parseLcov(lcov);
    expect(m.get("src/a.ts")).toEqual({ lf: 10, lh: 9, fnf: 4, fnh: 3 });
  });

  test("computeCoverageSummary excludes src/*.test.ts, treats pure type-only modules cleanly, and flags unimported runtime files as 0%", () => {
    const dir = mkdtempSync(join(tmpdir(), "cov-gate-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "runtime.ts"), "export const add = (a: number, b: number) => a + b;\n");
      writeFileSync(join(dir, "src", "runtime.test.ts"), "export const t = 1;\n");
      writeFileSync(join(dir, "src", "types.ts"), "export interface Foo { id: string; }\nexport type Bar = string;\n");
      writeFileSync(join(dir, "src", "dead.ts"), "export const dead = () => 42;\n");

      expect(isTypeOnlyModule(join(dir, "src", "types.ts"))).toBe(true);
      expect(isTypeOnlyModule(join(dir, "src", "dead.ts"))).toBe(false);

      const lcov = [
        "SF:src/runtime.ts",
        "FNF:1",
        "FNH:1",
        "LF:10",
        "LH:9",
        "end_of_record",
        "SF:src/runtime.test.ts",
        "FNF:1",
        "FNH:1",
        "LF:50",
        "LH:50",
        "end_of_record",
      ].join("\n");

      const summary = computeCoverageSummary(dir, lcov);
      // Production files: dead.ts, runtime.ts, types.ts (excludes runtime.test.ts!)
      expect(summary.totalFiles).toBe(3);
      expect(summary.totalLines).toBe(10); // test file's 50 lines excluded!
      expect(summary.linePct).toBe(90);
      expect(summary.unimportedFiles).toEqual(["src/dead.ts"]);

      const baseline = buildBaselineFromSummary(summary, 80);
      expect(verifyAgainstBaseline(summary, baseline).ok).toBe(true);

      // Regression on tracked file fails ratchet
      const regressed = computeCoverageSummary(
        dir,
        "SF:src/runtime.ts\nFNF:1\nFNH:1\nLF:10\nLH:8\nend_of_record\n",
      );
      const res = verifyAgainstBaseline(regressed, baseline);
      expect(res.ok).toBe(false);
      expect(res.violations.some((v) => v.includes("src/runtime.ts"))).toBe(true);

      // New under-tested module fails newFileMinLinePct
      writeFileSync(join(dir, "src", "added.ts"), "export const x = () => 1;\n");
      const withNewLow = computeCoverageSummary(
        dir,
        [
          "SF:src/runtime.ts",
          "FNF:1",
          "FNH:1",
          "LF:10",
          "LH:10",
          "end_of_record",
          "SF:src/added.ts",
          "FNF:1",
          "FNH:1",
          "LF:10",
          "LH:5",
          "end_of_record",
        ].join("\n"),
      );
      const resNew = verifyAgainstBaseline(withNewLow, baseline);
      expect(resNew.ok).toBe(false);
      expect(resNew.violations.some((v) => v.includes("New module src/added.ts"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("CLI fails fast on missing or nonexistent --lcov argument without spawning bun test", () => {
    const script = join(import.meta.dir, "..", "..", "scripts", "check-coverage.ts");
    const missingVal = Bun.spawnSync(["bun", script, "--lcov"], { stdout: "pipe", stderr: "pipe" });
    expect(missingVal.exitCode).toBe(1);
    expect(missingVal.stderr.toString()).toContain("--lcov requires a file path");

    const missingFile = Bun.spawnSync(["bun", script, "--lcov", "/tmp/does-not-exist-check-coverage-lcov.info"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(missingFile.exitCode).toBe(1);
    expect(missingFile.stderr.toString()).toContain("lcov file not found");
  });
});
