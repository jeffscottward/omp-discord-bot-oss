import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card job-title-follows-answer (owner 2026-10-29): `fm title` retitles a card when an owner answer changes its scope.
const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
let dir = "";
let env: Record<string, string> = {};
const card = (id: string) => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === id);
const fm = (...args: string[]) => {
  const r = Bun.spawnSync(["python3", "-B", FM, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fm-title-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", FM_DIR: dir,
    REPORTS_WEB_DIR: dir, FM_ITEMS: join(dir, "items.json"), FM_SPAWN_STATE: join(dir, "spawn"),
    FM_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), FM_BY: "test", FM_NO_HERDR: "1",
  };
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [{ id: "leaps", t: "Take LEAPS trading live", s: "running", job: "wB:p1", stack: "firstmate" }] }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("fm title sets the new title and keeps the old one in tPrev", () => {
  const r = fm("title", "leaps", "LEAPS", "paper-only", "(disarmed)");
  expect(r.code).toBe(0);
  expect(r.out).toContain("leaps title -> LEAPS paper-only (disarmed)");
  expect(card("leaps").t).toBe("LEAPS paper-only (disarmed)");
  expect(card("leaps").tPrev).toBe("Take LEAPS trading live");
  expect(card("leaps").s).toBe("running");
});

test("fm title refuses an unknown card or an empty title", () => {
  expect(fm("title", "nope", "x").code).not.toBe(0);
  expect(fm("title", "leaps", "  ").code).not.toBe(0);
  expect(card("leaps").t).toBe("Take LEAPS trading live");
});

test("fm title never renames a trading card's tab (the board shows tab names)", () => {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [{ id: "tr", t: "LEAPS", area: "trading", s: "running", job: ["wB:p1", "wB:p2"] }] }));
  const r = fm("title", "tr", "Sell 100 at 5");
  expect(r.code).toBe(0);
  expect(r.out).toContain("tab not renamed: trading card");
  expect(card("tr").t).toBe("Sell 100 at 5");
});

test("fm title with the same title is a no-op", () => {
  const r = fm("title", "leaps", "Take LEAPS trading live");
  expect(r.out).toContain("title unchanged");
  expect(card("leaps").tPrev).toBeUndefined();
});
