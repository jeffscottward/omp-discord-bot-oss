// Card ux-button-janitor (owner 2026-11-12, UX audit group F): at startup and hourly, buttons go from closed menus,
// approvals no longer pending and secret forms no longer open. Ids come from the bot's records only.
// These tests run without Discord; all channel and message ids are made up.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionRow, ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import {
  editReopening,
  EXPIRED_LINE,
  goneOrRetry,
  JANITOR_DONE_CAP,
  JANITOR_GRACE_MS,
  JANITOR_LINES,
  JANITOR_MAX_TRIES,
  janitorTargets,
  messageRef,
  readJanitorState,
  runButtonJanitor,
  saveJanitorState,
  stripButtonById,
  strippedRows,
  sweepButtons,
  withLine,
  type JanitorRecords,
  type JanitorTarget,
} from "../../src/ask/buttonjanitor.ts";
import { AskStore } from "../../src/ask/ask.ts";

const dir = mkdtempSync(join(tmpdir(), "janitor-"));
let seq = 0;
const fresh = (): string => join(dir, `state-${seq++}.json`);

const btn = (custom_id: string, disabled = false) => ({ type: 2, style: 1, custom_id, label: "x", disabled });
const row = (...components: ReturnType<typeof btn | typeof link>[]) => ({ type: 1, components });
const link = (url: string) => ({ type: 2, style: 5, url, label: "🔐 Open the secret form" });

const NOW = 1_800_000_000_000;
const records = (o: Partial<JanitorRecords> = {}): JanitorRecords => ({
  now: NOW,
  closedSets: [],
  openMessageIds: new Set(),
  posted: [],
  isPending: () => false,
  secretForms: [],
  liveForms: new Set(),
  done: new Set(),
  ...o,
});

describe("strippedRows", () => {
  test("live answer buttons are stale; the result has no rows", () => {
    expect(strippedRows([row(btn("ask:abc:0:1"), btn("ask:abc:0:2")), row(btn("askcancel:abc"))])).toEqual([]);
  });
  test("approval buttons and a secret-form link button are stale", () => {
    expect(strippedRows([row(btn("approve:abcd2345"), btn("deny:abcd2345"))])).toEqual([]);
    expect(strippedRows([row(link("https://rig.example/secret-drop/xyz"))])).toEqual([]);
  });
  test("no buttons, only disabled buttons, or only kept buttons: nothing to do (null)", () => {
    expect(strippedRows([])).toBeNull();
    expect(strippedRows([row(btn("ask:abc:0:1", true), btn("deny:abc", true))])).toBeNull();
    expect(strippedRows([row(btn("askdel:abc"))])).toBeNull();
    expect(strippedRows([row(btn("askagain:abc"))])).toBeNull();
    // Card decided-line-reverse-button: the 🤖 line of a closed auto-decided set keeps ↩️ Reverse.
    expect(strippedRows([row(btn("autodec:abc"))])).toBeNull();
  });
  test("kept buttons stay when stale ones go", () => {
    expect(strippedRows([row(btn("ask:abc:0:1")), row(btn("askagain:abc"), btn("ask:abc:0:2"))])).toEqual([row(btn("askagain:abc"))]);
  });
  test("discord.js builders are read through toJSON", () => {
    const live = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId("approve:abcd2345").setLabel("Approve").setStyle(ButtonStyle.Success));
    const keep = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId("askdel:abc").setLabel("Delete").setStyle(ButtonStyle.Secondary));
    expect(strippedRows([live])).toEqual([]);
    expect(strippedRows([keep])).toBeNull();
  });
});

describe("messageRef", () => {
  test("guild and DM message links; anything else is null", () => {
    expect(messageRef("https://discord.com/channels/111/222/333")).toEqual({ channelId: "222", messageId: "333" });
    expect(messageRef("https://discord.com/channels/@me/222/333")).toEqual({ channelId: "222", messageId: "333" });
    expect(messageRef("https://discord.com/channels/111/222")).toBeNull();
    expect(messageRef(undefined)).toBeNull();
  });
});

