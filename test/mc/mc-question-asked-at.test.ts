/** Cards autogrind-release-link-cleared, autogrind-asked-link-gaps: `qAt` and `asked` keep when and which question links a card got, also when cleared. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
const MENU = "https://discord.com/channels/1/2/3";
const OTHER = "https://discord.com/channels/1/2/4";
let dir = "";
let env: Record<string, string> = {};
const items = (list: object[]) => writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
const card = () => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items[0];
const mc = (...args: string[]) => expect(Bun.spawnSync(["python3", "-B", MC, ...args], { env }).exitCode).toBe(0);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-qat-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", MC_DIR: dir,
    REPORTS_WEB_DIR: dir, MC_ITEMS: join(dir, "items.json"), MC_SPAWN_STATE: join(dir, "spawn"),
    MC_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), MC_FOUND_BY_GUARD: "0", MC_BOT_STATE_DIR: dir,
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("a new question link sets qAt; the same link and a cleared link do not", () => {
  items([{ id: "c", t: "C", s: "partial", q: MENU, qAt: 5 }]);
  mc("q", "c", MENU);
  expect(card().qAt).toBe(5);
  const t0 = Date.now();
  mc("q", "c", OTHER);
  const at = card().qAt;
  expect(at).toBeGreaterThanOrEqual(t0);
  mc("q", "c", "-");
  expect(card().q).toBeUndefined();
  expect(card().qAt).toBe(at);
  expect(card().asked).toEqual(["3", "4"]);
});

test("the last ten question links stay on the card, newest last", () => {
  items([{ id: "c", t: "C", s: "partial" }]);
  for (let i = 1; i <= 12; i++) mc("q", "c", `https://discord.com/channels/1/2/${100 + i}`);
  mc("q", "c", "https://discord.com/channels/1/2/105");
  expect(card().asked).toEqual(["103", "104", "106", "107", "108", "109", "110", "111", "112", "105"]);
});

test("a new src link counts too; other fields do not", () => {
  items([{ id: "c", t: "C", s: "partial", src: MENU }]);
  mc("field", "c", "priority", "p1");
  mc("field", "c", "src", MENU);
  mc("field", "c", "src", "-");
  expect(card().qAt).toBeUndefined();
  mc("field", "c", "src", OTHER);
  expect(card().qAt).toBeGreaterThan(0);
});

/** The bot's state for menu MENU: answered by the owner, auto-decided by the bot, or gone (neither open nor answered). */
const botState = {
  answered: () => writeFileSync(join(dir, "asks.json"), JSON.stringify({
    sets: [], closed: [{ answered: true, questions: [{ id: "x" }], messageIds: { "0": "3" }, answers: { x: ["Keep it parked"] } }],
  })),
  "auto-decided": () => writeFileSync(join(dir, "decisions.jsonl"), `${JSON.stringify({ id: "d", questionId: "x", messageId: "3" })}\n`),
  gone: () => writeFileSync(join(dir, "asks.json"), JSON.stringify({ sets: [], closed: [] })),
};

test("links set by mc add stay in asked when they are cleared", () => {
  items([]);
  mc("add", "c", "partial", "meta-dev", "C", "--q", MENU, "--src", OTHER);
  mc("q", "c", "-");
  expect(card()).toMatchObject({ asked: ["3", "4"], src: OTHER });
  mc("field", "c", "src", "-");
  expect(card().src).toBeUndefined();
  expect(card().asked).toEqual(["3", "4"]);
  expect(card().qAt).toBeUndefined();
});

for (const [menu, cmd] of [
  ["gone", ["q", "c", "-"]],
  ["gone", ["set", "c", "done", "ok"]],
  ["gone", ["set", "c", "running"]],
  ["answered", ["set", "c", "running"]],
  ["auto-decided", ["set", "c", "running"]],
  ["answered", ["set", "c", "waiting", "--action", "Pick one"]],
  ["auto-decided", ["set", "c", "waiting", "--action", "Pick one"]],
  ["answered", ["set", "c", "open", "--action", "Pick one"]],
  ["auto-decided", ["set", "c", "open", "--action", "Pick one"]],
] as [keyof typeof botState, string[]][]) {
  test(`a link from before asked existed is kept: mc ${cmd.slice(0, 3).join(" ")}, menu ${menu}`, () => {
    botState[menu]();
    items([{ id: "c", t: "C", s: "partial", job: "wZ:p1", q: MENU }]);
    mc(...cmd);
    expect(card().q).toBeUndefined();
    expect(card().asked).toEqual(["3"]);
    expect(card().qAt).toBeUndefined();
  });
}

test("a src link from before asked existed is kept when it is cleared", () => {
  items([{ id: "c", t: "C", s: "partial", src: MENU }]);
  mc("field", "c", "src", "-");
  expect(card().src).toBeUndefined();
  expect(card().asked).toEqual(["3"]);
});

for (const menu of ["answered", "auto-decided"] as const)
  for (const state of ["waiting", "open"])
    test(`mc add ${state} keeps the id of a menu that is ${menu}`, () => {
      botState[menu]();
      items([]);
      mc("add", "c", state, "meta-dev", "C", "--q", MENU, "--action", "Pick one");
      expect(card()).toMatchObject({ s: "partial", asked: ["3"] });
      expect(card().q).toBeUndefined();
    });

test("clearing a link that is not there records nothing", () => {
  items([{ id: "c", t: "C", s: "partial", src: MENU }]);
  mc("q", "c", "-");
  mc("set", "c", "done", "ok");
  expect(card()).not.toHaveProperty("asked");
});

test("a card without a link gets no asked", () => {
  items([]);
  mc("add", "c", "partial", "meta-dev", "C");
  mc("q", "c", "-");
  mc("field", "c", "src", "-");
  mc("set", "c", "done", "ok");
  expect(card()).not.toHaveProperty("asked");
});

test("a value of asked that is no list (a job can write it) does not stop mc", () => {
  items([{ id: "c", s: "partial", t: "C", q: "https://discord.com/channels/1/2/7", asked: 5 }]);
  mc("q", "c", "-");
  expect(card()).toMatchObject({ asked: ["7"] });
});

test("mc has no direct it.pop or del of q or src outside drop_link", () => {
  expect(readFileSync(MC, "utf8").match(/\bit\.pop\(\s*['"](q|src)['"]|\bdel it\[\s*['"](q|src)['"]/g)).toBeNull();
});
