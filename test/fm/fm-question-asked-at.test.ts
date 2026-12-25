/** Cards autogrind-release-link-cleared, autogrind-asked-link-gaps: `qAt` and `asked` keep when and which question links a card got, also when cleared. */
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
    FM_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), FM_FOUND_BY_GUARD: "0", FM_BOT_STATE_DIR: dir,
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

/** The bot's state for menu MENU: answered by the owner, auto-decided by the bot, or gone (neither open nor answered). */
const botState = {
  answered: () => writeFileSync(join(dir, "asks.json"), JSON.stringify({
    sets: [], closed: [{ answered: true, questions: [{ id: "x" }], messageIds: { "0": "3" }, answers: { x: ["Keep it parked"] } }],
  })),
  "auto-decided": () => writeFileSync(join(dir, "decisions.jsonl"), `${JSON.stringify({ id: "d", questionId: "x", messageId: "3" })}\n`),
  gone: () => writeFileSync(join(dir, "asks.json"), JSON.stringify({ sets: [], closed: [] })),
};

test("links set by fm add stay in asked when they are cleared", () => {
  items([]);
  fm("add", "c", "partial", "meta-dev", "C", "--q", MENU, "--src", OTHER);
  fm("q", "c", "-");
  expect(card()).toMatchObject({ asked: ["3", "4"], src: OTHER });
  fm("field", "c", "src", "-");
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
  test(`a link from before asked existed is kept: fm ${cmd.slice(0, 3).join(" ")}, menu ${menu}`, () => {
    botState[menu]();
    items([{ id: "c", t: "C", s: "partial", job: "wZ:p1", q: MENU }]);
    fm(...cmd);
    expect(card().q).toBeUndefined();
    expect(card().asked).toEqual(["3"]);
    expect(card().qAt).toBeUndefined();
  });
}

test("a src link from before asked existed is kept when it is cleared", () => {
  items([{ id: "c", t: "C", s: "partial", src: MENU }]);
  fm("field", "c", "src", "-");
  expect(card().src).toBeUndefined();
  expect(card().asked).toEqual(["3"]);
});

for (const menu of ["answered", "auto-decided"] as const)
  for (const state of ["waiting", "open"])
    test(`fm add ${state} keeps the id of a menu that is ${menu}`, () => {
      botState[menu]();
      items([]);
      fm("add", "c", state, "meta-dev", "C", "--q", MENU, "--action", "Pick one");
      expect(card()).toMatchObject({ s: "partial", asked: ["3"] });
      expect(card().q).toBeUndefined();
    });

test("clearing a link that is not there records nothing", () => {
  items([{ id: "c", t: "C", s: "partial", src: MENU }]);
  fm("q", "c", "-");
  fm("set", "c", "done", "ok");
  expect(card()).not.toHaveProperty("asked");
});

test("a card without a link gets no asked", () => {
  items([]);
  fm("add", "c", "partial", "meta-dev", "C");
  fm("q", "c", "-");
  fm("field", "c", "src", "-");
  fm("set", "c", "done", "ok");
  expect(card()).not.toHaveProperty("asked");
});

test("a value of asked that is no list (a job can write it) does not stop fm", () => {
  items([{ id: "c", s: "partial", t: "C", q: "https://discord.com/channels/1/2/7", asked: 5 }]);
  fm("q", "c", "-");
  expect(card()).toMatchObject({ asked: ["7"] });
});

test("fm has no direct it.pop or del of q or src outside drop_link", () => {
  expect(readFileSync(FM, "utf8").match(/\bit\.pop\(\s*['"](q|src)['"]|\bdel it\[\s*['"](q|src)['"]/g)).toBeNull();
});