describe("janitorTargets", () => {
  test("closed sets: every menu and part message; an expired set waits for its Ask again edit", () => {
    const t = janitorTargets(records({
      closedSets: [
        { setId: "s1", channelId: "c1", closedAt: 0, reason: "closed", edited: true, messageIds: { "0": "m1", "1": "m2" }, partIds: ["p1", "m1"] },
        { setId: "s2", channelId: "c2", closedAt: 0, reason: "expired", edited: false, messageIds: { "0": "m3" } },
        { setId: "s3", channelId: "c3", closedAt: 0, reason: "expired", edited: true, messageIds: { "0": "m4" } },
        { setId: "s4", channelId: "c4", closedAt: 0, reason: "cancelled", messageIds: { "0": "m5" } },
      ],
    }));
    expect(t.map((x) => [x.kind, x.channelId, x.messageId, x.ref])).toEqual([
      ["ask", "c1", "m1", "s1"],
      ["ask", "c1", "m2", "s1"],
      ["ask", "c1", "p1", "s1"],
      ["ask", "c3", "m4", "s3"],
      ["ask", "c4", "m5", "s4"],
    ]);
  });
  test("a message of an open set, or one already done, is never a target", () => {
    const t = janitorTargets(records({
      closedSets: [{ setId: "s1", channelId: "c1", closedAt: 0, reason: "closed", messageIds: { "0": "m1", "1": "m2", "2": "m3" } }],
      openMessageIds: new Set(["m1"]),
      done: new Set(["m2"]),
    }));
    expect(t.map((x) => x.messageId)).toEqual(["m3"]);
  });
  test("approvals: only records with a message link whose approval is no longer pending", () => {
    const t = janitorTargets(records({
      posted: [
        { id: "aaaa2222", url: "https://discord.com/channels/9/101/201" },
        { id: "bbbb2222", url: "https://discord.com/channels/9/101/202" },
        { id: "cccc2222" },
      ],
      isPending: (id) => id === "bbbb2222",
    }));
    expect(t).toEqual([{ kind: "approval", channelId: "101", messageId: "201", ref: "aaaa2222" }]);
  });
  test("secret forms: listed forms that are no longer open", () => {
    const t = janitorTargets(records({
      secretForms: [{ channelId: "c1", messageId: "f1" }, { channelId: "c1", messageId: "f2" }],
      liveForms: new Set(["f2"]),
    }));
    expect(t).toEqual([{ kind: "secret-form", channelId: "c1", messageId: "f1", ref: "f1" }]);
  });
});

type Fake = { content: string; components: unknown[] };
function fakeIo(msgs: Record<string, Fake | "gone" | null | "throw">, editOk = true) {
  const edits: { id: string; content: string; components: unknown[] }[] = [];
  return {
    edits,
    io: {
      fetch: async (t: JanitorTarget) => {
        const m = msgs[t.messageId];
        if (m === "throw") throw new Error("boom");
        return m === undefined ? null : m;
      },
      edit: async (t: JanitorTarget, content: string, components: unknown[]) => {
        edits.push({ id: t.messageId, content, components });
        return editOk;
      },
    },
  };
}
const target = (messageId: string, kind: JanitorTarget["kind"] = "ask"): JanitorTarget => ({ kind, channelId: "c", messageId, ref: "r" });

