// Card chief-internal-rename: the Python tests of the rename tools, and no new old name in a live file.
import { expect, test } from "bun:test";
import { join, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "..", "..");

test.each(["test_mc_rename.py", "test_mc_env.py"])("%s", (name) => {
  const r = Bun.spawnSync(["python3", "-W", "ignore", join(REPO, "scripts", name)]);
  expect(r.stderr.toString()).toContain("\nOK");
  expect(r.exitCode).toBe(0);
}, 60_000);

test("no live file has an old tracker name", () => {
  const r = Bun.spawnSync(["python3", join(REPO, "scripts/mc_rename.py"), "check"]);
  expect(r.stdout.toString()).toBe("");
  expect(r.exitCode).toBe(0);
}, 60_000);
