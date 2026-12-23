/** Card autogrind-release-link-cleared: `qAt` and `asked` keep when and which question links a card got, also when cleared. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
const MENU = "https://discord.com/channels/1/2/3";
const OTHER = "https://discord.com/channels/1/2/4";
let dir = "";
let env: Record<string, string> = {};
const items = (list: object[]) => writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
const card = () => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items[0];
const fm = (...args: string[]) => expect(Bun.spawnSync(["python3", "-B", FM, ...args], { env }).exitCode).toBe(0);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fm-qat-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", FM_DIR: dir,
    REPORTS_WEB_DIR: dir, FM_ITEMS: join(dir, "items.json"), FM_SPAWN_STATE: join(dir, "spawn"),
    FM_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), FM_FOUND_BY_GUARD: "0",
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a new question link sets qAt; the same link and a cleared link do not", () => {
  items([{ id: "c", t: "C", s: "partial", q: MENU, qAt: 5 }]);
  fm("q", "c", MENU);
  expect(card().qAt).toBe(5);
  const t0 = Date.now();
  fm("q", "c", OTHER);
  const at = card().qAt;
  expect(at).toBeGreaterThanOrEqual(t0);
  fm("q", "c", "-");
  expect(card().q).toBeUndefined();
  expect(card().qAt).toBe(at);
  expect(card().asked).toEqual(["3", "4"]);
});

test("the last ten question links stay on the card, newest last", () => {
  items([{ id: "c", t: "C", s: "partial" }]);
  for (let i = 1; i <= 12; i++) fm("q", "c", `https://discord.com/channels/1/2/${100 + i}`);
  fm("q", "c", "https://discord.com/channels/1/2/105");
  expect(card().asked).toEqual(["103", "104", "106", "107", "108", "109", "110", "111", "112", "105"]);
});

test("a new src link counts too; other fields do not", () => {
  items([{ id: "c", t: "C", s: "partial", src: MENU }]);
  fm("field", "c", "priority", "p1");
  fm("field", "c", "src", MENU);
  fm("field", "c", "src", "-");
  expect(card().qAt).toBeUndefined();
  fm("field", "c", "src", OTHER);
  expect(card().qAt).toBeGreaterThan(0);
});
