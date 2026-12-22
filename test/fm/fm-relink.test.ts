import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Card ux-stable-threads-links (owner 2026-11-12): purge-archive.py deletes finished job channels (owner rule
// 2026-11-05); 38 done cards still linked a deleted channel. `fm relink` points them at the saved copy.
const FM = join(import.meta.dir, "..", "..", "kit", "bin", "fm");
const G = "1450000000012582912";
const DEAD = "1450000000197132288";
const DEAD_THREAD = "1450000000201326592";
const LIVE = "1450000000209715200";
const SAVED = `https://rig.example.ts.net/reports/discord-archive/${DEAD}.html`;
const msg = (ch: string, m: string) => `https://discord.com/channels/${G}/${ch}/${m}`;
let dir = "";
let env: Record<string, string> = {};
const items = () => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items as Record<string, unknown>[];
const card = (id: string) => items().find((i) => i.id === id)!;
const fm = (...args: string[]) => {
  const r = Bun.spawnSync(["python3", "-B", FM, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const CARDS = [
  { id: "src-only", s: "done", t: "a", src: msg(DEAD, "11"), cts: 100, changed: "2026-10-30 10:00", n: "done: shipped" },
  { id: "src-and-pr", s: "done", t: "b", src: msg(DEAD, "12"), l: "https://github.com/x/y/pull/7", cts: 200, n: "done" },
  { id: "dead-l", s: "done", t: "c", src: msg(LIVE, "13"), l: msg(DEAD, "14"), cts: 300 },
  { id: "q-in-thread", s: "done", t: "d", q: msg(DEAD_THREAD, "15"), cts: 400 },
  { id: "other", s: "done", t: "e", src: msg(LIVE, "16"), cts: 500 },
];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fm-relink-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", FM_DIR: dir,
    REPORTS_WEB_DIR: dir, FM_ITEMS: join(dir, "items.json"), FM_BY: "test", FM_NO_HERDR: "1",
  };
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: CARDS }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("fm relink: cards linking a deleted channel (or its thread) point at the saved copy; q/src stay Discord links", () => {
  const r = fm("relink", `${DEAD},${DEAD_THREAD}`, SAVED);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  // Empty `l`: the saved copy goes there, at the linked message.
  expect(card("src-only")).toMatchObject({ l: `${SAVED}#m11`, src: msg(DEAD, "11"), n: "done: shipped" });
  // `l` holds a PR: it stays; one note line names the saved copy.
  expect(card("src-and-pr")).toMatchObject({ l: "https://github.com/x/y/pull/7", src: msg(DEAD, "12") });
  expect(card("src-and-pr").n).toBe(`done\n📦 Discord channel deleted; saved copy: ${SAVED}#m12`);
  // `l` itself linked the deleted channel: replaced.
  expect(card("dead-l")).toMatchObject({ l: `${SAVED}#m14`, src: msg(LIVE, "13") });
  expect(card("q-in-thread")).toMatchObject({ l: `${SAVED}#m15`, q: msg(DEAD_THREAD, "15") });
  expect(card("other")).toEqual(CARDS[4]!);
  // A link repair is no card change: Done order (cts) and the status time stay.
  expect(items().map((i) => [i.id, i.cts, i.changed, i.by])).toEqual(CARDS.map((c) => [c.id, c.cts, c.changed, undefined]));
  expect(r.out.trim().split("\n")).toHaveLength(4);
});

test("fm relink is idempotent; --dry-run writes nothing; bad arguments are refused", () => {
  const dry = fm("relink", DEAD, SAVED, "--dry-run");
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("(dry run) src-only l -> ");
  expect(card("src-only").l).toBeUndefined();
  expect(fm("relink", DEAD, SAVED).code).toBe(0);
  const before = readFileSync(join(dir, "items.json"), "utf8");
  const again = fm("relink", DEAD, SAVED);
  expect(again.out.trim()).toBe("nothing to relink");
  expect(readFileSync(join(dir, "items.json"), "utf8")).toBe(before);
  expect(fm("relink", "not-an-id", SAVED).code).not.toBe(0);
  expect(fm("relink", DEAD, msg(LIVE, "1")).code).not.toBe(0); // the saved copy is never another Discord link
  expect(fm("relink", DEAD, "javascript:alert(1)").code).not.toBe(0);
  expect(fm("relink", DEAD, "/home/u/.local/state/omp-discord/deleted-archive/x.json").code).not.toBe(0); // a private local file
  expect(fm("relink", DEAD, `/reports/discord-archive/${DEAD}.html`).code).toBe(0); // a /reports/ path the dashboard maps
});

test("fm relink replaces every link into the deleted channel and its threads in `l`, and keeps other links and punctuation", () => {
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [{ id: "two", s: "done", l: `${msg(DEAD, "21")}, ${msg(DEAD_THREAD, "22")}. Also ${msg(LIVE, "23")}` }] }));
  expect(fm("relink", `${DEAD},${DEAD_THREAD}`, SAVED).code).toBe(0);
  expect(card("two").l).toBe(`${SAVED}#m21, ${SAVED}#m22. Also ${msg(LIVE, "23")}`);
});

