// Card mirror-topic-edit-stall (2027-01-01): Discord allows 2 name or topic edits per channel in 10 min and discord.js
// waits that out. The sync pass awaited a topic edit for 439 s, so new panes got no channel in that time.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Guild } from "discord.js";
import { CATEGORY_IDS, CATEGORY_LIMIT, MOVES_PER_PASS, Mirror, type LivePane } from "../../src/mirror/mirror.ts";
import { DEFAULT_STACKS } from "../../src/router/router.ts";

const RIG = CATEGORY_IDS.rig!;
const pane = (id: string, tab: string): LivePane => ({ machine: "rig", paneId: id, tabId: `t-${tab}`, workspace: "w", tab, short: tab, name: `rig-${tab}`, cwd: "/tmp", sessionFile: null });

/** A Discord that holds each topic edit or move of channel "old" until `answer(i)`; creates work at once. */
function setup(hold: "topic" | "move", parentId: string = RIG) {
  const dir = mkdtempSync(join(tmpdir(), "mirror-stall-"));
  const sent: string[] = [];
  const open: { ok: () => void; no: (e: Error) => void }[] = [];
  const wait = (value: string, apply: () => void) => {
    sent.push(value);
    return new Promise<void>((ok, no) => open.push({ ok: () => (apply(), ok()), no }));
  };
  const cache = new Map<string, Record<string, unknown>>();
  const add = (id: string, name: string, type: number, parent: string | null, topic = "") => {
    const c: Record<string, unknown> = { id, name, type, parentId: parent, topic, rawPosition: cache.size, isThread: () => false, setName: async () => {} };
    c.setTopic = async (t: string) => (hold === "topic" ? wait(t, () => { c.topic = t; }) : void (c.topic = t));
    c.setParent = async (p: string) => (hold === "move" ? wait(p, () => { c.parentId = p; }) : Bun.sleep(1).then(() => { c.parentId = p; }));
    cache.set(id, c);
    return c;
  };
  add(RIG, "🖥️ Rig", 4, null);
  add("KB", "📚 kb", 4, null);
  add("TRADE", "💹 trading", 4, null);
  const old = add("old", "🤖-gr-openrouter", 0, parentId);
  const guild = {
    channels: {
      cache,
      setPositions: async () => {},
      create: async (o: { name: string; type: number; parent: string; topic?: string }) => add(`new-${cache.size}`, o.name, o.type, o.parent, o.topic),
    },
  } as unknown as Guild;
  const m = new Mirror(null, join(dir, "agents.json"), new Set());
  m.configFile = join(dir, "config.json");
  writeFileSync(m.configFile, JSON.stringify({ guildId: "g", mirror: { overflow: [] } }));
  m.stackCats = null;
  m.stacks = () => DEFAULT_STACKS;
  m.cards = () => [];
  m.threadHome = "";
  m.editWaitMs = hold === "move" ? 20 : 5_000; // a pass that waits for a topic edit is "stalled"
  m.entries = [{ ...pane("p1", "gr-openrouter"), channelId: "old", archived: false }];
  /** One sync pass; a pass that Discord can hold fails the test instead of hanging it. */
  const pass = async (...live: LivePane[]) => {
    const end = await Promise.race([m.apply(guild, "rig", live).then(() => "finished"), Bun.sleep(1_000).then(() => "stalled")]);
    expect(end).toBe("finished");
  };
  /** Discord answers edit `i`; the next line runs after the bot handled it. */
  const answer = async (i: number, refused?: Error) => {
    if (refused) open[i]!.no(refused);
    else open[i]!.ok();
    await Bun.sleep(1);
  };
  const channelOf = (paneId: string) => m.entries.find((e) => e.paneId === paneId)?.channelId;
  return { m, old, add, cache, sent, answer, pass, channelOf };
}

test("a topic edit that Discord holds does not stop the pass: a new pane gets its channel", async () => {
  const { sent, pass, channelOf } = setup("topic");
  await pass(pane("p2", "gr-openrouter")); // the tab has a new pane: its channel gets a new topic
  expect(sent).toHaveLength(1);
  expect(channelOf("p2")).toBe("old"); // the job without a channel for 439 s was this pane
  await pass(pane("p2", "gr-openrouter"), pane("p9", "history"));
  expect(channelOf("p9")).toStartWith("new-");
});

