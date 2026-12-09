import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { BUSY_ARCHIVE_MIN, IDLE_ARCHIVE_MIN, IDLE_LEAVE_MS, ThreadFollow, activeStacks, archiveMinutes, planFollow, planThreadKeep, type ThreadView } from "../../src/channels/threadfollow.ts";

const known = new Set(["bot", "discord", "vertex"]);
describe("planFollow", () => {
  test("owner 2026-11-07: adds every stack thread the owner is not in (active or not); skips members", () => {
    const p = planFollow(new Set(["bot", "vertex"]), known, { member: { vertex: true, discord: false }, lastActive: {} }, 0);
    expect(p).toEqual({ add: ["bot", "discord"], remove: [] });
  });
  test("with leave on (old mode), only active non-members are added", () => {
    const p = planFollow(new Set(["bot", "vertex"]), known, { member: { vertex: true, discord: false }, lastActive: {} }, 0, true);
    expect(p.add).toEqual(["bot"]);
  });
  test("removes only after 30 idle min", () => {
    const st = { member: { bot: true }, lastActive: { bot: 1000 } };
    expect(planFollow(new Set(), new Set(["bot"]), st, 1000 + IDLE_LEAVE_MS - 1, true).remove).toEqual([]);
    expect(planFollow(new Set(), new Set(["bot"]), st, 1000 + IDLE_LEAVE_MS, true).remove).toEqual(["bot"]);
  });
  test("ignores stacks without a thread", () => {
    expect(planFollow(new Set(["kb"]), new Set(["bot"]), { member: { bot: true }, lastActive: {} }, 0).add).toEqual([]);
  });
});

describe("ThreadFollow", () => {
  test("one call per change; restart grace; leave after idle", async () => {
    const calls: string[] = [];
    const f = new ThreadFollow({ join: async (id) => void calls.push(`+${id}`), leave: async (id) => void calls.push(`-${id}`) });
    const th = { bot: "T1", discord: "T2" };
    await f.tick(new Set(["bot"]), th, 0);
    await f.tick(new Set(["bot"]), th, 60_000);
    expect(calls).toEqual(["+T1", "+T2"]); // every stack thread once, active or not
    await f.tick(new Set(), th, 3 * IDLE_LEAVE_MS);
    expect(calls).toEqual(["+T1", "+T2"]); // leave is off: no remove line
    await f.tick(new Set(["bot"]), th, 4 * IDLE_LEAVE_MS);
    expect(calls).toEqual(["+T1", "+T2"]); // still a member: no second add line
  });
  test("activeStacks: running, queued, blocked, check and paused card rows are work; failed, done, service and chat-job rows are not", () => {
    const rows = [
      { key: "card:1", stack: "a", state: "running" },
      { key: "card:2", stack: "b", state: "done" },
      { key: "card:3", stack: "c", state: "queued" },
      { key: "card:4", stack: "d", state: "blocked" },
      { key: "card:5", stack: "e", state: "check" },
      { key: "card:6", stack: "f", state: "paused" },
      { key: "card:7", stack: "g", state: "failed" },
      { key: "card:8", stack: "h", state: "bot" },
      { key: "card:9", stack: "i", state: "constructor" }, // a plain-object key, never a row state
      { key: "job:10", stack: "j", state: "running" }, // the router's own chat job: StackRouter tracks it
      { key: "card:11", state: "running" },
    ];
    expect([...activeStacks(rows)].sort()).toEqual(["a", "c", "d", "e", "f"]);
  });
});