describe("sweepButtons", () => {
  test("strips stale buttons and adds the kind's line once", async () => {
    const f = fakeIo({
      m1: { content: "Q?", components: [row(btn("ask:s:0:1"))] },
      a1: { content: `Approve?\n${JANITOR_LINES.approval}`, components: [row(btn("approve:aaaa2222"))] },
    });
    const r = await sweepButtons([target("m1"), target("a1", "approval")], f.io);
    expect(f.edits).toEqual([
      { id: "m1", content: `Q?\n${JANITOR_LINES.ask}`, components: [] },
      { id: "a1", content: `Approve?\n${JANITOR_LINES.approval}`, components: [] },
    ]);
    expect(r.stripped.map((t) => t.messageId)).toEqual(["m1", "a1"]);
    expect(r.done).toEqual(["m1", "a1"]);
  });
  test("a withdrawn approval keeps its reason when the janitor removes the buttons", async () => {
    const targets = janitorTargets({ closedSets: [], openMessageIds: new Set(), isPending: () => false, secretForms: [], liveForms: new Set(), done: new Set(),
      posted: [{ id: "aaaa2222", url: "https://discord.com/channels/1/2/3", line: "-# ⌛ Closed by the bot: over." }] });
    const f = fakeIo({ 3: { content: "Approve?", components: [row(btn("approve:aaaa2222"))] } });
    await sweepButtons(targets, f.io);
    expect(f.edits).toEqual([{ id: "3", content: "Approve?\n-# ⌛ Closed by the bot: over.", components: [] }]);
  });
  test("clean and deleted messages are done without an edit; failures are retried later and never stop the run", async () => {
    const f = fakeIo({ clean: { content: "x", components: [] }, gone: "gone", flaky: null, bad: "throw", last: { content: "y", components: [row(btn("deny:x"))] } });
    const r = await sweepButtons(["clean", "gone", "flaky", "bad", "last"].map((id) => target(id)), f.io);
    expect(f.edits.map((e) => e.id)).toEqual(["last"]);
    expect(r).toMatchObject({ checked: 5, gone: 1, failed: 2, done: ["clean", "gone", "last"] });
  });
  test("a failed edit is not done", async () => {
    const f = fakeIo({ m1: { content: "Q", components: [row(btn("ask:s:0:1"))] } }, false);
    const r = await sweepButtons([target("m1")], f.io);
    expect(r).toMatchObject({ failed: 1, done: [], stripped: [] });
  });
  test("stillStale false (re-opened since the targets were built) skips the edit and keeps it for the next pass", async () => {
    const f = fakeIo({ m1: { content: "Q", components: [row(btn("ask:s:0:1"))] } });
    const r = await sweepButtons([target("m1")], { ...f.io, stillStale: () => false });
    expect(f.edits).toEqual([]);
    expect(r.done).toEqual([]);
  });
  test("a 2000-character message keeps the line within the limit", async () => {
    const f = fakeIo({ m1: { content: "x".repeat(2000), components: [row(btn("ask:s:0:1"))] } });
    await sweepButtons([target("m1")], f.io);
    expect(f.edits[0]!.content.length).toBeLessThanOrEqual(2000);
    expect(f.edits[0]!.content.endsWith(JANITOR_LINES.ask)).toBe(true);
  });
});

describe("state file", () => {
  test("missing or broken file reads as empty; save keeps the newest ids, the tries, and mode 0600", () => {
    const f = fresh();
    expect(readJanitorState(f)).toEqual({ done: new Set(), tries: {} });
    writeFileSync(f, "{\"done\":");
    expect(readJanitorState(f).done.size).toBe(0);
    saveJanitorState(f, { done: new Set(Array.from({ length: JANITOR_DONE_CAP + 5 }, (_, i) => `id${i}`)), tries: { x: 2 } });
    const back = readJanitorState(f);
    expect(back.done.size).toBe(JANITOR_DONE_CAP);
    expect(back.done.has("id0")).toBe(false);
    expect(back.done.has(`id${JANITOR_DONE_CAP + 4}`)).toBe(true);
    expect(back.tries).toEqual({ x: 2 });
    expect(statSync(f).mode & 0o777).toBe(0o600);
  });
});

describe("runButtonJanitor", () => {
  test("a second pass fetches nothing already handled; a failure is counted and tried again", async () => {
    const file = fresh();
    const rec = (done: Set<string>) => records({ closedSets: [{ setId: "s1", channelId: "c1", closedAt: 0, reason: "closed", messageIds: { "0": "m1", "1": "m2" } }], done });
    const f = fakeIo({ m1: { content: "Q", components: [row(btn("ask:s1:0:1"))] }, m2: null });
    const first = await runButtonJanitor(file, rec, f.io);
    expect(first).toMatchObject({ checked: 2, failed: 1 });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ done: ["m1"], tries: { m2: 1 } });
    const second = await runButtonJanitor(file, rec, f.io);
    expect(second).toMatchObject({ checked: 1 }); // only m2 (failed before) is tried again
    expect(f.edits.map((e) => e.id)).toEqual(["m1"]);
    expect(JSON.parse(readFileSync(file, "utf8")).tries).toEqual({ m2: 2 });
  });
  test(`a message failing ${JANITOR_MAX_TRIES} passes is given up (done, logged once)`, async () => {
    const file = fresh();
    const rec = (done: Set<string>) => records({ posted: [{ id: "aaaa2222", url: "https://discord.com/channels/9/101/201" }], done });
    const logs: string[] = [];
    const f = fakeIo({});
    for (let i = 0; i < JANITOR_MAX_TRIES; i++) await runButtonJanitor(file, rec, f.io, (m) => logs.push(m));
    expect(readJanitorState(file)).toEqual({ done: new Set(["201"]), tries: {} });
    expect(logs.filter((l) => l.includes("given up")).length).toBe(1);
    expect(await runButtonJanitor(file, rec, f.io)).toBeNull();
  });
  test("nothing to check: no file write, null", async () => {
    const file = fresh();
    expect(await runButtonJanitor(file, (done) => records({ done }), fakeIo({}).io)).toBeNull();
    expect(() => readFileSync(file)).toThrow();
  });
});

