import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTagAsk, tagReply } from "../../src/board/tagquery.ts";

// Card fm-card-tags (owner 2026-11-05): theme tags on cards, `mc tag`, `mc find --tag`, `mc board --tag`, mc-spawn
// `Tags:` line, and the bot's "show tag X" answer.
const MC = join(import.meta.dir, "..", "..", "kit", "bin", "mc");
const SPAWN = join(import.meta.dir, "..", "..", "scripts", "mc-spawn");
let dir = "";
let env: Record<string, string> = {};
const items = (list: object[]) => writeFileSync(join(dir, "items.json"), JSON.stringify({ updated: "", items: list }));
const card = (id: string) => JSON.parse(readFileSync(join(dir, "items.json"), "utf8")).items.find((i: { id: string }) => i.id === id);
function mc(...args: string[]) {
  const r = Bun.spawnSync(["python3", "-B", MC, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mc-tags-"));
  mkdirSync(join(dir, "home"));
  env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: join(dir, "home"), OMP_KIT_ENV: "/nonexistent", MC_DIR: dir,
    REPORTS_WEB_DIR: dir, MC_ITEMS: join(dir, "items.json"), MC_SPAWN_STATE: join(dir, "spawn"),
    MC_SPAWN_PATH: "/nonexistent", OMP_BOT_ENV: join(dir, "no-bot.env"), MC_BY: "test",
  };
  items([
    { id: "a", t: "Mac password", s: "waiting", stack: "chief" },
    { id: "b", t: "DNA export", s: "partial", stack: "chief" },
    { id: "c", t: "IG bot", s: "running", job: "x.service", stack: "social" },
  ]);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("mc tag adds, normalizes, dedupes and removes tags", () => {
  expect(mc("tag", "a", "+macos-manual", "Security", "+macos-manual").code).toBe(0);
  expect(card("a").tags).toEqual(["macos-manual", "security"]);
  expect(mc("tag", "a", "-security").code).toBe(0);
  expect(card("a").tags).toEqual(["macos-manual"]);
  expect(mc("tag", "a", "-macos-manual").code).toBe(0);
  expect(card("a").tags).toBeUndefined();
  expect(mc("tag", "a", "+bad/slug").code).not.toBe(0);
  expect(mc("tag", "nope", "+x").code).not.toBe(0);
});

test("mc find --tag and mc tags list only tagged cards", () => {
  mc("tag", "a", "+macos-manual");
  mc("tag", "b", "+macos-manual", "+macos");
  const r = mc("find", "--tag", "macos-manual");
  expect(r.out).toContain("a | waiting");
  expect(r.out).toContain("b | partial");
  expect(r.out).not.toContain("c |");
  expect(mc("find", "dna", "--tag", "macos-manual").out.trim().split("\n")).toHaveLength(1);
  expect(mc("tags").out).toContain("macos-manual | 2");
});

test("mc board --tag filters running jobs by tag", () => {
  mc("tag", "c", "+instagram");
  expect(mc("board", "--tag", "instagram").out).toContain("| c |");
  expect(mc("board", "--tag", "macos").out).toContain("no running jobs");
});

test("mc-spawn reads the task file Tags: line", () => {
  const code = `import importlib.machinery as m, importlib.util as u
l = m.SourceFileLoader("fs", ${JSON.stringify(SPAWN)}); s = u.spec_from_loader("fs", l); f = u.module_from_spec(s); l.exec_module(f)
print(f.task_tags("# T\\nTags: macos, #API-keys \`instagram\` bad/x\\nTags: macos\\nTags:\\n## Acceptance check\\n"))`;
  const r = Bun.spawnSync(["python3", "-B", "-c", code], { env });
  expect(r.stdout.toString().trim()).toBe("['macos', 'api-keys', 'instagram']");
});

test("bot parses 'show tag X' and answers with card links", () => {
  expect(parseTagAsk("show tag macos-manual")).toBe("macos-manual");
  expect(parseTagAsk("Show me cards tagged #API keys")).toBe("api-keys");
  expect(parseTagAsk("list tag: instagram")).toBe("instagram");
  expect(parseTagAsk("show me the dashboard")).toBeUndefined();
  const list = [
    { id: "a", t: "Mac password", s: "waiting", tags: ["macos-manual"] },
    { id: "b", t: "Old", s: "done", tags: ["macos-manual"] },
    { id: "c", t: "IG", s: "running", tags: ["instagram"] },
  ];
  const txt = tagReply(list, "macos-manual", "https://x.test/reports/chief/");
  expect(txt).toContain("1 open card, 1 done");
  expect(txt).toContain("https://x.test/reports/chief/?item=a");
  expect(txt).toContain("?tag=macos-manual");
  expect(txt).not.toContain("IG");
  expect(tagReply(list, "nope", "")).toBeUndefined(); // falls through to a normal turn
  for (const m of ["find tagged PRs from last week", "show tags", "list tagless cards", "show tag manager logs for the bot please"])
    expect(parseTagAsk(m)).toBeUndefined();
});
