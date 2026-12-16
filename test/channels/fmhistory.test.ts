import { describe, expect, test } from "bun:test";
import { archiveParts, cardLinks, keepReason, planSweep, type HCtx, type HMsg, type HRow } from "../../src/channels/fmhistory.ts";

const ME = "bot", OWNER = "jeff";
let t0 = Date.parse("2026-11-01T00:00:00Z");
const msg = (id: string, author: string, p: Partial<HMsg> = {}): HMsg => ({ id, author: { id: author }, content: "x", timestamp: new Date((t0 += 60_000)).toISOString(), ...p });
const ctx = (p: Partial<HCtx> = {}): HCtx => ({ me: ME, owner: OWNER, copyOf: new Map(), linked: new Set(), inLedger: new Set(), archive: true, ...p });
const act = (rows: HRow[]) => Object.fromEntries(rows.map((r) => [r.id, `${r.action}${r.archive ? "+archive" : ""}${r.reason ? `:${r.reason}` : ""}`]));

describe("keepReason: kept in every mode", () => {
  const c = { linked: new Set(["L"]), inLedger: new Set(["G"]) };
  test.each([
    [msg("a", ME, { components: [{ type: 1, components: [{ type: 2, custom_id: "stop:1" }] }] }), "menu-or-buttons"],
    [msg("L", ME), "card-linked"],
    [msg("G", OWNER), "in-ledger"],
    [msg("p", OWNER, { pinned: true }), "pinned"],
    [msg("al", ME, { content: "🔔 needs you" }), "alert"],
    [msg("mq", ME, { content: "📋 **Master queue** · updated" }), "board"],
    [msg("q", ME, { content: "⏳ **Queue** 2" }), "board"],
    [msg("rj", ME, { content: "⚙️ **Running jobs**\n———————————" }), "board"],
    [msg("rja", ME, { content: "<a:spin_gear:1450000000096468992> **Running** (3)\n———————————" }), "board"],
    [msg("rjs", ME, { content: "⚙ **Running** (1)\n———————————" }), "board"],
  ])("%#", (m, why) => expect(keepReason(m, c)).toBe(why));
  test("plain text and Running jobs status cards have no board reason", () => {
    expect(keepReason(msg("z", ME), c)).toBeNull();
    expect(keepReason(msg("sc", ME, { content: "⚙️ **Running jobs** · working" }), c)).toBeNull();
    expect(keepReason(msg("sca", ME, { content: "<a:spin_gear:1450000000096468992> **Running** (3) looks wrong" }), c)).toBeNull();
  });
});

describe("planSweep", () => {
  test("strict mode: owner message without a copy stays, and its answer stays", () => {
    const rows = planSweep([msg("o1", OWNER), msg("b1", ME, { message_reference: { message_id: "o1" } }), msg("b2", ME)], ctx({ archive: false }));
    expect(act(rows)).toEqual({ o1: "keep:no-copy", b1: "keep:replies-to-kept", b2: "keep:replies-to-kept" });
  });
  test("strict mode: owner message with a copy goes, with its reply and the follow-on part", () => {
    const o = msg("o1", OWNER), b = msg("b1", ME, { message_reference: { message_id: "o1" } });
    const part = { ...msg("b2", ME), timestamp: new Date(Date.parse(b.timestamp) + 2_000).toISOString() };
    const rows = planSweep([o, b, part], ctx({ archive: false, copyOf: new Map([["o1", "https://c/1"]]) }));
    expect(act(rows)).toEqual({ o1: "delete", b1: "delete", b2: "delete" });
    expect(rows[0]!.copyUrl).toBe("https://c/1");
    expect(rows[2]!.replyTo).toBe("o1");
  });
  test("archive mode: no-copy owner message and its answer are archived, then deleted", () => {
    const rows = planSweep([msg("o1", OWNER), msg("b1", ME, { message_reference: { message_id: "o1" } }), msg("b2", ME)], ctx());
    expect(act(rows)).toEqual({ o1: "delete+archive", b1: "delete+archive", b2: "delete+archive" });
  });
  test("archive mode: an owner message with a copy is not archived again", () => {
    const rows = planSweep([msg("o1", OWNER)], ctx({ copyOf: new Map([["o1", "https://c/1"]]) }));
    expect(act(rows)).toEqual({ o1: "delete" });
  });
  test("a reply to a kept owner message stays in every mode", () => {
    const rows = planSweep([msg("o1", OWNER, { components: [{}] }), msg("b1", ME, { message_reference: { message_id: "o1" } })], ctx());
    expect(act(rows)).toEqual({ o1: "keep:menu-or-buttons", b1: "keep:replies-to-kept" });
  });
  test("archive mode: an unreferenced bot message after a KEPT owner message stays (review P2)", () => {
    const rows = planSweep([msg("o1", OWNER, { pinned: true }), msg("b1", ME), msg("b2", ME), msg("o2", OWNER), msg("b3", ME)], ctx());
    expect(act(rows)).toEqual({ o1: "keep:pinned", b1: "keep:replies-to-kept", b2: "keep:replies-to-kept", o2: "delete+archive", b3: "delete+archive" });
    expect(rows[4]!.replyTo).toBe("o2"); // goes with o2: if o2's delete fails, b3 stays as well
  });
  test("strict mode: unreferenced bot message after a no-copy owner message stays", () => {
    const rows = planSweep([msg("o1", OWNER), msg("b1", ME)], ctx({ archive: false }));
    expect(act(rows)).toEqual({ o1: "keep:no-copy", b1: "keep:replies-to-kept" });
  });
  test("bot messages before any owner message: archived in archive mode, kept in strict mode", () => {
    expect(act(planSweep([msg("b0", ME)], ctx()))).toEqual({ b0: "delete+archive" });
    expect(act(planSweep([msg("b0", ME)], ctx({ archive: false })))).toEqual({ b0: "keep:unpaired" });
  });
  test("menus, alerts, boards, pins, card links and other authors stay in archive mode", () => {
    const rows = planSweep([
      msg("m", ME, { components: [{}] }), msg("a", ME, { content: "🔔 x" }), msg("q", ME, { content: "📋 **Master queue**" }),
      msg("p", OWNER, { pinned: true }), msg("L", OWNER), msg("w", OWNER, { webhook_id: "h" }), msg("u", "someone"),
    ], ctx({ linked: new Set(["L"]) }));
    expect(rows.every((r) => r.action === "keep")).toBe(true);
  });
});