describe("withLine", () => {
  test("adds the line once, on its own line", () => {
    expect(withLine("Q?", "-# x")).toBe("Q?\n-# x");
    expect(withLine("Q?\n-# x", "-# x")).toBe("Q?\n-# x");
  });
  test("a long message is cut before the line, never through an emoji", () => {
    const out = withLine(`${"a".repeat(1950)}${"🔐".repeat(40)}`, JANITOR_LINES.ask);
    expect(out.length).toBeLessThanOrEqual(2000);
    expect(out.endsWith(`\n${JANITOR_LINES.ask}`)).toBe(true);
    expect(out).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone high surrogate
  });
});

describe("goneOrRetry", () => {
  test("unknown channel/message is gone; missing access, archived thread and other errors retry", () => {
    expect(goneOrRetry({ code: 10003 })).toBe("gone");
    expect(goneOrRetry({ code: 10008 })).toBe("gone");
    for (const e of [{ code: 50001 }, { code: 50013 }, { code: 50083 }, { code: "ECONNRESET" }, new Error("x"), null]) expect(goneOrRetry(e)).toBeNull();
  });
});

describe("editReopening", () => {
  const archivedErr = Object.assign(new Error("Thread is archived"), { code: 50083 });
  test("a plain edit does not touch the thread", async () => {
    const calls: boolean[] = [];
    expect(await editReopening({ setArchived: async (v) => calls.push(v) }, async () => {})).toBe(true);
    expect(calls).toEqual([]);
  });
  test("archived thread: open, edit again, archive again", async () => {
    const calls: string[] = [];
    let n = 0;
    const ok = await editReopening({ setArchived: async (v) => calls.push(v ? "archive" : "open") }, async () => {
      calls.push("edit");
      if (n++ === 0) throw archivedErr;
    });
    expect(ok).toBe(true);
    expect(calls).toEqual(["edit", "open", "edit", "archive"]);
  });
  test("the thread is archived again only when this call opened it; other errors do not open it", async () => {
    const calls: string[] = [];
    const ok = await editReopening({ setArchived: async (v) => { calls.push(v ? "archive" : "open"); if (!v) throw new Error("locked"); } }, async () => { throw archivedErr; });
    expect(ok).toBe(false);
    expect(calls).toEqual(["open"]);
    const calls2: string[] = [];
    expect(await editReopening({ setArchived: async (v) => calls2.push(String(v)) }, async () => { throw Object.assign(new Error("no"), { code: 50013 }); })).toBe(false);
    expect(calls2).toEqual([]);
  });
  test("a channel that is no thread just reports the failure", async () => {
    expect(await editReopening({}, async () => { throw archivedErr; })).toBe(false);
  });
});

