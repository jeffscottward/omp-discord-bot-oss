import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  checkDirectoryHygiene,
  checkRepoDirectoryHygiene,
  normalizeDirName,
} from "../../scripts/check-directory-hygiene.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

describe("scripts/check-directory-hygiene.ts", () => {
  test("normalizeDirName strips case, separators, and single trailing plural s while preserving dots", () => {
    expect(normalizeDirName("test")).toBe("test");
    expect(normalizeDirName("tests")).toBe("test");
    expect(normalizeDirName("remote-vps")).toBe("remotevp");
    expect(normalizeDirName("remote_vps")).toBe("remotevp");
    expect(normalizeDirName("RemoteVPS")).toBe("remotevp");
    expect(normalizeDirName("firstmate-index.path.d")).toBe("firstmateindex.path.d");
    expect(normalizeDirName("firstmate-index.service.d")).toBe("firstmateindex.service.d");
    expect(normalizeDirName("bin")).toBe("bin");
    expect(normalizeDirName("bin-trusted")).toBe("bintrusted");
    expect(normalizeDirName("ci")).toBe("ci");
  });

  test("blocks near-duplicate sibling directories at root and nested levels", () => {
    const violations = checkDirectoryHygiene([
      "test/core/a.test.ts",
      "tests/b.py",
      "infra/remote-vps/web/README.md",
      "infra/remotevps/Caddyfile",
      "src/main.ts",
    ]);
    expect(violations.map((v) => `${v.rule}:${v.path}`)).toEqual([
      "no-duplicate-sibling-dirs:.",
      "no-duplicate-sibling-dirs:infra",
    ]);
  });

  test("blocks TS/JS test files outside test/, systemd units in scripts/, and tracked bytecode", () => {
    const violations = checkDirectoryHygiene([
      "src/ask/foo.test.ts",
      "scripts/bar.spec.js",
      "scripts/demo.service",
      "scripts/demo.timer",
      "test/py/__pycache__/x.cpython-312.pyc",
    ]);
    expect(violations.map((v) => v.rule)).toEqual([
      "no-ts-tests-outside-test",
      "no-ts-tests-outside-test",
      "no-systemd-units-in-scripts",
      "no-systemd-units-in-scripts",
      "no-tracked-bytecode",
    ]);
  });

  test("allows legitimate non-duplicate siblings and CI-pinned Python tests (Goldfish F6)", () => {
    const violations = checkDirectoryHygiene([
      "kit/systemd/firstmate-index.path.d/trigger-limit.conf",
      "kit/systemd/firstmate-index.service.d/no-start-limit.conf",
      "gate/bin/sudo",
      "gate/bin-trusted/omp-approve",
      "kit/bin/fm",
      "kit/ci/review-freshness.github.yml",
      "docs/router/router.machine.ts",
      "docs/router-never-run-mq-in-firstmate/plan.md",
      "scripts/test_fm_flow.py",
      "kit/bin/test_fm_jobwatch.py",
    ]);
    expect(violations).toEqual([]);
  });

  test("live repository passes with zero hygiene violations", () => {
    const res = checkRepoDirectoryHygiene(REPO_ROOT);
    expect(res.filesChecked).toBeGreaterThan(100);
    expect(res.violations).toEqual([]);
  });

  test("README.md Directory Structure paths exist on disk", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    const treeMatch = readme.match(/## Directory Structure\s+```text\n([\s\S]*?)\n```/);
    expect(treeMatch).not.toBeNull();
    const lines = treeMatch![1]!.split("\n").slice(1); // skip repo root line
    const stack: string[] = [];
    const checked: string[] = [];
    for (const line of lines) {
      const m = line.match(/^([│ ]*)(?:├── |└── )([^\s#]+)/);
      if (!m) continue;
      const depth = Math.floor(m[1]!.length / 4);
      const token = m[2]!.replace(/\/$/, "");
      if (token.includes("*")) continue;
      stack.length = depth;
      stack[depth] = token;
      const rel = stack.join("/");
      checked.push(rel);
      expect(existsSync(join(REPO_ROOT, rel))).toBe(true);
    }
    expect(checked.length).toBeGreaterThan(20);
  });
});
