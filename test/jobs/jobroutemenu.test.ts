import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ButtonInteraction, Message } from "discord.js";
import { type JobRouteDeps, JobRouteMenus, type PendingRoute } from "../../src/jobs/jobroutemenu.ts";
import type { StackDef } from "../../src/router/router.ts";

type Turn = { authorId: string; callState?: unknown };
type Sent = { content: string; components: { toJSON(): { components: { custom_id: string }[] } }[] };
const stack = (name: string) => ({ name, emoji: "🛠️", title: name, description: "", cwd: "/", keywords: [], areas: [], channelIds: [] }) as unknown as StackDef;
const STACKS = [stack("example-org"), stack("infra")];
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "jobroute-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ownerMessage = (url = URL_OLD, sent: Sent[] = []) =>
  ({ id: "111", channelId: "9", attachments: [{ name: "a.pdf", url }], reply: async (b: Sent) => void sent.push(b) }) as unknown as Message;
const URL_OLD = "https://cdn/1/a.pdf?sig=old";
const URL_NEW = "https://cdn/1/a.pdf?sig=new";
const route = (msg = ownerMessage()): PendingRoute<Turn> => ({
  msg, author: "owner", s: STACKS[0]!, d: { stack: "example-org", by: "judge", confidence: 0.6, detail: "judge", alternatives: ["infra"] }, job: { id: "llc", title: "Form the LLC", channelId: "77" },
  body: "Set up the LLC", attachments: [{ name: "a.pdf", url: URL_OLD }], asOwner: { authorId: "owner", callState: { ended: true } }, replyRef: "110", quote: "> which state?",
});

/** One bot process: a new one with the same folder is the bot after a restart. */
function bot(o: Partial<JobRouteDeps<Turn>> = {}) {
  const routed: { p: PendingRoute<Turn>; to: unknown }[] = [];
  const closed: string[] = [];
  const logs: string[] = [];
  const menus = new JobRouteMenus<Turn>({
    file: join(dir, "jobroutes.json"), log: (s) => logs.push(s), fetchMessage: async () => ownerMessage(URL_NEW), ownerId: "owner", botId: () => "bot",
    stack: (n) => STACKS.find((s) => s.name === n), mention: (c) => `<#${c}>`, closed: (m) => closed.push(m.id), route: async (p, to) => { routed.push({ p, to }); return true; }, ...o,
  });
  return { menus, routed, closed, logs };
}
function press(pick: string, content = "Follow-up or new job?") {
  const shown: { how: string; content?: string; components?: unknown }[] = [];
  const as = (how: string) => async (b: { content?: string; components?: unknown }) => void shown.push({ how, ...b });
  const i = { customId: `jobroute:111:${pick}`, user: { id: "owner" }, message: { id: "500", content, components: [{ type: 1, components: [{ type: 2, custom_id: "jobroute:111:job" }] }], author: { id: "bot" } }, deferUpdate: async () => {}, update: as("update"), editReply: as("edit"), reply: as("reply"), followUp: as("followUp") };
  return { i: i as unknown as ButtonInteraction, shown };
}