describe("review round 1 cases", () => {
  test("a set closed less than JANITOR_GRACE_MS ago is left to the flow that closed it", () => {
    const set = (closedAt: number) => ({ setId: "s1", channelId: "c1", closedAt, reason: "cancelled", messageIds: { "0": "m1" } });
    expect(janitorTargets(records({ closedSets: [set(NOW - JANITOR_GRACE_MS + 1000)] }))).toEqual([]);
    expect(janitorTargets(records({ closedSets: [set(NOW - JANITOR_GRACE_MS - 1000)] })).map((t) => t.messageId)).toEqual(["m1"]);
  });
  test("an expired menu that still has its answer buttons gets the Ask again row and the expired line", async () => {
    const [t] = janitorTargets(records({ closedSets: [{ setId: "s9", channelId: "c1", closedAt: 0, reason: "expired", edited: true, messageIds: { "0": "m1" } }] }));
    expect(t).toMatchObject({ messageId: "m1", expired: true });
    const f = fakeIo({ m1: { content: "Q?", components: [row(btn("ask:s9:0:1")), row(btn("askcancel:s9"))] } });
    await sweepButtons([t!], f.io);
    expect(f.edits[0]!.content).toBe(`Q?\n${EXPIRED_LINE}`);
    expect(f.edits[0]!.components).toEqual([{ type: 1, components: [{ type: 2, style: 2, custom_id: "askagain:s9", label: "Ask again", emoji: { name: "🔁" } }] }]);
  });
  test("an expired menu that already has Ask again plus a stale button keeps the one Ask again row", async () => {
    const f = fakeIo({ m1: { content: "Q?", components: [row(btn("askagain:s9"), btn("ask:s9:0:1"))] } });
    await sweepButtons([{ kind: "ask", channelId: "c", messageId: "m1", ref: "s9", expired: true }], f.io);
    expect(f.edits[0]!.components).toEqual([row(btn("askagain:s9"))]);
  });
  test("skipped by stillStale is counted", async () => {
    const f = fakeIo({ m1: { content: "Q", components: [row(btn("ask:s:0:1"))] } });
    const r = await sweepButtons([target("m1")], { ...f.io, stillStale: () => false });
    expect(r).toMatchObject({ skipped: 1, failed: 0, done: [] });
  });
  test("a fetched discord.js ActionRow is read through toJSON; mixed disabled and live rows", () => {
    // What a fetched message holds: discord.js builds ActionRow itself (its constructor is private in the typings).
    const fromApi = (data: unknown): unknown => Reflect.construct(ActionRow, [data]);
    const fetched = fromApi({ type: 1, components: [{ type: 2, style: 2, custom_id: "askdel:x", label: "Delete", emoji: { name: "🗑️" } }] });
    expect(strippedRows([fetched])).toBeNull();
    const live = fromApi({ type: 1, components: [{ type: 2, style: 1, custom_id: "ask:x:0:1", label: "1" }] });
    expect(strippedRows([row(btn("ask:x:0:2", true)), live])).toEqual([]);
    expect(strippedRows([fetched, live])).toEqual([{ type: 1, components: [{ type: 2, style: 2, custom_id: "askdel:x", label: "Delete", emoji: { name: "🗑️" } }] }]);
  });
  test("one message id listed by two records is checked once (first record wins)", () => {
    const t = janitorTargets(records({
      closedSets: [{ setId: "s1", channelId: "101", closedAt: 0, reason: "closed", messageIds: { "0": "201" } }],
      posted: [{ id: "aaaa2222", url: "https://discord.com/channels/9/101/201" }],
      secretForms: [{ channelId: "101", messageId: "201" }],
    }));
    expect(t).toEqual([{ kind: "ask", channelId: "101", messageId: "201", ref: "s1" }]);
  });
});

describe("review round 2 cases", () => {
  test("a message changed between the first read and the edit (receipt, Approve outcome) is left for the next pass", async () => {
    let reads = 0;
    const edits: string[] = [];
    const r = await sweepButtons([target("f1", "secret-form")], {
      fetch: async () => (reads++ === 0 ? { content: "🔐 Secret needed", components: [row(link("https://rig/secret-drop/x"))] } : { content: "🔐 Received x", components: [] }),
      edit: async (t) => (edits.push(t.messageId), true),
    });
    expect(edits).toEqual([]);
    expect(r).toMatchObject({ skipped: 1, failed: 0, done: [] });
  });
  test("same object patched in place by a client cache between the reads is still seen as changed", async () => {
    const msg = { content: "Approve?", components: [row(btn("approve:aaaa2222"))] as unknown[] };
    let reads = 0;
    const edits: string[] = [];
    const r = await sweepButtons([target("a1", "approval")], {
      fetch: async () => {
        if (reads++ === 1) Object.assign(msg, { content: "Approve?\n✅ Approved", components: [] });
        return msg;
      },
      edit: async (t) => (edits.push(t.messageId), true),
    });
    expect(edits).toEqual([]);
    expect(r.skipped).toBe(1);
  });
  test("try counts are dropped on a pass with no targets too", async () => {
    const file = fresh();
    saveJanitorState(file, { done: new Set(), tries: { old: 3 } });
    expect(await runButtonJanitor(file, (done) => records({ done }), fakeIo({}).io)).toBeNull();
    expect(readJanitorState(file).tries).toEqual({});
  });
  test("try counts of messages that are no target any more are dropped", async () => {
    const file = fresh();
    saveJanitorState(file, { done: new Set(), tries: { old: 3 } });
    const f = fakeIo({ "201": { content: "x", components: [] } });
    await runButtonJanitor(file, (done) => records({ posted: [{ id: "aaaa2222", url: "https://discord.com/channels/9/101/201" }], done }), f.io);
    expect(readJanitorState(file)).toEqual({ done: new Set(["201"]), tries: {} });
  });
});