// The tailnet was renamed: saved-copy links on the old host (omarchy-rig.tail000000.ts.net) no longer open.
test("fm relink moves an old-host saved-copy link in `l` to the current page and drops the then redundant note line", () => {
  const OLD = `https://old-host.example.ts.net/reports/discord-archive/${DEAD}.html`;
  const OTHER = `https://old-host.example.ts.net/reports/discord-archive/1450000000213909504.html`;
  const BLOB = `https://github.com/x/y/blob/main/reports/discord-archive/${DEAD}.html`;
  const NOTE = "📦 Discord channel deleted; saved copy: ";
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [
    // As the first live backfill left it: old-host copy in `l`, the current copy in a note line.
    { id: "old", s: "done", cts: 7, src: msg(DEAD, "31"), l: `${OLD}#m31`, n: `done\n${NOTE}${SAVED}#m31` },
    { id: "old-only", s: "done", cts: 8, l: OLD, n: `${NOTE}${SAVED}` }, // only the dead copy link; the note was all of n
    { id: "other", s: "done", cts: 9, l: OTHER }, // a copy of a different channel: not this call's business
    { id: "blob", s: "done", cts: 10, l: BLOB }, // a /reports/ path inside another URL is no copy link
    { id: "anchor", s: "done", cts: 11, l: `${OLD}#m40`, n: `${NOTE}${SAVED}#m41` }, // the note names another message: kept
  ] }));
  const r = fm("relink", DEAD, SAVED);
  expect(r.code).toBe(0);
  expect(card("old")).toMatchObject({ l: `${SAVED}#m31`, n: "done", cts: 7, src: msg(DEAD, "31") });
  expect(card("old-only")).toEqual({ id: "old-only", s: "done", cts: 8, l: SAVED }); // empty note removed, not ""
  expect(card("other").l).toBe(OTHER);
  expect(card("blob").l).toBe(BLOB);
  expect(card("anchor")).toMatchObject({ l: `${SAVED}#m40`, n: `${NOTE}${SAVED}#m41` });
  const before = readFileSync(join(dir, "items.json"), "utf8");
  expect(fm("relink", DEAD, SAVED).out.trim()).toBe("nothing to relink"); // idempotent
  expect(readFileSync(join(dir, "items.json"), "utf8")).toBe(before);
});

test("fm relink with a bare /reports/ path never replaces a working full link; several pairs in one call", () => {
  const BARE = `/reports/discord-archive/${DEAD}.html`;
  const OTHER_DEAD = "1450000000205520896";
  writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: [
    { id: "full", s: "done", l: `${SAVED}#m5` }, // already on the current host
    { id: "new", s: "done", src: msg(DEAD, "6") },
    { id: "second", s: "done", src: msg(OTHER_DEAD, "7") },
  ] }));
  const r = fm("relink", DEAD, BARE, OTHER_DEAD, `/reports/discord-archive/${OTHER_DEAD}.html`);
  expect(r.code).toBe(0);
  expect(card("full").l).toBe(`${SAVED}#m5`);
  expect(card("new").l).toBe(`${BARE}#m6`);
  expect(card("second").l).toBe(`/reports/discord-archive/${OTHER_DEAD}.html#m7`);
  expect(fm("relink", DEAD, SAVED, OTHER_DEAD).code).not.toBe(0); // an odd number of arguments: refused
});