describe("archiveParts", () => {
  test("header names author, time and id; long text splits under the limit", () => {
    const parts = archiveParts(msg("9", OWNER, { content: "line\n".repeat(900) }), OWNER, 1900);
    expect(parts[0]!.startsWith("🗣️ **Jeff** · <t:")).toBe(true);
    expect(parts[0]).toContain("`9`");
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(1900);
    expect(parts.join("\n").split("line").length - 1).toBe(900);
  });
  test("bot message header", () => expect(archiveParts(msg("8", ME), OWNER)[0]!.startsWith("🤖 **FIRSTMATE**")).toBe(true));
});

describe("planSweep: system notes (card fm-history-sweep-2)", () => {
  test("a system note after a kept owner message goes; a plain answer stays", () => {
    const rows = planSweep([
      msg("o1", OWNER, { content: "linked ask" }),
      msg("n1", ME, { content: "🧭 → stack: 💬 **discord** (keywords) · ✅ done", message_reference: { message_id: "o1" } }),
      msg("n2", ME, { content: "🧹 Not on Needs you: card x: q is not a menu" }),
      msg("b1", ME, { content: "plain answer" }),
    ], ctx({ linked: new Set(["o1"]) }));
    expect(act(rows)).toEqual({ o1: "keep:card-linked", n1: "delete+archive", n2: "delete+archive", b1: "keep:replies-to-kept" });
  });
  test("strict mode keeps a note without a copy; menus and card links still win", () => {
    const rows = planSweep([
      msg("n1", ME, { content: "🔁 Notice in <#1>: hi → link" }),
      msg("n2", ME, { content: "🧭 Overseer: `x` stuck", components: [{ type: 1, components: [{ type: 2, custom_id: "approve:1" }] }] }),
      msg("n3", ME, { content: "↩️ Already answered: **A**" }),
    ], ctx({ archive: false, linked: new Set(["n3"]) }));
    expect(act(rows)).toEqual({ n1: "keep:no-copy", n2: "keep:menu-or-buttons", n3: "keep:card-linked" });
  });
});

describe("cardLinks", () => {
  test("src/q links are movable; links in other fields keep the message", () => {
    const u = (id: string) => `https://discord.com/channels/9/77/${id}`;
    const r = cardLinks([
      { id: "a", src: u("1"), q: u("2") },
      { id: "b", src: u("2"), note: `see ${u("3")}` },
      { id: "c", q: u("3"), l: "https://discord.com/channels/9/88/4" },
      { id: "d", s: "waiting", q: u("5") },
    ], "77");
    expect([...r.movable.entries()]).toEqual([["1", [{ card: "a", field: "src" }]], ["2", [{ card: "a", field: "q" }, { card: "b", field: "src" }]]]);
    expect([...r.hard]).toEqual(["3", "5"]);
  });
});