test("one topic edit at a time; after the answer the next pass sends only the latest topic", async () => {
  const { old, sent, answer, pass } = setup("topic");
  for (const id of ["p2", "p3", "p4"]) await pass(pane(id, "gr-openrouter"));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("rig:p2 ");
  await answer(0);
  await pass(pane("p4", "gr-openrouter"));
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("rig:p4 ");
  await answer(1);
  await pass(pane("p4", "gr-openrouter"));
  expect(sent).toHaveLength(2);
  expect(old.topic).toBe(sent[1]);
});

test("a refused topic edit is sent again on the next pass", async () => {
  const { sent, answer, pass } = setup("topic");
  await pass(pane("p2", "gr-openrouter"));
  await answer(0, new Error("Missing Access"));
  await pass(pane("p2", "gr-openrouter"));
  expect(sent).toHaveLength(2);
});

test("a topic edit that throws before it is sent does not stop the pass or the next edit", async () => {
  const { old, sent, pass } = setup("topic");
  const send = old.setTopic;
  old.setTopic = () => { throw new Error("not a text channel"); };
  await pass(pane("p2", "gr-openrouter"));
  old.setTopic = send;
  await pass(pane("p2", "gr-openrouter"));
  expect(sent).toHaveLength(1);
});

test("a stack move that Discord holds does not stop the pass and is not sent twice", async () => {
  const { m, old, sent, answer, pass, channelOf } = setup("move");
  m.stackCats = { kb: ["KB"], trading: ["TRADE"] };
  m.cards = () => [{ id: "c", s: "running", job: "p1", stack: "trading" }];
  await pass(pane("p1", "gr-openrouter"));
  await pass(pane("p1", "gr-openrouter"), pane("p9", "history"));
  expect(sent).toEqual(["TRADE"]);
  expect(channelOf("p9")).toStartWith("new-");
  await answer(0);
  await pass(pane("p1", "gr-openrouter"));
  expect(sent).toEqual(["TRADE"]);
  expect(old.parentId).toBe("TRADE");
});

test("held stack moves do not use up the moves of the next pass; a late refusal is not sent again", async () => {
  const { m, add, sent, answer, pass } = setup("move");
  m.stackCats = { trading: ["TRADE"] };
  const ids = ["a", "b", "c", "d", "e", "f"];
  m.cards = () => [{ id: "c", s: "running", job: ids.join(","), stack: "trading" }];
  m.entries = ids.map((id) => ({ ...pane(id, `job-${id}`), channelId: `ch-${id}`, archived: false }));
  for (const id of ids) add(`ch-${id}`, `🤖-job-${id}`, 0, RIG);
  const live = ids.map((id) => pane(id, `job-${id}`));
  await pass(...live);
  expect(sent).toHaveLength(MOVES_PER_PASS);
  await pass(...live);
  expect(sent).toHaveLength(ids.length);
  await answer(0, new Error("Maximum number of channels in category reached (50)"));
  await pass(...live);
  expect(sent).toHaveLength(ids.length);
});

test("an answered stack move is counted before the next one: the last place of a category is used once", async () => {
  const { m, add, cache, pass } = setup("topic");
  m.stackCats = { trading: ["TRADE"] };
  m.cards = () => [{ id: "c", s: "running", job: "a,b", stack: "trading" }];
  for (let i = 1; i < CATEGORY_LIMIT; i++) add(`t${i}`, `🤖-t${i}`, 0, "TRADE");
  m.entries = ["a", "b"].map((id) => ({ ...pane(id, `job-${id}`), channelId: `ch-${id}`, archived: false }));
  for (const id of ["a", "b"]) add(`ch-${id}`, `🤖-job-${id}`, 0, RIG);
  await pass(pane("a", "job-a"), pane("b", "job-b"));
  expect([...cache.values()].filter((c) => c.parentId === "TRADE")).toHaveLength(CATEGORY_LIMIT);
});

test("a move back to the pane category that Discord holds does not stop the pass and is not sent twice", async () => {
  const { sent, pass, channelOf } = setup("move", "GONE");
  await pass(pane("p1", "gr-openrouter"));
  await pass(pane("p1", "gr-openrouter"), pane("p9", "history"));
  expect(sent).toEqual([RIG]);
  expect(channelOf("p9")).toStartWith("new-");
});
