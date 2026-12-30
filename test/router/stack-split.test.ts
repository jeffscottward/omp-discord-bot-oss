// Owner 2026-10-30 (card bot-upgrades-1030): rig pane channels are split into one category per stack; and
// (card mirror-create-loop) refused creates are not retried every pass.
import { describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Guild } from "discord.js";
import { CATEGORY_IDS, CATEGORY_LIMIT, MOVES_PER_PASS, Mirror, type LivePane, type MirrorEntry } from "../../src/mirror/mirror.ts";
import { DEFAULT_STACKS, mergeStacks } from "../../src/router/router.ts";
import { categoryOrder, paneStack, parseStackCategories, stackCategoryName } from "../../src/router/stackcats.ts";

const STACKS = mergeStacks([{ name: "chief", emoji: "👷", keywords: [], areas: ["chief"], cwd: "~/Github" }]);
const RIG = CATEGORY_IDS.rig!;
const file = () => join(mkdtempSync(join(tmpdir(), "stack-split-")), "agents.json");
const cfgFile = (stackCategories: Record<string, string[]> = {}) => {
  const f = join(mkdtempSync(join(tmpdir(), "stack-split-cfg-")), "config.json");
  writeFileSync(f, JSON.stringify({ guildId: "g", mirror: { overflow: [], stackCategories } }));
  return f;
};
const pane = (id: string, tab: string, cwd = "/tmp"): LivePane => ({ machine: "rig", paneId: id, tabId: `t-${id}`, workspace: "w", tab, short: tab.replace(/\s+/g, "-"), name: `rig-github-${tab.replace(/\s+/g, "-")}`, cwd, sessionFile: null });

type Chan = { id: string; name: string; parentId: string | null; type: number; position?: number; rawPosition: number; topic?: string; parent?: { name: string } | null };
/** Fake guild: 🖥️ Rig category with `rigCount` pane channels; creates add to the cache; setParent moves in the cache. */
function guild(rigCount: number, create?: (o: { name: string; type?: number; parent?: string }) => void) {
  const cache = new Map<string, Chan & Record<string, unknown>>();
  let n = 0;
  const calls: { name: string; type?: number; parent?: string; position?: number }[] = [];
  const addChan = (c: Chan) => {
    const full = {
      ...c,
      permissionOverwrites: { cache: new Map() },
      setParent: async (p: string) => { full.parentId = p; },
      setName: async () => {},
      setTopic: async () => {},
      isThread: () => false,
    };
    cache.set(c.id, full);
    return full;
  };
  addChan({ id: RIG, name: "🖥️ Rig", parentId: null, type: 4, position: 3, rawPosition: 3 });
  for (let i = 0; i < rigCount; i++) addChan({ id: `r${i}`, name: `🤖-x${i}`, parentId: RIG, type: 0, rawPosition: i });
  const g = {
    channels: {
      cache,
      setPositions: async () => {},
      create: async (o: { name: string; type?: number; parent?: string; position?: number }) => {
        calls.push(o);
        create?.(o);
        const id = `new${++n}`;
        return addChan({ id, name: o.name, parentId: o.parent ?? null, type: o.type ?? 0, position: o.position, rawPosition: 0 });
      },
    },
  };
  return { g: g as unknown as Guild, cache, calls, addChan };
}
function splitMirror(cats: Record<string, string[]> = {}) {
  const m = new Mirror(null, file(), new Set());
  m.stackCats = { ...cats };
  m.stacks = () => STACKS;
  m.cards = () => [];
  m.configFile = cfgFile(cats);
  m.threadHome = "";
  return m;
}