describe("planSweep: replies whose target is gone (card fm-history-sweep-2)", () => {
  test("archive mode: a reply to a deleted message goes even after a kept owner message", () => {
    const rows = planSweep([
      msg("o1", OWNER, { content: "kept" }),
      msg("b1", ME, { content: "answer", message_reference: { message_id: "gone" } }),
      msg("b2", ME, { content: "answer to a kept one", message_reference: { message_id: "o1" } }),
    ], ctx({ linked: new Set(["o1"]), present: new Set(["o1", "b1", "b2"]) }));
    expect(act(rows)).toEqual({ o1: "keep:card-linked", b1: "delete+archive", b2: "keep:replies-to-kept" });
    expect(rows[1]!.replyTo).toBeUndefined();
  });
  test("a reply to a bot message that goes, goes with it; a reply to a kept menu stays", () => {
    const rows = planSweep([
      msg("v1", ME, { content: "🧭 Overseer: x" }),
      msg("b1", ME, { content: "answer", message_reference: { message_id: "v1" } }),
      msg("m1", ME, { content: "menu", components: [{ type: 1, components: [{ type: 2, custom_id: "approve:1" }] }] }),
      msg("b2", ME, { content: "answer", message_reference: { message_id: "m1" } }),
    ], ctx({ present: new Set(["v1", "b1", "m1", "b2"]) }));
    expect(act(rows)).toEqual({ v1: "delete+archive", b1: "delete+archive", m1: "keep:menu-or-buttons", b2: "keep:replies-to-kept" });
    expect(rows[1]!.replyTo).toBe("v1");
  });
  test("strict mode never treats a missing reply target as gone", () => {
    const rows = planSweep([msg("b1", ME, { message_reference: { message_id: "gone" } })], ctx({ archive: false, present: new Set(["b1"]) }));
    expect(act(rows)).toEqual({ b1: "keep:replies-to-kept" });
  });
});

describe("keepReason: buttons (card fm-history-sweep-2)", () => {
  const row = (id: string) => [{ type: 1, components: [{ type: 2, custom_id: id }] }];
  test("read-aloud only is not a menu; a closed ask is not; an open (linked) ask and Stop are", () => {
    const c = { linked: new Set(["open"]), inLedger: new Set<string>() };
    expect(keepReason(msg("s", ME, { components: row("speak:1") }), c)).toBeNull();
    expect(keepReason(msg("closed", ME, { components: row("ask:a:0:0") }), c)).toBeNull();
    expect(keepReason(msg("open", ME, { components: row("ask:a:0:0") }), c)).toBe("menu-or-buttons");
    expect(keepReason(msg("st", ME, { components: row("stop:9") }), c)).toBe("menu-or-buttons");
  });
});

describe("keepReason: dead controls (card fm-history-sweep-2)", () => {
  const row = (id: string) => [{ type: 1, components: [{ type: 2, custom_id: id }] }];
  test("a Stop of an ended job is not a menu; a Stop of a live job is", () => {
    const c = { linked: new Set<string>(), inLedger: new Set<string>(), deadControl: (id: string) => id === "stop:1" };
    expect(keepReason(msg("a", ME, { components: row("stop:1") }), c)).toBeNull();
    expect(keepReason(msg("b", ME, { components: row("stop:2") }), c)).toBe("menu-or-buttons");
  });
});

describe("cardLinks: non-string src/q (review finding 5)", () => {
  test("links inside a non-string value are hard", () => {
    const r = cardLinks([{ id: "a", src: ["https://discord.com/channels/9/77/6"] }], "77");
    expect([...r.hard]).toEqual(["6"]);
  });
});

describe("planSweep: all mode (owner 2026-11-15)", () => {
  const all = (p: Partial<NonNullable<HCtx["all"]>> = {}) => ({ liveBoard: new Set(["mq"]), keepIds: new Set(["arch"]), keepAfter: Date.parse("2030-01-01T00:00:00Z"), ...p });
  test("everything goes except the live board, open asks, live controls, the archive starter and recent posts", () => {
    const stop = [{ type: 1, components: [{ type: 2, custom_id: "stop:9" }] }];
    const speak = [{ type: 1, components: [{ type: 2, custom_id: "speak:1" }] }];
    const rows = planSweep([
      msg("o1", OWNER, { content: "question" }),
      msg("b1", ME, { content: "answer", components: speak, message_reference: { message_id: "o1" } }),
      msg("old", ME, { content: "━━━━━━━━━━━━━━━━━━━━\n📋 **Master queue** old" }),
      msg("pin", ME, { content: "dashboard", pinned: true }),
      msg("al", ME, { content: "🔔 alert" }),
      msg("ask", ME, { content: "❓ menu" }),
      msg("st", ME, { content: "⏳ Queued", components: stop }),
      msg("arch", ME, { content: "📁 FIRSTMATE archive" }),
      msg("mq", ME, { content: "━━━━━━━━━━━━━━━━━━━━\n📋 **Master queue**" }),
    ], ctx({ linked: new Set(["ask"]), copyOf: new Map([["o1", "https://c/1"]]), all: all() }));
    expect(act(rows)).toEqual({ o1: "delete", b1: "delete+archive", old: "delete+archive", pin: "delete+archive", al: "delete+archive", ask: "keep:open-ask", st: "keep:menu-or-buttons", arch: "keep:keep-id", mq: "keep:live-board" });
  });
  test("posts newer than keepAfter stay", () => {
    const rows = planSweep([msg("n", ME, { content: "x" })], ctx({ all: all({ keepAfter: 0 }) }));
    expect(act(rows)).toEqual({ n: "keep:recent" });
  });
});