// Card ux-stable-threads-links (owner 2026-11-12): "Stop randomly adding and removing me" (2026-11-07).
describe("stack thread stays while a job is running or blocked", () => {
  const open = (min: number) => ({ archived: false, autoArchiveDuration: min });
  test("a stack with only a blocked job: the owner is added once and never removed over hours of board refreshes", async () => {
    const calls: string[] = [];
    const f = new ThreadFollow({ join: async (id, active) => void calls.push(`+${id}:${active}`), leave: async (id) => void calls.push(`-${id}`) });
    const busy = activeStacks([{ key: "card:v1", stack: "vertex", state: "blocked" }]);
    for (let t = 0; t <= 6 * IDLE_LEAVE_MS; t += 60_000) await f.tick(busy, { vertex: "T1" }, t);
    expect(calls).toEqual(["+T1:true"]);
    expect(f.st.member.vertex).toBe(true);
  });
  test("planThreadKeep: a busy stack's archived, uncached, missing or 1-hour thread is opened; an open 1-week thread is left alone", () => {
    const busy = new Set(["a", "b", "c", "d", "e"]);
    const threads = { a: "TA", b: "TB", c: "TC", e: "TE" }; // d has no thread yet
    const view = (id: string): ThreadView =>
      ({ TA: { archived: true, autoArchiveDuration: BUSY_ARCHIVE_MIN }, TB: open(IDLE_ARCHIVE_MIN), TE: open(BUSY_ARCHIVE_MIN) })[id];
    expect(planThreadKeep(busy, threads, view)).toEqual({ open: ["a", "b", "c", "d"], relax: [] });
  });
  test("planThreadKeep: an idle stack's open 1-week thread goes back to 1 hour; archived or 1-hour ones need nothing", () => {
    const threads = { a: "TA", b: "TB", c: "TC", d: "TD" };
    const view = (id: string): ThreadView =>
      ({ TA: open(BUSY_ARCHIVE_MIN), TB: { archived: true, autoArchiveDuration: BUSY_ARCHIVE_MIN }, TC: open(IDLE_ARCHIVE_MIN) })[id];
    expect(planThreadKeep(new Set(), threads, view)).toEqual({ open: [], relax: ["a"] });
  });
  test("a steady busy board plans no API call", () => {
    const view = (): ThreadView => open(BUSY_ARCHIVE_MIN);
    expect(planThreadKeep(new Set(["a"]), { a: "TA" }, view)).toEqual({ open: [], relax: [] });
    expect(archiveMinutes(true)).toBe(BUSY_ARCHIVE_MIN);
    expect(archiveMinutes(false)).toBe(IDLE_ARCHIVE_MIN);
  });
});

describe("ThreadFollow persistence", () => {
  test("a restart keeps lastActive and membership: idle timer is not reset", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "tf-")), "thread-follow.json");
    const calls: string[] = [];
    const api = { join: async (id: string) => void calls.push(`+${id}`), leave: async (id: string) => void calls.push(`-${id}`) };
    const th = { bot: "T1" };
    await new ThreadFollow(api, () => {}, file).tick(new Set(["bot"]), th, 0);
    const b = new ThreadFollow(api, () => {}, file); // restart
    await b.tick(new Set(), th, 20 * 60_000);
    await b.tick(new Set(["bot"]), th, IDLE_LEAVE_MS);
    expect(calls).toEqual(["+T1"]); // saved membership: no repeat add after restart
  });
});

describe("ThreadFollow review fixes", () => {
  test("recreated thread is joined again; failed join backs off", async () => {
    const calls: string[] = [];
    let fail = true;
    const f = new ThreadFollow({ join: async (id) => { calls.push(`+${id}`); if (fail) throw new Error("x"); }, leave: async () => {} });
    await f.tick(new Set(["bot"]), { bot: "T1" }, 0);
    await f.tick(new Set(["bot"]), { bot: "T1" }, 60_000);
    expect(calls).toEqual(["+T1"]); // backoff: no call each refresh
    fail = false;
    await f.tick(new Set(["bot"]), { bot: "T1" }, 31 * 60_000);
    await f.tick(new Set(["bot"]), { bot: "T2" }, 32 * 60_000);
    expect(calls).toEqual(["+T1", "+T1", "+T2"]);
  });
});

test("idle archived thread: join deferred, not counted as member (owner 2026-11-07)", async () => {
  const calls: string[] = [];
  const f = new ThreadFollow({ join: async (id, active) => { calls.push(`${id}:${active}`); return active; }, leave: async () => {} });
  await f.tick(new Set(), { fun: "T9" }, 0);
  await f.tick(new Set(["fun"]), { fun: "T9" }, 60_000);
  expect(calls).toEqual(["T9:false", "T9:true"]);
});