describe("paneStack", () => {
  const p = { paneId: "wB:p1", tab: "misc work", name: "rig-github-misc-work", cwd: "/tmp" };
  test("a card whose job names the pane wins; open cards before done cards", () => {
    const cards = [
      { id: "old", s: "done", job: "wB:p1", stack: "fun", cts: 9 },
      { id: "new", s: "running", job: "x,wB:p1", stack: "trading", cts: 1 },
      { id: "bad", s: "running", job: "wB:p1", stack: "no-such-stack", cts: 10 },
    ];
    expect(paneStack(p, cards, STACKS)).toBe("trading");
    expect(paneStack({ ...p, tab: "🛠️ Bot upgrades" }, [{ job: ["🛠️ bot upgrades"], stack: "infra" }], STACKS)).toBe("infra");
    // The Chief tab is the general stack even when a card names it as job; the word vertex beats a card.
    expect(paneStack({ ...p, tab: "Chief" }, [{ job: "chief", stack: "example-org", s: "running" }], STACKS)).toBe("chief");
    expect(paneStack({ ...p, tab: "vertex prs 24" }, [{ job: "vertex prs 24", stack: "trading" }], STACKS)).toBe("vertex");
  });
  test("the word vertex, then a clear keyword winner in the tab", () => {
    expect(paneStack({ ...p, tab: "📊 vertex phases 1-5" }, [], STACKS)).toBe("vertex");
    expect(paneStack({ ...p, tab: "ibkr options first" }, [], STACKS)).toBe("trading");
  });
  test("the deepest stack folder holds the pane (worktrees count); ~/Github alone is too broad", () => {
    const gh = join(homedir(), "Github");
    expect(paneStack({ ...p, cwd: `${gh}/trading/vertex-research-platform-wt-x` }, [], STACKS)).toBe("vertex");
    expect(paneStack({ ...p, cwd: `${gh}/example-org/web` }, [], STACKS)).toBe("example-org");
    expect(paneStack({ ...p, cwd: gh }, [], STACKS)).toBe("chief");
  });
  test("category names and config parsing", () => {
    expect(stackCategoryName({ emoji: "💹", name: "trading" }, 0)).toBe("💹 trading");
    expect(stackCategoryName({ emoji: "💹", name: "trading" }, 1)).toBe("💹 trading 2");
    expect(parseStackCategories({ trading: ["123", 5, "x"], bad: "1", empty: [] })).toEqual({ trading: ["123"] });
    expect(DEFAULT_STACKS.some((s) => s.name === "trading")).toBe(true);
  });
});

