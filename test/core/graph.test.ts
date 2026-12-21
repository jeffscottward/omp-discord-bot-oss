import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  analyzeSourceGraph,
  buildGraphFiles,
  checkGraphFiles,
  clusterForPath,
  extractRelativeImports,
  findCycles,
  renderGraphMarkdown,
  resolveImportTarget,
  stripComments,
} from "../../scripts/graph.ts";

describe("scripts/graph.ts static dependency graph", () => {
  test("stripComments removes line and block comments while preserving string literals", () => {
    const src = [
      '// import { bad } from "./fake.ts";',
      'import { ok } from "./real.ts"; /* import { nope } from "./block.ts"; */',
      'const url = "http://example.com//not-a-comment";',
      "const tpl = `/* keep */ // keep`;",
      "const esc = 'don\\'t // break';",
    ].join("\n");
    const stripped = stripComments(src);
    expect(stripped).not.toContain("./fake.ts");
    expect(stripped).not.toContain("./block.ts");
    expect(stripped).toContain("./real.ts");
    expect(stripped).toContain("http://example.com//not-a-comment");
    expect(stripped).toContain("/* keep */ // keep");
    expect(stripped).toContain("don\\'t // break");
  });

  test("extractRelativeImports captures value, type, re-export, and dynamic imports only for relative paths", () => {
    const src = `
      import { a } from "./a.ts";
      import type { B } from "./b.ts";
      export { c } from "./c.ts";
      export type { D } from "./d.ts";
      import fs from "node:fs";
      const lazy = await import("./e.ts");
    `;
    const imports = extractRelativeImports(src);
    expect(imports).toEqual([
      { spec: "./a.ts", typeOnly: false },
      { spec: "./b.ts", typeOnly: true },
      { spec: "./c.ts", typeOnly: false },
      { spec: "./d.ts", typeOnly: true },
      { spec: "./e.ts", typeOnly: false },
    ]);
  });

  test("extractRelativeImports is immune to quotes inside regex literals (F7)", () => {
    const src = `
      const quoteRegex = /["'\`]/g;
      import { real } from "./real.ts";
      const after = /'[^']*'/;
      import type { T } from "./types.ts";
    `;
    expect(extractRelativeImports(src)).toEqual([
      { spec: "./real.ts", typeOnly: false },
      { spec: "./types.ts", typeOnly: true },
    ]);
  });

  test("checkGraphFiles ignores routine line-count edits but catches structural edge/module drift (F7)", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-struct-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "a.ts"), "export const A = 1;\n");
      writeFileSync(join(dir, "src", "b.ts"), 'import { A } from "./a.ts";\nexport const B = A;\n');
      buildGraphFiles(dir);
      expect(checkGraphFiles(dir).ok).toBe(true);
      // Adding comments/lines without changing modules or edges stays structurally clean:
      writeFileSync(join(dir, "src", "a.ts"), "// extra doc\n\nexport const A = 1;\nexport const A2 = 2;\n");
      expect(checkGraphFiles(dir).ok).toBe(true);
      // Adding a new file fails structural check:
      writeFileSync(join(dir, "src", "c.ts"), "export const C = 3;\n");
      const res = checkGraphFiles(dir);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("structurally stale"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolveImportTarget resolves .ts, bare, .js->.ts, and /index.ts specs", () => {
    const known = new Set(["src/a.ts", "src/sub/b.ts", "src/pkg/index.ts"]);
    expect(resolveImportTarget("src/x.ts", "./a.ts", known)).toBe("src/a.ts");
    expect(resolveImportTarget("src/x.ts", "./a", known)).toBe("src/a.ts");
    expect(resolveImportTarget("src/x.ts", "./a.js", known)).toBe("src/a.ts");
    expect(resolveImportTarget("src/x.ts", "./pkg", known)).toBe("src/pkg/index.ts");
    expect(resolveImportTarget("src/sub/y.ts", "../a.ts", known)).toBe("src/a.ts");
    expect(resolveImportTarget("src/x.ts", "./missing.ts", known)).toBeNull();
  });

  test("clusterForPath groups nested src subdirectories", () => {
    expect(clusterForPath("src/main.ts")).toBe("src");
    expect(clusterForPath("src/core/redact.ts")).toBe("src/core");
    expect(clusterForPath("src/main/pane-inspect.ts")).toBe("src/main");
  });

  test("findCycles detects multi-node SCCs and returns empty for DAGs", () => {
    const dag = new Map<string, string[]>([
      ["a", ["b", "c"]],
      ["b", ["c"]],
      ["c", []],
    ]);
    expect(findCycles(dag)).toEqual([]);

    const cyclic = new Map<string, string[]>([
      ["a", ["b"]],
      ["b", ["c"]],
      ["c", ["a", "d"]],
      ["d", []],
    ]);
    expect(findCycles(cyclic)).toEqual([["a", "b", "c"]]);
  });

  test("buildGraphFiles + checkGraphFiles detect stale artifacts and cycles in synthetic repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-test-"));
    try {
      mkdirSync(join(dir, "src", "core"), { recursive: true });
      writeFileSync(join(dir, "src", "core", "leaf.ts"), "export const X = 1;\n");
      writeFileSync(join(dir, "src", "entry.ts"), 'import { X } from "./core/leaf.ts";\nexport const Y = X + 1;\n');
      writeFileSync(join(dir, "src", "entry.test.ts"), 'import { Y } from "./entry.ts";\n');

      const report = buildGraphFiles(dir);
      expect(report.moduleCount).toBe(2);
      expect(report.edgeCount).toBe(1);
      expect(report.cycles).toEqual([]);
      expect(checkGraphFiles(dir).ok).toBe(true);

      // Mutating a file makes docs stale
      writeFileSync(join(dir, "src", "core", "leaf.ts"), 'import { Y } from "../entry.ts";\nexport const X = Y;\n');
      const res = checkGraphFiles(dir);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.includes("Circular dependency"))).toBe(true);
      expect(res.errors.some((e) => e.includes("stale"))).toBe(true);

      const md = renderGraphMarkdown(analyzeSourceGraph(dir));
      expect(md).toContain("src/core/leaf.ts");
      expect(md).toContain("src/entry.ts");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("MAIN_TS_RATCHET rejects src/main.ts growth above maxLines/maxFanOut and Python top-level cycles", () => {
    const dir = mkdtempSync(join(tmpdir(), "graph-ratchet-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "a.ts"), "export const A = 1;\n");
      writeFileSync(join(dir, "src", "b.ts"), "export const B = 2;\n");
      writeFileSync(join(dir, "src", "main.ts"), 'import { A } from "./a.ts";\nimport { B } from "./b.ts";\nexport const M = A + B;\n// line 4\n');
      buildGraphFiles(dir);
      expect(checkGraphFiles(dir, "docs/architecture", { maxLines: 10, maxFanOut: 5 }).ok).toBe(true);
      const badLines = checkGraphFiles(dir, "docs/architecture", { maxLines: 2, maxFanOut: 5 });
      expect(badLines.ok).toBe(false);
      expect(badLines.errors.some((e) => e.includes("maxLines"))).toBe(true);
      const badFanOut = checkGraphFiles(dir, "docs/architecture", { maxLines: 10, maxFanOut: 1 });
      expect(badFanOut.ok).toBe(false);
      expect(badFanOut.errors.some((e) => e.includes("maxFanOut"))).toBe(true);

      // Python top-level cycle detection
      mkdirSync(join(dir, "scripts"), { recursive: true });
      writeFileSync(join(dir, "scripts", "py_a.py"), "import py_b\n");
      writeFileSync(join(dir, "scripts", "py_b.py"), "import py_a\n");
      buildGraphFiles(dir);
      const pyBad = checkGraphFiles(dir, "docs/architecture", { maxLines: 10, maxFanOut: 5 });
      expect(pyBad.ok).toBe(false);
      expect(pyBad.errors.some((e) => e.includes("Python top-level circular dependency"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("repository src/ graph has zero circular dependencies and up-to-date architecture docs", () => {
    const root = resolve(import.meta.dir, "..", "..");
    const res = checkGraphFiles(root);
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
    expect(res.report.python?.moduleCount).toBeGreaterThan(20);
    expect(res.report.python?.topLevelCycles).toEqual([]);
  });
});
