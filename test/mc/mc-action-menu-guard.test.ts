import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card fm-needsyou-dead-link-audit (owner 2026-11-25): Needs you showed a card whose owner action pointed at a
// source message with no ask menu. mc now refuses an owner action unless the card has a menu link (q).
const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
const MENU = "https://discord.com/channels/1/2/3";
let dir = "";
let env: Record<string, string> = {};

const items = (list: object[]) => writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
const card = (id: string) => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === id);
function mc(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", MC, ...args], { env });
  return { code: r.exitCode, err: r.stderr.toString() };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-actq-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", MC_DIR: dir,
    REPORTS_WEB_DIR: dir, MC_ITEMS: join(dir, "items.json"), MC_SPAWN_STATE: join(dir, "spawn"),
    MC_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), MC_FOUND_BY_GUARD: "0",
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("mc action refuses a card with only a src link (the dead-link fail case)", () => {
  items([{ id: "c", t: "C", s: "blocked", src: MENU }]);
  const r = mc("action", "c", "Read the linked message and reply in Discord");
  expect(r.code).not.toBe(0);
  expect(r.err).toContain("menu link");
  expect(card("c").action).toBeUndefined();
});

test("mc set --action refuses without q; works with q", () => {
  items([{ id: "c", t: "C", s: "running" }, { id: "d", t: "D", s: "running", q: MENU }]);
  expect(mc("set", "c", "blocked", "x", "--action", "Pick one").code).not.toBe(0);
  expect(card("c").action).toBeUndefined();
  expect(mc("set", "d", "waiting", "x", "--action", "Pick one").code).toBe(0);
  expect(card("d").action).toBe("Pick one");
});

test("mc add --action needs --q", () => {
  items([]);
  expect(mc("add", "e", "blocked", "infra", "E", "--src", MENU, "--action", "Reply").code).not.toBe(0);
  expect(card("e")).toBeUndefined();
});
