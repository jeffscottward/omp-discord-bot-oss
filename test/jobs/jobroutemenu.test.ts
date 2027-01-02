import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ButtonInteraction, Message } from "discord.js";
import { JOB_MENU_WAIT_MS, type JobRouteDeps, JobRouteMenus, type PendingRoute } from "../../src/jobs/jobroutemenu.ts";
import { systemNoteKind } from "../../src/channels/mcsystem.ts";
import type { StackDef } from "../../src/router/router.ts";

type Turn = { authorId: string; callState?: unknown };
type Edit = { content: string; components: unknown[] };
type Sent = { content: string; components: { toJSON(): { components: { custom_id: string }[] } }[] };
const stack = (name: string) => ({ name, emoji: "🛠️", title: name, description: "", cwd: "/", keywords: [], areas: [], channelIds: [] }) as unknown as StackDef;
const STACKS = [stack("example-org"), stack("infra")];
let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "jobroute-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ownerMessage = (url = URL_OLD, sent: Sent[] = []) =>
  ({ id: "111", channelId: "9", attachments: [{ name: "a.pdf", url }], reply: async (b: Sent) => (sent.push(b), menuMessage(b.content).m) }) as unknown as Message;
/** The posted menu in Discord. */
function menuMessage(content: string, o: { edit?: () => Promise<never>; reply?: () => Promise<never> } = {}) {
  const edits: Edit[] = [];
  const replies: string[] = [];
  const m = { id: "500", channelId: "9", content, edit: async (b: Edit) => (await o.edit?.(), edits.push(b)), reply: async (b: Edit) => (await o.reply?.(), replies.push(b.content), { id: "600", channelId: "9" }) } as unknown as Message;
  return { m, edits, replies };
}
const URL_OLD = "https://cdn/1/a.pdf?sig=old";
const URL_NEW = "https://cdn/1/a.pdf?sig=new";
const route = (msg = ownerMessage()): PendingRoute<Turn> => ({
  msg, author: "owner", s: STACKS[0]!, d: { stack: "example-org", by: "judge", confidence: 0.6, detail: "judge", alternatives: ["infra"] }, job: { id: "llc", title: "Form the LLC", channelId: "77" },
  body: "Set up the LLC", attachments: [{ name: "a.pdf", url: URL_OLD }], asOwner: { authorId: "owner", callState: { ended: true } }, replyRef: "110", quote: "> which state?",
});

/** One bot process: a new one with the same folder is the bot after a restart. */
function bot(o: Partial<JobRouteDeps<Turn>> = {}) {
  const routed: { p: PendingRoute<Turn>; to: unknown }[] = [];
  const untapped: boolean[] = [];
  const closed: string[] = [];
  const logs: string[] = [];
  const menus = new JobRouteMenus<Turn>({
    file: join(dir, "jobroutes.json"), log: (s) => logs.push(s), fetchMessage: async () => ownerMessage(URL_NEW), ownerId: "owner", botId: () => "bot",
    stack: (n) => STACKS.find((s) => s.name === n), mention: (c) => `<#${c}>`, routedAfter: () => false, closed: (m) => closed.push(m.id), route: async (p, to, auto) => { routed.push({ p, to }); untapped.push(auto); return true; }, ...o,
  });
  return { menus, routed, untapped, closed, logs };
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
    expect(second.shown).toMatchObject([{ how: "reply", content: "⏳ This message is already being handed over. The menu shows the result." }]);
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
  test("a late tap on a message that already started does not ask to send it again", async () => {
    const t = press("job");
    await bot({ routedAfter: () => true }).menus.tap(t.i);
    expect(t.shown.at(-1)!.content).toBe("This menu is closed: your message was already handed over. If no job runs, send it again.");
  });
});