describe("stack categories", () => {
  test("a new pane gets its stack category: one category create, saved, channel inside it", async () => {
    const m = splitMirror();
    const { g, calls } = guild(CATEGORY_LIMIT);
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    expect(calls[0]).toMatchObject({ name: "💹 trading", type: 4, position: 4 });
    expect(calls[1]).toMatchObject({ parent: "new1" });
    expect(m.stackCats).toEqual({ trading: ["new1"] });
    expect(JSON.parse(readFileSync(m.configFile, "utf8")).mirror.stackCategories).toEqual({ trading: ["new1"] });
    expect(m.entries.map((e) => e.channelId)).toEqual(["new2"]);
  });

  test("categories are made one at a time: a second stack in the same minute waits (Rig has room: channel goes there)", async () => {
    const m = splitMirror();
    const { g, calls } = guild(3);
    await m.apply(g, "rig", [pane("a", "ibkr copy book"), pane("b", "pilotwings game")]);
    expect(calls.filter((c) => c.type === 4).map((c) => c.name)).toEqual(["💹 trading"]);
    const b = calls.find((c) => c.name.includes("pilotwings"));
    expect(b?.parent).toBe(RIG);
  });

  test("existing channels move to their stack category, at most MOVES_PER_PASS per pass; pinned stays", async () => {
    const { g, cache, addChan } = guild(0);
    addChan({ id: "T", name: "💹 trading", parentId: null, type: 4, position: 4, rawPosition: 4 });
    addChan({ id: "PIN", name: "📌 Pinned", parentId: null, type: 4, position: 9, rawPosition: 9 });
    const m = splitMirror({ trading: ["T"] });
    const panes = Array.from({ length: MOVES_PER_PASS + 2 }, (_, i) => pane(`p${i}`, `ibkr ${i}`));
    m.entries = panes.map((p, i) => ({ ...p, channelId: `c${i}`, archived: false }) as MirrorEntry);
    panes.forEach((_, i) => addChan({ id: `c${i}`, name: `💹-ibkr-${i}`, parentId: RIG, type: 0, rawPosition: i }));
    const pinned = cache.get(`c${MOVES_PER_PASS + 1}`)!;
    pinned.parentId = "PIN";
    pinned.parent = { name: "📌 Pinned" };
    await m.apply(g, "rig", panes);
    expect([...cache.values()].filter((c) => c.parentId === "T").length).toBe(MOVES_PER_PASS);
    await m.apply(g, "rig", panes);
    expect([...cache.values()].filter((c) => c.parentId === "T").length).toBe(MOVES_PER_PASS + 1);
    expect(pinned.parentId).toBe("PIN");
  });

  // Card discord-categories-merge-1230: the channel of "finish pr 411" went devops -> meta-dev -> devops in 30 minutes,
  // because its card named the pane only for part of the job.
  test("a channel in a stack category moves when a card names its stack, and never back on a guess", async () => {
    const { g, cache, calls, addChan } = guild(0);
    addChan({ id: "T", name: "💹 trading", parentId: null, type: 4, position: 4, rawPosition: 4 });
    addChan({ id: "F", name: "🎮 fun", parentId: null, type: 4, position: 5, rawPosition: 5 });
    addChan({ id: "c1", name: "💹-ibkr-1", parentId: "T", type: 0, rawPosition: 1 });
    const m = splitMirror({ trading: ["T"], fun: ["F"] });
    const p = pane("a", "ibkr 1");
    m.entries = [{ ...p, channelId: "c1", archived: false } as MirrorEntry];
    m.cards = () => [{ id: "k", s: "running", job: "a", stack: "fun" }];
    await m.apply(g, "rig", [p]);
    expect(cache.get("c1")!.parentId).toBe("F");
    m.cards = () => []; // the card lets go of the pane: the tab name still guesses trading
    await m.apply(g, "rig", [p]);
    expect(cache.get("c1")!.parentId).toBe("F");
    expect(calls).toEqual([]);
    m.stacks = () => STACKS.filter((s) => s.name !== "fun"); // an unreadable stack catalog moves nothing either
    await m.apply(g, "rig", [p]);
    expect(cache.get("c1")!.parentId).toBe("F");
  });

  test("a closed pane's channel in 🖥️ Rig moves when its stack category exists; no category is made for it", async () => {
    const { g, cache, calls, addChan } = guild(0);
    addChan({ id: "T", name: "💹 trading", parentId: null, type: 4, position: 4, rawPosition: 4 });
    addChan({ id: "c1", name: "💹-ibkr-1", parentId: RIG, type: 0, rawPosition: 1 });
    addChan({ id: "c2", name: "🎮-game", parentId: RIG, type: 0, rawPosition: 2 });
    const m = splitMirror({ trading: ["T"] });
    m.entries = [{ ...pane("a", "ibkr 1"), channelId: "c1", archived: true }, { ...pane("b", "pilotwings game"), channelId: "c2", archived: true }];
    await m.apply(g, "rig", []);
    expect(cache.get("c1")!.parentId).toBe("T");
    expect(cache.get("c2")!.parentId).toBe(RIG);
    expect(calls).toEqual([]);
  });

  test("a full stack category gets an overflow category '<emoji> <stack> 2'", async () => {
    const { g, calls, addChan } = guild(0);
    addChan({ id: "T", name: "💹 trading", parentId: null, type: 4, position: 4, rawPosition: 4 });
    for (let i = 0; i < CATEGORY_LIMIT; i++) addChan({ id: `t${i}`, name: `x${i}`, parentId: "T", type: 0, rawPosition: i });
    const m = splitMirror({ trading: ["T"] });
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    expect(calls[0]).toMatchObject({ name: "💹 trading 2", type: 4, position: 5 });
    expect(m.stackCats).toEqual({ trading: ["T", "new1"] });
  });

  test("a deleted stack category id is dropped and saved", async () => {
    const { g } = guild(1);
    const m = splitMirror({ trading: ["GONE"], fun: ["GONE2"] });
    m.createPausedUntil = Date.now() + 60_000;
    await m.apply(g, "rig", []);
    expect(m.stackCats).toEqual({});
    expect(JSON.parse(readFileSync(m.configFile, "utf8")).mirror.stackCategories).toEqual({});
  });

  test("no category create while Discord blocks creates; a rate-limited category create pauses creates", async () => {
    const m = splitMirror();
    m.createPausedUntil = Date.now() + 60_000;
    const a = guild(0);
    await m.apply(a.g, "rig", [pane("a", "ibkr copy book")]);
    expect(a.calls).toEqual([]);
    const m2 = splitMirror();
    const rl = Object.assign(new Error("rate limited"), { name: "RateLimitError[/guilds/:id/channels]", timeToReset: 3_600_000 });
    const b = guild(0, () => { throw rl; });
    await m2.apply(b.g, "rig", [pane("a", "ibkr copy book"), pane("b", "ibkr two")]);
    expect(b.calls.length).toBe(1); // the category try; no channel create after the pause starts
    expect(m2.createPausedUntil).toBeGreaterThan(Date.now() + 3_000_000);
  });
});

