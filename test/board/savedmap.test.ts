import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "discord.js";
import { SavedMap } from "../../src/board/savedmap.ts";

type Entry = { msg: Message; text: string; stopMsg?: Message };
const msg = (id: string) => ({ id, channelId: "9", reply: () => {} }) as unknown as Message;
let dir = "";
let logs: string[] = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "savedmap-")); logs = []; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const open = (o: { fetch?: (ch: string, id: string) => Promise<Message | null>; max?: number; now?: () => number } = {}) =>
  new SavedMap<Entry>({ file: join(dir, "state", "x.json"), log: (s) => logs.push(s), fetchMessage: o.fetch ?? (async (_c, id) => msg(id)), max: o.max, now: o.now });

describe("SavedMap", () => {
  test("an entry from before a restart comes back with its messages; the file is private", async () => {
    open().set("1", { msg: msg("11"), text: "hello", stopMsg: msg("12") });
    const file = join(dir, "state", "x.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))["1"].value).toEqual({ msg: { $message: ["9", "11"] }, text: "hello", stopMsg: { $message: ["9", "12"] } });
    const after = open();
    expect([after.get("1"), after.knows("1")]).toEqual([undefined, true]);
    const e = await after.recall("1");
    expect([e?.msg.id, e?.stopMsg?.id, e?.text]).toEqual(["11", "12", "hello"]);
    expect(after.get("1")).toBe(e!);
  });
  test("a deleted entry stays away, also when it is deleted during the fetch", async () => {
    const before = open();
    before.set("1", { msg: msg("11"), text: "a" });
    before.set("2", { msg: msg("12"), text: "b" });
    expect(before.delete("1")).toBe(true);
    const gate = Promise.withResolvers<Message>();
    const after = open({ fetch: () => gate.promise });
    expect(await after.recall("1")).toBeUndefined();
    const two = after.recall("2");
    expect(after.delete("2")).toBe(true); // not recalled yet, but known
    gate.resolve(msg("12"));
    expect(await two).toBeUndefined();
    expect(after.size).toBe(0);
    expect(open().knows("2")).toBe(false);
  });
  test("its message is gone: nothing to run, the text can still be read. A fetch error keeps the entry", async () => {
    open().set("1", { msg: msg("11"), text: "keep me" });
    const gone = open({ fetch: async () => null });
    expect(await gone.recall("1")).toBeUndefined();
    expect(gone.peek("1")?.text).toBe("keep me");
    let there = true;
    let now = 0;
    const live = open({ now: () => now, fetch: async () => (there ? msg("11") : null) });
    await live.recall("1");
    there = false;
    now = Date.now() + 21 * 3600_000;
    expect([await live.recall("1"), live.get("1"), live.peek("1")?.text]).toEqual([undefined, undefined, "keep me"]); // so ▶️ Resume says "gone"
    const down = open({ fetch: () => Promise.reject(new Error("503")) });
    await expect(down.recall("1")).rejects.toThrow("503");
    expect(down.knows("1")).toBe(true);
  });
  test("patch adds fields and keeps the age; it does not bring a deleted entry back", async () => {
    let now = 1000;
    const a = open({ now: () => now });
    a.set("1", { msg: msg("11"), text: "a" });
    now = 2000;
    a.patch("1", { text: "b" });
    a.patch("2", { text: "c" });
    expect(a.get("1")?.text).toBe("b");
    const after = open({ now: () => now });
    expect([after.olderThan(0), (await after.recall("1"))?.text]).toEqual([[["1", 1000]], "b"]);
    const gate = Promise.withResolvers<Message>();
    const slow = open({ now: () => now, fetch: () => gate.promise });
    const e = slow.recall("1");
    slow.patch("1", { text: "during the fetch" });
    gate.resolve(msg("11"));
    expect([(await e)?.text, slow.get("1")?.text]).toEqual(["during the fetch", "during the fetch"]);
  });
  test("olderThan: the entries from that age on, the oldest first, also after a restart", () => {
    let now = 1000;
    const a = open({ now: () => now });
    a.set("1", { msg: msg("11"), text: "a" });
    now = 1500;
    a.set("2", { msg: msg("12"), text: "b" });
    now = 2000;
    for (const m of [a, open({ now: () => now })]) {
      expect(m.olderThan(1001)).toEqual([]);
      expect(m.olderThan(1000)).toEqual([["1", 1000]]);
      expect(m.olderThan(0)).toEqual([["1", 1000], ["2", 1500]]);
    }
  });
  test("take: the entry leaves after the work; a failure keeps it; a second tap meanwhile does nothing", async () => {
    open().set("1", { msg: msg("11"), text: "a" });
    const after = open();
    await expect(after.take("1", () => Promise.reject(new Error("down")))).rejects.toThrow("down");
    expect(open().knows("1")).toBe(true);
    const ran: string[] = [];
    const gate = Promise.withResolvers<void>();
    const first = after.take("1", (v) => (ran.push(v.text), gate.promise));
    expect(await after.take("1", async () => void ran.push("twice"))).toBe("busy");
    expect(open().knows("1")).toBe(true); // a crash now would not lose it
    gate.resolve();
    expect([await first, await after.take("1", async () => void ran.push("again")), ran]).toEqual(["done", "gone", ["a"]]);
    expect(open().knows("1")).toBe(false);
  });
  test("recallChannel: a reply to a stopped run also finds the stops from before the restart", async () => {
    open().set("1", { msg: msg("11"), text: "a" }).set("2", { msg: { ...msg("12"), channelId: "8" } as Message, text: "b" }).set("3", { msg: msg("13"), text: "c" });
    const after = open({ fetch: async (_c, id) => (id === "13" ? null : msg(id)) });
    await after.recallChannel("9");
    expect([[...after.keys()], after.knows("2"), after.knows("3")]).toEqual([["1"], true, false]);
  });
  test("file links are renewed from the fetched message", async () => {
    // Two pasted images have the same name.
    const files = (sig: string) => ["1", "2"].map((n) => ({ name: "image.png", url: `https://cdn/${n}/image.png?sig=${sig}` }));
    const d = { file: join(dir, "r.json"), log: () => {}, fetchMessage: async () => ({ ...msg("11"), attachments: files("new") }) as unknown as Message };
    new SavedMap<Entry & { attachments: object[] }>(d).set("1", { msg: msg("11"), text: "a", attachments: [...files("old"), { name: "gone.txt", url: "x" }] });
    expect((await new SavedMap<Entry & { attachments: object[] }>(d).recall("1"))?.attachments).toEqual([...files("new"), { name: "gone.txt", url: "x" }]);
  });
  test("a live entry gets new file links after 20 hours too", async () => {
    let now = 0;
    let fetched = 0;
    const m = open({ now: () => now, fetch: async (_c, id) => (fetched++, msg(id)) });
    m.set("1", { msg: msg("11"), text: "a" });
    await m.recall("1");
    expect(fetched).toBe(0);
    now = 21 * 3600_000;
    expect((await m.recall("1"))?.text).toBe("a");
    expect(fetched).toBe(1);
  });
  test("entries older than 7 days and above the limit go", () => {
    let now = 0;
    const m = open({ max: 2, now: () => now });
    for (const k of ["a", "b", "c"]) m.set(k, { msg: msg(k), text: k });
    expect([...m.keys()]).toEqual(["b", "c"]);
    now = 8 * 24 * 3600_000;
    m.set("d", { msg: msg("d"), text: "d" });
    expect([...m.keys()]).toEqual(["d"]);
  });
  test("a broken file gives an empty map and is kept as a copy", () => {
    open().set("1", { msg: msg("11"), text: "a" });
    writeFileSync(join(dir, "state", "x.json"), "{");
    expect(open().knows("1")).toBe(false);
    expect(readdirSync(join(dir, "state")).some((f) => f.startsWith("x.json.corrupt-"))).toBe(true);
  });
  test("a file that cannot be written is logged, and the buttons still work until the restart", () => {
    writeFileSync(join(dir, "state"), "");
    const m = open().set("1", { msg: msg("11"), text: "a" });
    expect(m.get("1")?.text).toBe("a");
    expect(logs[0]).toContain("saved taps: not written");
  });
});
