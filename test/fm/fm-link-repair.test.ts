import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card sweep-card-audit-1115: fm-history-sweep moves card src/q links with FM_LINK_REPAIR=1. That write must not
// bump cts/by/hist, so 641 old cards no longer look created by the sweep on the day it ran.
const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
const U = "https://discord.com/channels/1/2/";

function fm(dir: string, args: string[], extra: Record<string, string>) {
  return Bun.spawnSync(["python3", "-B", FM, ...args], {
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", FM_DIR: dir, FM_BOT_STATE_DIR: join(dir, "bot"), ...extra },
  });
}

test("FM_LINK_REPAIR moves src without touching cts/by/hist; a normal write still touches", () => {
  const dir = mkdtempSync(join(tmpdir(), "fm-linkrepair-"));
  const old = { id: "c", t: "Old card", s: "backlog", src: `${U}10`, cts: 1000, by: "manual", hist: [{ by: "manual", cts: 1000 }] };
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [old] }));
  const copy = `${U}99`;
  const r = fm(dir, ["field", "c", "src", copy, "--force"], { FM_BY: "bot:fm-history-sweep", FM_LINK_REPAIR: "1" });
  expect(r.exitCode).toBe(0);
  const it = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items[0];
  expect(it.src).toBe(copy);
  expect(it.cts).toBe(1000);
  expect(it.by).toBe("manual");
  expect(it.hist).toEqual([{ by: "manual", cts: 1000 }]);
  // fm q goes through stamp(): `changed` must stay as well.
  const d = JSON.parse(readFileSync(join(dir, "items.json"), "utf8"));
  d.items[0].changed = "2026-10-18 17:16";
  writeFileSync(join(dir, "items.json"), JSON.stringify(d));
  expect(fm(dir, ["q", "c", `${U}98`], { FM_BY: "bot:fm-history-sweep", FM_LINK_REPAIR: "1" }).exitCode).toBe(0);
  const q = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items[0];
  expect(q.q).toBe(`${U}98`);
  expect(q.changed).toBe("2026-10-18 17:16");
  expect(q.cts).toBe(1000);
  fm(dir, ["field", "c", "src", `${U}11`, "--force"], { FM_BY: "x" });
  const it2 = JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items[0];
  expect(it2.by).toBe("x");
  expect(it2.cts).toBeGreaterThan(1000);
});