describe("card mirror-create-loop", () => {
  test("a refused create is tried once per pane per hour and alerts Chief once", async () => {
    const m = new Mirror(null, file(), new Set());
    m.threadHome = "";
    const mc: string[] = [];
    m.alertChief = (t) => mc.push(t);
    const { g, calls } = guild(0, (o) => { if (o.type !== 4) throw new Error("Invalid Form Body: CHANNEL_PARENT_INVALID"); });
    for (let i = 0; i < 4; i++) await m.apply(g, "rig", [pane("a", "x one"), pane("b", "x two")]);
    expect(calls.length).toBe(2); // one try per pane
    expect(mc.length).toBe(1);
    expect(mc[0]).toContain("CHANNEL_PARENT_INVALID");
  });

  test("a deleted 🖥️ Rig category is never used as a parent", async () => {
    const m = new Mirror(null, file(), new Set());
    m.threadHome = "";
    m.configFile = cfgFile();
    const { g, cache, calls } = guild(0);
    cache.delete(RIG);
    cache.set("other", { id: "other", name: "#general", parentId: null, type: 0, rawPosition: 0 } as never);
    await m.apply(g, "rig", [pane("a", "x one")]);
    expect(calls.every((c) => c.parent !== RIG)).toBe(true);
  });
});

describe("review fixes (881edcd)", () => {
  test("Rig full + split: two stacks in one pass make ONE category; no '🖥️ Rig N' overflow is made", async () => {
    const m = splitMirror();
    const { g, calls } = guild(CATEGORY_LIMIT);
    await m.apply(g, "rig", [pane("a", "ibkr copy book"), pane("b", "pilotwings game")]);
    expect(calls.filter((c) => c.type === 4).map((c) => c.name)).toEqual(["💹 trading"]);
  });

  test("one failed category create stops category creates for every stack for an hour; one alert", async () => {
    const t0 = Date.now();
    try {
      const m = splitMirror();
      const mc: string[] = [];
      m.alertChief = (t) => mc.push(t);
      const { g, calls } = guild(0, (o) => { if (o.type === 4) throw new Error("Missing Permissions"); });
      await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
      setSystemTime(new Date(t0 + 5 * 60_000));
      await m.apply(g, "rig", [pane("a", "ibkr copy book"), pane("b", "pilotwings game")]);
      expect(calls.filter((c) => c.type === 4).length).toBe(1);
      expect(mc.length).toBe(1);
      setSystemTime(new Date(t0 + 61 * 60_000));
      await m.apply(g, "rig", [pane("a", "ibkr copy book"), pane("b", "pilotwings game")]);
      expect(calls.filter((c) => c.type === 4).length).toBe(2);
    } finally {
      setSystemTime();
    }
  });

  test("no category to copy permissions from: no category create, one alert", async () => {
    const m = splitMirror();
    const mc: string[] = [];
    m.alertChief = (t) => mc.push(t);
    const { g, cache, calls } = guild(0);
    cache.delete(RIG);
    cache.set("other", { id: "other", name: "#general", parentId: null, type: 0, rawPosition: 0 } as never);
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    expect(calls.filter((c) => c.type === 4)).toEqual([]);
    expect(mc.join("\n")).toContain("permissions");
  });

  test("a failed move is not retried on the next pass", async () => {
    const { g, cache, addChan } = guild(0);
    addChan({ id: "T", name: "💹 trading", parentId: null, type: 4, position: 4, rawPosition: 4 });
    const ch = addChan({ id: "c1", name: "💹-ibkr", parentId: RIG, type: 0, rawPosition: 1 });
    let tries = 0;
    ch.setParent = async () => { tries++; throw new Error("Missing Access"); };
    const m = splitMirror({ trading: ["T"] });
    m.entries = [{ ...pane("a", "ibkr copy book"), channelId: "c1", archived: false }];
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    expect(tries).toBe(1);
    expect(cache.get("c1")!.parentId).toBe(RIG);
  });

  test("a deleted first category: the next one gets an unused name", async () => {
    const { g, calls, addChan } = guild(0);
    addChan({ id: "T2", name: "💹 trading 2", parentId: null, type: 4, position: 4, rawPosition: 4 });
    for (let i = 0; i < CATEGORY_LIMIT; i++) addChan({ id: `t${i}`, name: `x${i}`, parentId: "T2", type: 0, rawPosition: i });
    const m = splitMirror({ trading: ["T2"] });
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    expect(calls[0]?.name).toBe("💹 trading 3");
  });
});

