import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { isTestFile, scanRepo, scanSourceText } from "../../scripts/check-guardrails.ts";

describe("isTestFile", () => {
  test("classifies TypeScript and Python test paths accurately", () => {
    expect(isTestFile("test/guardrails.test.ts")).toBe(true);
    expect(isTestFile("src/compactbase.test.ts")).toBe(true);
    expect(isTestFile("scripts/test_fm_flow.py")).toBe(true);
    expect(isTestFile("scripts/fm_audit_jev_test.py")).toBe(true);

    expect(isTestFile("src/main.ts")).toBe(false);
    expect(isTestFile("scripts/fm-autogrind")).toBe(false);
    expect(isTestFile("kit/bin/fm-stallheal")).toBe(false);
  });
});

describe("scanSourceText", () => {
  test("flags test.only / it.only / describe.only in test files", () => {
    const v = scanSourceText("test/foo.test.ts", 'describe.only("x", () => {\n  test.only("y", () => {});\n});'); // guardrail-ok: unit test fixture for no-test-only
    expect(v.map((x) => `${x.rule}:${x.line}`)).toEqual(["no-test-only:1", "no-test-only:2"]);
  });

  test("flags pgrep/pkill -f and --full including split flags, skips comments", () => {
    const src = [
      "// pgrep -f safe-comment",
      'exec("pgrep -u root -f my-worker");',
      'exec("pkill --full my-worker");',
      'exec("pgrep -x my-worker");',
    ].join("\n");
    const v = scanSourceText("src/worker.ts", src);
    expect(v.map((x) => `${x.rule}:${x.line}`)).toEqual(["no-pgrep-f:2", "no-pgrep-f:3"]);
  });

  test("flags git --no-verify invocations but allows prose mentions", () => {
    const src = [
      'const prompt = "Commit cleanly (never `--no-verify`)";',
      'exec("git commit --no-verify -m oops");',
    ].join("\n");
    const v = scanSourceText("scripts/deploy.sh", src);
    expect(v.map((x) => `${x.rule}:${x.line}`)).toEqual(["no-no-verify:2"]);
  });

  test("flags git push --force / -f but allows --force-with-lease", () => {
    const src = [
      'exec("git push --force-with-lease origin ws/foo");',
      'exec("git push --force origin main");',
      'exec("git push -f origin main");',
    ].join("\n");
    const v = scanSourceText("scripts/merge.sh", src);
    expect(v.map((x) => `${x.rule}:${x.line}`)).toEqual(["no-force-push:2", "no-force-push:3"]);
  });

  test("flags debugger and quoted/unquoted NODE_TLS_REJECT_UNAUTHORIZED=0 in src/ and scripts/", () => {
    const src = [
      "debugger;",
      'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";',
      "NODE_TLS_REJECT_UNAUTHORIZED=0 bun run x.ts",
    ].join("\n");
    const v = scanSourceText("scripts/net.sh", src);
    expect(v.map((x) => `${x.rule}:${x.line}`)).toEqual(["no-debugger:1", "no-tls-disable:2", "no-tls-disable:3"]);
  });

  test("honors guardrail-ok: escape hatch and skips Python def _self_test blocks", () => {
    const ts = 'exec("git push --force origin test"); // guardrail-ok: intentional policy test fixture\n';
    expect(scanSourceText("src/policy.ts", ts)).toEqual([]);

    const py = [
      "#!/usr/bin/env python3",
      "def _self_test():",
      "# col-0 comment inside selftest",
      '    check("git push --force", True)',
      "",
      "def test_connection():",
      '    run("git push --force origin main")',
    ].join("\n");
    const v = scanSourceText("scripts/tool", py);
    expect(v.map((x) => `${x.rule}:${x.line}`)).toEqual(["no-force-push:7"]);
  });
});

describe("scanRepo", () => {
  test("passes with zero violations on this repository", () => {
    const root = resolve(import.meta.dir, "..", "..");
    const res = scanRepo(root);
    expect(res.filesScanned).toBeGreaterThan(50);
    expect(res.violations).toEqual([]);
  });
});
