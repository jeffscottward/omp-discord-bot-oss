import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card job-title-follows-answer (owner 2026-10-29): `mc title` retitles a card when an owner answer changes its scope.
const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
let dir = "";
let env: Record<string, string> = {};
const card = (id: string) => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === id);
const mc = (...args: string[]) => {
  const r = Bun.spawnSync(["python3", "-B", MC, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-title-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", MC_DIR: dir,
    REPORTS_WEB_DIR: dir, MC_ITEMS: join(dir, "items.json"), MC_SPAWN_STATE: join(dir, "spawn"),
    MC_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), MC_BY: "test", MC_NO_HERDR: "1",
  };
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [{ id: "leaps", t: "Take LEAPS trading live", s: "running", job: "wB:p1", stack: "chief" }] }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("mc title sets the new title and keeps the old one in tPrev", () => {
  const r = mc("title", "leaps", "LEAPS", "paper-only", "(disarmed)");
  expect(r.code).toBe(0);
  expect(r.out).toContain("leaps title -> LEAPS paper-only (disarmed)");
  expect(card("leaps").t).toBe("LEAPS paper-only (disarmed)");
  expect(card("leaps").tPrev).toBe("Take LEAPS trading live");
  expect(card("leaps").s).toBe("running");
});

test("mc title refuses an unknown card or an empty title", () => {
  expect(mc("title", "nope", "x").code).not.toBe(0);
  expect(mc("title", "leaps", "  ").code).not.toBe(0);
  expect(card("leaps").t).toBe("Take LEAPS trading live");
});

test("mc title never renames a trading card's tab (the board shows tab names)", () => {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [{ id: "tr", t: "LEAPS", area: "trading", s: "running", job: ["wB:p1", "wB:p2"] }] }));
  const r = mc("title", "tr", "Sell 100 at 5");
  expect(r.code).toBe(0);
  expect(r.out).toContain("tab not renamed: trading card");
  expect(card("tr").t).toBe("Sell 100 at 5");
});

test("mc title with the same title is a no-op", () => {
  const r = mc("title", "leaps", "Take LEAPS trading live");
  expect(r.out).toContain("title unchanged");
  expect(card("leaps").tPrev).toBeUndefined();
});