describe("category order and tab ids (review follow-up)", () => {
  test("categoryOrder keeps 🖥️ Rig and the stack categories together; others keep their order", () => {
    // Live state 19:48Z: vertex 4, Archive 5, chief 5, Voice 6, kb 7 ...
    const cats = [
      { id: "10", position: 0 }, { id: "11", position: 1 }, { id: "12", position: 2 }, { id: "20", position: 3 },
      { id: "30", position: 4 }, { id: "13", position: 5 }, { id: "31", position: 5 }, { id: "14", position: 6 }, { id: "32", position: 7 },
    ];
    expect(categoryOrder(cats, ["20", "31", "32", "30"])).toEqual(["10", "11", "12", "20", "31", "32", "30", "13", "14"]);
    expect(categoryOrder(cats, ["99"])).toEqual(["10", "11", "12", "20", "30", "13", "31", "14", "32"]);
  });
  test("a card job may name the pane's Herdr tab id", () => {
    expect(paneStack({ paneId: "wB:p9", tabId: "wB:tHX", tab: "misc", name: "rig-misc" }, [{ job: "wB:tHX", stack: "infra" }], STACKS)).toBe("infra");
  });
  test("a new stack category re-orders the categories with one setPositions call", async () => {
    const m = splitMirror();
    const { g, addChan } = guild(0);
    addChan({ id: "900", name: "📦 Archive", parentId: null, type: 4, position: 4, rawPosition: 4 });
    const calls: { channel: string; position: number }[][] = [];
    // Fake guild: record every bulk position call (channel sorts use the same API).
    Object.assign(g.channels, { setPositions: async (p: { channel: string; position: number }[]) => { calls.push(p); } });
    await m.apply(g, "rig", [pane("a", "ibkr copy book")]);
    const ids = (calls.find((c) => c.some((x) => x.channel === RIG)) ?? []).map((x) => x.channel);
    expect(ids.indexOf(RIG)).toBeLessThan(ids.indexOf("new1"));
    expect(ids.indexOf("new1")).toBeLessThan(ids.indexOf("900")); // 💹 trading sits right after 🖥️ Rig, before 📦 Archive
  });
});
