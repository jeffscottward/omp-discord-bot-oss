import { expect, test } from "bun:test";
import { GUARD_TESTS, select } from "../../scripts/impacted-tests.ts";

test("src change selects its importing tests plus guard tests", () => {
  const s = select(["src/config.ts"]);
  expect(s.all).toBe(false);
  expect(s.tests.length).toBeGreaterThan(0);
  for (const g of GUARD_TESTS) expect(s.tests).toContain(g);
});

test("non-TS files and preload modules select ALL", () => {
  expect(select(["scripts/fm_gates.py"]).all).toBe(true);
  expect(select(["kit/bin/fm"]).all).toBe(true);
  expect(select(["src/security/secrets.ts"]).all).toBe(true);
  expect(select(["test/tmproot.ts"]).all).toBe(true);
}, 15_000);

test("global inputs and unmapped files select ALL", () => {
  expect(select(["package.json"]).all).toBe(true);
  expect(select(["test/setup.ts"]).all).toBe(true);
  expect(select([["docs", "zz-unref" + Date.now() + ".md"].join("/")]).all).toBe(true);
}, 15_000);

test("the script selects its own test", () => {
  expect(select(["scripts/impacted-tests.ts"]).tests).toContain("test/core/impacted-tests.test.ts");
});

test("tests that launch a script also depend on the script's imports", () => {
  expect(select(["src/ops/alertpause.ts"]).tests).toContain("test/fm/reminders-addqueue-dateguard.test.ts");
  expect(select(["kit/reminders-inbox/addqueue.ts"]).tests).toContain("test/fm/reminders-addqueue-newline.test.ts");
});
