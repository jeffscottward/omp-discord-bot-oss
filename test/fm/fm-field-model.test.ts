import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card autogrind-dual-model-throughput: fm-spawn writes the job model; the card can force a lane.
const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");

test("fm field accepts model and lane", () => {
  const dir = mkdtempSync(join(tmpdir(), "fm-model-"));
  const items = join(dir, "items.json");
  writeFileSync(items, JSON.stringify({ items: [{ id: "x1", s: "planned", t: "t", area: "ai" }] }));
  const env = { ...process.env, FM_ITEMS: items, FM_DIR: dir };
  const run = (...a: string[]) => Bun.spawnSync(["python3", "-B", FM, ...a], { env });
  expect(run("field", "x1", "model", "antigravity-cli/gemini-4-neon").exitCode).toBe(0);
  expect(run("field", "x1", "lane", "claude").exitCode).toBe(0);
  const got = JSON.parse(run("get", "x1").stdout.toString());
  expect(got.model).toBe("antigravity-cli/gemini-4-neon");
  expect(got.lane).toBe("claude");
});