describe("a menu that nobody taps (card discord-router-job-match-misroute)", () => {
  const WAIT = "\n-# No tap in 10 min: I start it as a new job.";
  const ASKED = `🛠️ example-org: is this a follow-up?${WAIT}`;
  /** Discord with the owner's message and the menu in it. */
  const discord = (menu = menuMessage(ASKED), owner: Message | null = ownerMessage()) => {
    const warning = menuMessage("⚠️");
    return { menu, warning, fetchMessage: async (_c: string, id: string) => ({ "500": menu.m, "600": warning.m })[id] ?? owner };
  };
  const asked = async (o: Partial<JobRouteDeps<Turn>> = {}) => {
    const t = { now: 1_000_000 };
    const b = bot({ now: () => t.now, ...o });
    await b.menus.ask(route());
    return { ...b, t, later: (ms = JOB_MENU_WAIT_MS) => ((t.now += ms), b.menus.expire()) };
  };

  test("after 10 minutes it starts one time as a new job, and the menu says so", async () => {
    const d = discord();
    const b = await asked({ fetchMessage: d.fetchMessage });
    await b.later(JOB_MENU_WAIT_MS - 1);
    expect(b.routed).toHaveLength(0);
    await b.later(1);
    await b.later();
    expect(b.untapped).toEqual([true]);
    expect(b.routed.map((r) => [r.p.body, r.p.s.name, r.to])).toEqual([["Set up the LLC", "example-org", undefined]]);
    expect(d.menu.edits).toEqual([{ content: "🛠️ example-org: is this a follow-up?\n\n⌛ No tap in 10 min: new example-org job", components: [] }]);
    expect(b.closed).toEqual(["500"]);
    expect(b.menus.waits("111")).toBe(false);
  });
  test("the menu announces it; a tap removes that line", async () => {
    const sent: Sent[] = [];
    const b = bot();
    await b.menus.ask(route(ownerMessage(undefined, sent)));
    expect(sent[0]!.content.endsWith(WAIT)).toBe(true);
    expect(systemNoteKind(sent[0]!.content)).toBe("job-menu");
    const t = press("new", sent[0]!.content);
    await b.menus.tap(t.i);
    expect(t.shown.at(-1)!.content).not.toContain("No tap");
  });
  test("also when the bot restarted in between", async () => {
    await asked();
    const d = discord();
    const after = bot({ now: () => 1_000_000 + JOB_MENU_WAIT_MS, fetchMessage: d.fetchMessage });
    await after.menus.expire();
    expect(after.routed[0]?.p).toMatchObject({ msg: { id: "111" }, body: "Set up the LLC", author: "owner" });
    expect(d.menu.edits).toHaveLength(1);
  });
  test("a tap and the time limit together, or two checks together, hand over one time", async () => {
    const gate = Promise.withResolvers<boolean>();
    let runs = 0;
    const b = await asked({ route: () => (runs++, gate.promise) });
    const first = b.later();
    const second = b.later();
    await Bun.sleep(1);
    const t = press("job");
    await b.menus.tap(t.i);
    gate.resolve(true);
    await Promise.all([first, second]);
    expect(runs).toBe(1);
    expect(t.shown).toMatchObject([{ how: "reply", content: expect.stringContaining("already being handed over") }]);
  });
  test("a menu that cannot be edited does not start the message again", async () => {
    const d = discord(menuMessage(ASKED, { edit: () => Promise.reject(new Error("503")) }));
    const b = await asked({ fetchMessage: d.fetchMessage });
    await b.later();
    await b.later();
    expect(b.routed).toHaveLength(1);
    expect(b.logs.at(-1)).toBe("jobroute: message 500 not changed: 503");
  });
  test("a failed start is tried again until it works; the owner gets one warning after 3 failures", async () => {
    let down = true;
    let runs = 0;
    let warn: (() => Promise<never>) | undefined = () => Promise.reject(new Error("503"));
    const menu = menuMessage(ASKED, { reply: async () => (await warn?.()) as never });
    const d = discord(menu);
    const b = await asked({ fetchMessage: d.fetchMessage, route: async () => { runs++; if (runs === 1) throw new Error("503"); return !down; } });
    const minute = 60_000;
    await b.later();
    await b.later(minute - 1);
    expect(runs).toBe(1); // the time between the tries grows: 1, 2, 4 … 60 minutes
    await b.later(1);
    await b.later(2 * minute);
    expect([runs, menu.replies.length]).toEqual([3, 0]); // Discord was down for the warning too
    warn = undefined;
    for (let i = 0; i < 3; i++) await b.later(60 * minute);
    const warning = "⚠️ Your message did not start yet: the copy could not be posted. I keep trying. You can also tap a button of this menu.";
    expect(menu.replies).toEqual([warning]);
    expect([runs, menu.edits.length, b.menus.waits("111")]).toEqual([6, 0, true]);
    down = false;
    await b.later(60 * minute);
    await b.later(60 * minute);
    expect([runs, menu.edits.length, b.menus.waits("111")]).toEqual([7, 1, false]);
    expect(menu.replies).toEqual([warning]);
    expect(d.warning.edits.map((e) => e.content)).toEqual(["⌛ No tap in 10 min: new example-org job"]); // no longer "I keep trying"
  });
  test("a tap whose hand-over failed: the time limit uses that choice, also after a restart", async () => {
    for (const [pick, to, line] of [
      ["job", { job: { id: "llc", title: "Form the LLC", channelId: "77" } }, "✅ existing job `llc`"],
      ["stack:infra", { stack: STACKS[1] }, "✅ 🛠️ infra stack"],
      ["new", undefined, "✅ new job"],
    ] as const) {
      const down = await asked({ route: async () => false });
      await down.menus.tap(press(pick).i);
      const d = discord();
      const b = bot({ now: () => 1_000_000 + JOB_MENU_WAIT_MS, fetchMessage: d.fetchMessage });
      await b.menus.expire();
      expect([b.routed.map((r) => r.to), b.untapped]).toEqual([[to], [false]]);
      expect(d.menu.edits[0]!.content).toBe(`🛠️ example-org: is this a follow-up?\n\n${line}`);
    }
  });
  test("a tap that could not even begin also counts: Discord is down, or an automatic start is running and then fails", async () => {
    await asked();
    let up = false;
    const d = discord();
    const t = { now: 1_000_000 };
    const b = bot({ now: () => t.now, fetchMessage: async (c, id) => (up ? d.fetchMessage(c, id) : Promise.reject(new Error("503"))) });
    await b.menus.tap(press("job").i);
    up = true;
    t.now += JOB_MENU_WAIT_MS;
    await b.menus.expire();
    expect([b.routed.map((r) => r.to), b.untapped]).toEqual([[{ job: route().job }], [false]]);

    const first = Promise.withResolvers<boolean>();
    const to: unknown[] = [];
    const e = discord();
    const c = await asked({ fetchMessage: e.fetchMessage, route: (_p, x) => (to.push(x), to.length === 1 ? first.promise : Promise.resolve(true)) });
    const run = c.later();
    await Bun.sleep(1);
    await c.menus.tap(press("job").i);
    first.resolve(false);
    await run;
    await c.later(60_000);
    expect(to).toEqual([undefined, { job: route().job }]);
    expect(e.menu.edits.map((x) => x.content)).toEqual(["🛠️ example-org: is this a follow-up?\n\n✅ existing job `llc`"]);
  });
  test("the owner deleted his message: nothing starts and the menu closes, also after a restart", async () => {
    for (const restart of [false, true]) {
      const d = discord(undefined, null);
      const now = () => 1_000_000 + JOB_MENU_WAIT_MS;
      const live = await asked({ fetchMessage: d.fetchMessage });
      const b = restart ? bot({ now, fetchMessage: d.fetchMessage }) : live;
      live.t.now = now();
      await b.menus.expire();
      expect(b.routed).toHaveLength(0);
      expect(d.menu.edits.map((e) => e.content.split("\n\n")[1])).toEqual(["⌛ Closed: your message was deleted, so nothing started."]);
      expect(b.menus.waits("111")).toBe(false);
    }
  });
  test("the copy was posted before a crash: no second copy", async () => {
    const d = discord();
    const since: number[] = [];
    const b = await asked({ fetchMessage: d.fetchMessage, routedAfter: (_id, at) => (since.push(at), true) });
    await b.later();
    expect([b.routed.length, since]).toEqual([0, [1_000_000]]);
    expect(d.menu.edits[0]!.content).toContain("already handed over");
    expect(b.closed).toEqual([]); // the line asks for something: it is not tidied up
  });
  test("handed over before a crash, and the original was tidied up since: the menu does not call it deleted", async () => {
    await asked();
    const d = discord(undefined, null);
    await bot({ now: () => 1_000_000 + JOB_MENU_WAIT_MS, fetchMessage: d.fetchMessage, routedAfter: () => true }).menus.expire();
    expect(d.menu.edits[0]!.content).toContain("already handed over");
  });
  test("a tap that is done before the post of the menu returns does not bring the message back", async () => {
    const b = bot();
    const gate = Promise.withResolvers<void>();
    const msg = { ...ownerMessage(), reply: async () => (await gate.promise, menuMessage("").m) } as unknown as Message;
    const ask = b.menus.ask(route(msg));
    await b.menus.tap(press("job").i);
    gate.resolve();
    await ask;
    expect([b.routed.length, b.untapped, b.menus.waits("111")]).toEqual([1, [false], false]);
  });
  test("main.ts checks the menus each minute and knows what was routed; the time limit does not move spoken turns", () => {
    const main = readFileSync(join(import.meta.dir, "../../src/main.ts"), "utf8");
    expect(main).toContain("setInterval(() => void jobRoutes.expire(), 60_000);");
    expect(main).toContain("routedAfter: (id, at) => stackRouter.routedAfter(id, at),");
    expect(main).toContain("if (!asOwner?.auto && !untapped) lastOwnerChannelId = msg.channelId;");
  });
});
