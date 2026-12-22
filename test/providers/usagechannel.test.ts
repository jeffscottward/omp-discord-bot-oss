import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageMessage } from "../../src/providers/usage.ts";
import { sortedChannelIds } from "../../src/mirror/mirror.ts";
import { clip, messageKey, saveUsageChannelId, UsageChannel, type UsageChannelDeps } from "../../src/providers/usagechannel.ts";

function fake(over: Partial<UsageChannelDeps> = {}) {
  const s = {
    id: "",
    msg: { content: "📊 **AI usage** a", embeds: [{ title: "🟠 Anthropic (Claude)", description: "-# 1 account", color: 0xe67e22 }] } as UsageMessage,
    msgs: new Map<string, UsageMessage>(),
    creates: 0,
    sends: 0,
    edits: 0,
    n: 0,
  };
  const deps: UsageChannelDeps = {
    render: async () => s.msg,
    getChannelId: () => s.id,
    createChannel: async () => { s.creates++; return "C1"; },
    saveChannelId: (id) => { s.id = id; },
    botMessages: async () => [...s.msgs].reverse().map(([id, m]) => ({ id, content: m.content, embeds: m.embeds })),
    send: async (_c, m) => { s.sends++; const id = `m${++s.n}`; s.msgs.set(id, m); return id; },
    edit: async (_c, mid, m) => { if (!s.msgs.has(mid)) throw new Error("Unknown Message"); s.edits++; s.msgs.set(mid, m); },
    log: () => {},
    ...over,
  };
  return { s, u: new UsageChannel(deps) };
}

test("creates channel once, posts the /usage embed message, then edits in place", async () => {
  const { s, u } = fake();
  expect(await u.tick()).toBe("posted");
  expect(s.creates).toBe(1);
  expect(s.msgs.get("m1")).toEqual(s.msg);
  s.msg = { content: "📊 **AI usage** b", embeds: [{ title: "🟠 Anthropic (Claude)", description: "-# 2 accounts", color: 0xe67e22 }] };
  expect(await u.tick()).toBe("edited");
  expect(s.sends).toBe(1);
  expect(s.msgs.get("m1")).toEqual(s.msg);
});

test("skips the edit when content and embeds are unchanged", async () => {
  const { s, u } = fake();
  await u.tick();
  expect(await u.tick()).toBe("unchanged");
  expect(s.edits).toBe(0);
});

test("detects embed-only changes when content stays the same", async () => {
  const { s, u } = fake();
  await u.tick();
  s.msg = { content: s.msg.content, embeds: [{ title: "🟠 Anthropic (Claude)", description: "-# 3 accounts", color: 0xe67e22 }] };
  expect(await u.tick()).toBe("edited");
  expect(s.edits).toBe(1);
});

test("reuses the existing bot message after a restart and migrates plain text to embeds", async () => {
  const { s, u } = fake();
  s.id = "C1";
  s.msgs.set("old", { content: "📊 **AI usage** old plain text", embeds: [] });
  expect(await u.tick()).toBe("edited");
  expect(s.sends).toBe(0);
  expect(s.msgs.get("old")).toEqual(s.msg);
});

test("restart equality handles Discord-normalized optional fields and color 0", async () => {
  const { s, u } = fake();
  s.id = "C1";
  s.msg = { content: "📊 **AI usage**", embeds: [{ title: "X", description: "line", color: 0 }] };
  s.msgs.set("old", { content: "📊 **AI usage**", embeds: [{ title: "X", description: "line", color: 0 }] });
  expect(await u.tick()).toBe("unchanged");
  expect(s.edits).toBe(0);
  expect(messageKey({ content: "a", embeds: [{ title: "T" }] })).toBe(messageKey({ content: "a", embeds: [{ title: "T", description: undefined, color: undefined }] }));
  expect(messageKey({ content: "a", embeds: [{ title: "T", color: 0 }] })).not.toBe(messageKey({ content: "a", embeds: [{ title: "T" }] }));
});

test("transitions from embeds to empty embeds cleanly via edit", async () => {
  const { s, u } = fake();
  await u.tick();
  s.msg = { content: "📊 **AI usage**\n\nNo usage reports.", embeds: [] };
  expect(await u.tick()).toBe("edited");
  expect(s.msgs.get("m1")?.embeds).toEqual([]);
});

test("recreates the message only when it was deleted", async () => {
  const { s, u } = fake();
  await u.tick();
  s.msgs.clear();
  s.msg = { content: "new", embeds: [] };
  expect(await u.tick()).toBe("posted");
  expect(s.sends).toBe(2);
});

test("never retries channel creation in a loop", async () => {
  let n = 0;
  const { u } = fake({ createChannel: async () => { n++; throw new Error("rate limited"); } });
  expect(await u.tick()).toBe("skipped");
  expect(await u.tick()).toBe("skipped");
  expect(n).toBe(1);
});

test("saveUsageChannelId keeps other keys", () => {
  const f = join(mkdtempSync(join(tmpdir(), "uc-")), "config.json");
  writeFileSync(f, JSON.stringify({ guildId: "g" }));
  saveUsageChannelId(f, "C9");
  expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ guildId: "g", usageChannelId: "C9" });
});

test("mirror sort keeps 📊-usage right after FIRSTMATE", () => {
  const chans = [{ id: "a", name: "📊-usage" }, { id: "fm", name: "👷‍♂️-rig-github-firstmate" }, { id: "b", name: "📚-kb-x" }, { id: "c", name: "👷‍♂️-zz" }];
  const out = sortedChannelIds(chans, "fm", "a");
  expect(out[out.indexOf("fm") + 1]).toBe("a");
  expect(out.length).toBe(4);
  expect(sortedChannelIds(chans, "fm", "")).not.toContain(undefined);
});

test("clip cuts a too-long report on a line boundary, never inside a code span (card usage-markdown-broken)", () => {
  const line = "🔴 `▱▱▱▱▱▱▱▱▱▱` **0% left** Codex";
  const long = Array.from({ length: 100 }, () => line).join("\n");
  const c = clip(long);
  expect(c.length).toBeLessThanOrEqual(2000);
  expect(c.endsWith(`${line}\n…`)).toBe(true);
  expect(clip("short")).toBe("short");
});