describe("job route menu", () => {
  test("a menu from before a restart hands the owner's message over, with its text, files and quote", async () => {
    const sent: Sent[] = [];
    expect(await bot().menus.ask(route(ownerMessage(undefined, sent)))).toBe(true);
    expect(sent[0]!.components[0]!.toJSON().components.map((c) => c.custom_id)).toEqual(["jobroute:111:job", "jobroute:111:new", "jobroute:111:stack:infra"]);
    const after = bot();
    expect(after.menus.waits("111")).toBe(true);
    const t = press("job");
    await after.menus.tap(t.i);
    expect(after.routed).toHaveLength(1);
    expect(after.routed[0]!.to).toEqual({ job: { id: "llc", title: "Form the LLC", channelId: "77" } });
    expect(after.routed[0]!.p).toMatchObject({ msg: { id: "111" }, author: "owner", body: "Set up the LLC", replyRef: "110", quote: "> which state?", asOwner: { authorId: "owner" }, attachments: [{ name: "a.pdf", url: URL_NEW }] });
    expect(t.shown.map((s) => [s.how, s.content, s.components])).toEqual([["edit", "Follow-up or new job?\n\n⏳ Moving to existing job `llc`…", undefined], ["edit", "Follow-up or new job?\n\n✅ existing job `llc`", []]]);
    expect(after.closed).toEqual(["500"]);
    expect(bot().menus.waits("111")).toBe(false); // answered: no second run after the next restart
  });
  test("new job, another stack, and a stack that is gone", async () => {
    for (const [pick, to] of [["new", undefined], ["stack:infra", { stack: STACKS[1] }], ["stack:gone", undefined]] as const) {
      await bot().menus.ask(route());
      const b = bot();
      await b.menus.tap(press(pick).i);
      expect(b.routed.map((r) => r.to)).toEqual([to]);
    }
  });
  test("a failed hand-over keeps the message and the buttons; the next tap works", async () => {
    await bot().menus.ask(route());
    for (const fail of [async () => false, () => Promise.reject(new Error("503\nbusy"))]) {
      const b = bot({ route: fail });
      const t = press("new");
      await b.menus.tap(t.i);
      expect(t.shown.at(-1)).toMatchObject({ how: "edit", content: expect.stringMatching(/\n\n⚠️ Not moved: .*\. Tap a button to try again\.$/) });
      expect(t.shown.at(-1)!.components).toBeUndefined();
      expect(b.logs).toHaveLength(1);
      expect(b.menus.waits("111")).toBe(true);
    }
    const b = bot();
    const t = press("new", "Follow-up or new job?\n\n⚠️ Not moved: 503. Tap a button to try again.");
    await b.menus.tap(t.i);
    expect(b.routed).toHaveLength(1);
    expect(t.shown.at(-1)!.content).toBe("Follow-up or new job?\n\n✅ new job");
  });
  test("two fast taps hand over one time", async () => {
    const gate = Promise.withResolvers<boolean>();
    let runs = 0;
    const b = bot({ route: () => (runs++, gate.promise) });
    await b.menus.ask(route());
    const first = b.menus.tap(press("job").i);
    await Bun.sleep(1);
    const second = press("new");
    await b.menus.tap(second.i);
    gate.resolve(true);
    await first;
    expect(runs).toBe(1);
    expect(second.shown).toMatchObject([{ how: "reply", content: "⏳ Your first tap is still being handled." }]);
  });
  test("two fast taps right after a restart hand over one time", async () => {
    await bot().menus.ask(route());
    const b = bot({ fetchMessage: async () => (await Bun.sleep(5), ownerMessage()) });
    await Promise.all([b.menus.tap(press("job").i), b.menus.tap(press("job").i)]);
    expect(b.routed).toHaveLength(1);
  });
  test("the owner's message was deleted: its text is shown", async () => {
    await bot().menus.ask(route());
    const t = press("job");
    await bot({ fetchMessage: async () => null }).menus.tap(t.i);
    expect(t.shown.map((s) => s.content)).toEqual(["Your message is no longer in Discord, so I cannot move it. It said:\nSet up the LLC", "Follow-up or new job?\n-# ⌛ Closed.", "This menu is closed or too old. Send the message again."]);
    expect(bot().menus.waits("111")).toBe(false);
  });
  test("a long text of a deleted message is shown whole, and it stays saved until it was shown", async () => {
    const body = `${"x".repeat(3000)}END`;
    await bot().menus.ask({ ...route(), body });
    const b = bot({ fetchMessage: async () => null });
    const down = press("job");
    Object.assign(down.i, { followUp: () => Promise.reject(new Error("503")) });
    await b.menus.tap(down.i);
    expect(b.menus.waits("111")).toBe(true);
    const t = press("job");
    await b.menus.tap(t.i);
    expect(t.shown.filter((s) => s.how === "followUp").slice(0, 2).map((s) => s.content).join("")).toContain(body);
  });
  test("the menu could not be posted: nothing is kept, the router goes on", async () => {
    const b = bot();
    expect(await b.menus.ask(route({ ...ownerMessage(), reply: () => Promise.reject(new Error("50013")) } as unknown as Message))).toBe(false);
    expect(b.menus.waits("111")).toBe(false);
  });
  test("only the owner", async () => {
    const b = bot();
    await b.menus.ask(route());
    const t = press("job");
    Object.assign(t.i.user, { id: "guest" });
    await b.menus.tap(t.i);
    expect([b.routed.length, t.shown[0]!.how]).toEqual([0, "reply"]);
  });
});
