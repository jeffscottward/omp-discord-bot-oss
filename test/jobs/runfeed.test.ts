import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyHook, loadFeed, MAX_FILES, parseHookEvent, recordHook } from "../../src/jobs/runfeed.ts";

test("parseHookEvent accepts agenttrail names and refuses bad bodies", () => {
  expect(parseHookEvent({ hook_event_name: "PreToolUse", card: "x-1", tool_name: "bash" })).toMatchObject({ event: "PreToolUse", card: "x-1", tool: "bash" });
  expect(parseHookEvent({ event: "Stop", pane: "wB:p1" })).toMatchObject({ event: "Stop", pane: "wB:p1" });
  expect(parseHookEvent({ event: "Nope", card: "x" })).toHaveProperty("error");
  expect(parseHookEvent({ event: "Stop" })).toHaveProperty("error");
  expect(parseHookEvent({ event: "Stop", card: "../etc" })).toHaveProperty("error");
  expect(parseHookEvent({ event: "PostToolUse", card: "x", files_written: [1] })).toHaveProperty("error");
});

test("applyHook tracks current tool and newest files", () => {
  let f = applyHook({ updated: 0, cards: {} }, { event: "SessionStart", card: "c", session: "s1" }, 1);
  f = applyHook(f, { event: "PreToolUse", card: "c", tool: "edit" }, 2);
  expect(f.cards.c).toMatchObject({ tool: "edit", tools: 1, session: "s1", started: 1 });
  f = applyHook(f, { event: "PostToolUse", card: "c", files_written: ["a.ts", "b.ts"] }, 3);
  f = applyHook(f, { event: "PostToolUse", card: "c", files_written: ["a.ts"] }, 4);
  expect(f.cards.c!.tool).toBeNull();
  expect(f.cards.c!.files).toEqual(["a.ts", "b.ts"]);
  for (let i = 0; i < 20; i++) f = applyHook(f, { event: "PostToolUse", card: "c", files_written: [`f${i}`] }, 5 + i);
  expect(f.cards.c!.files.length).toBe(MAX_FILES);
  f = applyHook(f, { event: "SessionStart", card: "c" }, 99);
  expect(f.cards.c!.files).toEqual([]);
});

test("recordHook resolves a pane to its open card and writes the file", () => {
  const d = mkdtempSync(join(tmpdir(), "rf-"));
  const items = join(d, "items.json"), feed = join(d, "runfeed.json");
  writeFileSync(items, JSON.stringify({ items: [{ id: "old", job: "wB:p1", s: "done" }, { id: "live", job: "wB:p1", s: "running" }] }));
  expect(recordHook(feed, items, { event: "PreToolUse", pane: "wB:p1", tool: "bash" }, 5)).toMatchObject({ tool: "bash" });
  expect(Object.keys(loadFeed(feed).cards)).toEqual(["live"]);
  expect(recordHook(feed, items, { event: "Stop", pane: "wB:zz" })).toBeNull();
});

test("prototype-named card ids and malformed stored entries do not crash", () => {
  let f = applyHook({ updated: 0, cards: {} }, { event: "PreToolUse", card: "constructor", tool: "bash" }, 1);
  expect(f.cards.constructor).toMatchObject({ tool: "bash", tools: 1 });
  const d = mkdtempSync(join(tmpdir(), "rf-"));
  writeFileSync(join(d, "runfeed.json"), JSON.stringify({ updated: 1, cards: { bad: { ts: 1 }, ok: { ts: 1, files: [], tools: 2 } } }));
  expect(Object.keys(loadFeed(join(d, "runfeed.json")).cards)).toEqual(["ok"]);
});