describe("AskStore.close (POST /asks/close) feeds the janitor", () => {
  test("a set closed by request is listed by closedSets with its menu ids, so the sweep strips its buttons", () => {
    const store = new AskStore();
    const set = store.create("c1", [{ id: "q1", question: "Pick?", options: ["A", "B"], multi: false }]);
    store.recordMessage(set.setId, 0, "menu-1");
    store.recordPart(set.setId, "part-1");
    expect(store.close([set.setId], "closed")).toEqual([set.setId]);
    const closed = store.closedSets().find((c) => c.setId === set.setId);
    expect(closed?.reason).toBe("closed");
    const t = janitorTargets(records({ closedSets: store.closedSets() }));
    expect(t.filter((x) => x.ref === set.setId).map((x) => x.messageId)).toEqual(["menu-1", "part-1"]);
  });
});

describe("stack-job button janitor and stripButtonById (ux-audit-c-20261214)", () => {
  test("stripButtonById removes only the matching custom_id and drops empty rows", () => {
    const rows = [row(btn("sb:ch-1"), btn("ps:rig:wB:p47G")), row(btn("ps:rig:wB:p99"))];
    const next = stripButtonById(rows, "ps:rig:wB:p47G");
    expect(next).toEqual([row(btn("sb:ch-1")), row(btn("ps:rig:wB:p99"))]);
    const single = stripButtonById([row(btn("ps:rig:wB:p47G"))], "ps:rig:wB:p47G");
    expect(single).toEqual([]);
    expect(stripButtonById(rows, "ps:rig:missing")).toBeNull();
    expect(stripButtonById(rows, "")).toBeNull();
  });

  test("janitorTargets and runButtonJanitor strip ended stack-job Stop buttons and skip live ones", async () => {
    const file = fresh();
    const stackJobs = [
      { channelId: "th-1", messageId: "sj-dead", machine: "rig" as const, paneId: "wB:p47G", createdAt: 1000 },
      { channelId: "th-1", messageId: "sj-live", machine: "rig" as const, paneId: "wB:p999", createdAt: 1000 },
    ];
    const f = fakeIo({
      "sj-dead": { content: "📝 **Terminal job** (fm-spawn): demo", components: [row(btn("ps:rig:wB:p47G"))] },
      "sj-live": { content: "📝 **Terminal job** (fm-spawn): active", components: [row(btn("ps:rig:wB:p999"))] },
    });
    const logs: string[] = [];
    const res = await runButtonJanitor(
      file,
      (done) =>
        records({
          done,
          stackJobs,
          isStackJobLive: (j) => j.paneId === "wB:p999",
        }),
      f.io,
      (m) => logs.push(m),
    );
    expect(res?.stripped.map((x) => x.messageId)).toEqual(["sj-dead"]);
    expect(f.edits).toHaveLength(1);
    expect(f.edits[0]).toEqual({
      id: "sj-dead",
      content: `📝 **Terminal job** (fm-spawn): demo\n${JANITOR_LINES["stack-job"]}`,
      components: [],
    });
    expect(logs[0]).toContain("stack-job 1");
    expect(readJanitorState(file).done.has("sj-dead")).toBe(true);
    expect(readJanitorState(file).done.has("sj-live")).toBe(false);
  });

  test("janitorTargets fails safe (emits no stack-job targets) when isStackJobLive is omitted", () => {
    const stackJobs = [{ channelId: "th-1", messageId: "sj-1", machine: "rig" as const, paneId: "wB:p47G", createdAt: 1000 }];
    expect(janitorTargets(records({ stackJobs }))).toEqual([]);
  });
});
