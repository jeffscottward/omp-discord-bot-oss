// Card chief-internal-rename: live files still hold the old stack name; every loader maps it to "chief".
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFollow } from "../../src/channels/threadfollow.ts";
import { loadConfig } from "../../src/config.ts";
import { adoptOldEnv } from "../../src/core/mc-env.ts";
import { loadRouterState, mergeStacks } from "../../src/router/router.ts";
import { loadCatalog, parseCatalog, upsertStack } from "../../src/router/stackcatalog.ts";
import { parseStackCategories } from "../../src/router/stackcats.ts";

const file = (name: string, data: unknown) => {
  const f = join(mkdtempSync(join(tmpdir(), "old-stack-")), name);
  writeFileSync(f, JSON.stringify(data));
  return f;
};

test("catalog, categories, router state and follow state", () => {
  const stacks = mergeStacks(parseCatalog({ stacks: [{ name: "firstmate", emoji: "👷" }] }).stacks);
  expect(stacks.filter((s) => ["chief", "firstmate"].includes(s.name)).map((s) => s.name)).toEqual(["chief"]);
  expect(mergeStacks([{ name: "firstmate" }]).some((s) => s.name === "firstmate")).toBe(false);
  expect(parseStackCategories({ firstmate: ["1"], chief: ["2"], kb: ["3"] })).toEqual({ chief: ["1", "2"], kb: ["3"] });
  const st = loadRouterState(file("state.json", { threads: { firstmate: "9" }, msgs: { m: { stack: "firstmate", at: 1 } } }));
  expect([st.threads, st.msgs]).toEqual([{ chief: "9" }, { m: { stack: "chief", at: 1 } }]);
  expect(loadFollow(file("follow.json", { member: { firstmate: true }, lastActive: { firstmate: 5 }, thread: { firstmate: "9" } }))).toEqual({ member: { chief: true }, lastActive: { chief: 5 }, thread: { chief: "9" } });
});

test("an update of the main stack changes the old entry, and the old area routes to its stack", () => {
  const f = file("stacks.json", { version: 1, stacks: [{ name: "firstmate", emoji: "👷", description: "old" }, { name: "meta-dev", areas: ["firstmate", "ops"] }] });
  expect(upsertStack({ name: "chief", description: "new" }, { file: f }).added).toBe(false);
  expect(upsertStack({ name: "firstmate", description: "new" }, { file: f }).added).toBe(false);
  const c = loadCatalog(f).stacks;
  expect(c.map((s) => [s.name, s.description, s.areas])).toEqual([["chief", "new", undefined], ["meta-dev", undefined, ["chief", "ops"]]]);
});

test("config.json keys and environment names", () => {
  const c = loadConfig(file("config.json", { firstmateChannelId: "123", fmDir: "/tmp/x", mcClean: { enabled: false }, fmClean: { enabled: true } }));
  expect([c.chiefChannelId, c.mcDir, c.mcClean.enabled]).toEqual(["123", "/tmp/x", false]);
  const env = { FM_DIR: "/tmp/x", MC_DIR: "/live", OMP_BOT_FIRSTMATE_PANE: "w:p", FMT: "1" };
  adoptOldEnv(env as never);
  expect(env as unknown).toEqual({ MC_DIR: "/tmp/x", OMP_BOT_CHIEF_PANE: "w:p", FMT: "1" });
});
