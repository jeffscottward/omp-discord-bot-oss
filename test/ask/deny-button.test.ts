// Card deny-button (owner 2026-11-08): "Whenever you don't want me to approve something and you're asking me to hit
// the deny, make a deny button that is also green and shows the deny flag in the button text".
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionRowBuilder, type ButtonBuilder, ButtonStyle, MessageFlags } from "discord.js";
import { answersText, AskStore, DENY_OPTION, denyIndex, extractAsk, type AskQuestion } from "../../src/ask/ask.ts";
import { askRows, hasLiveButtons, isDenyPick, pickedLine } from "../../src/ask/askrows.ts";
import { approvalButtons, Approvals, DENIED_LINE } from "../../src/ask/approvals.ts";
import { deniedContent, handleDenyPress } from "../../src/ask/denybutton.ts";
import { createEntry, readReceipt } from "../../gate/queue.ts";

const ask = (q: object) => extractAsk("Text\n```ask\n" + JSON.stringify({ questions: [{ id: "a", question: "Merge it?", ...q }] }) + "\n```").questions![0]!;
const flat = (rows: ActionRowBuilder<ButtonBuilder>[]) => rows.map((r) => r.toJSON().components as { custom_id: string; label: string; style: number; disabled?: boolean }[]);

describe("approval questions get a Deny option", () => {
  test("added before ✏️ Other when the block leaves it out; recommended index kept", () => {
    const q = ask({ options: ["Approve", "Wait a day"], recommended: 1 });
    expect(q.options).toEqual(["Approve", "Wait a day", DENY_OPTION, "✏️ Other (type or dictate a reply)"]);
    expect(q.approval).toBe(true);
    expect(q.recommended).toBe(1);
    expect(denyIndex(q)).toBe(2);
  });
  test("an existing Deny/Reject option is used, not duplicated", () => {
    const q = ask({ options: ["Approve", "Reject"] });
    expect(q.options).toEqual(["Approve", "Reject", "✏️ Other (type or dictate a reply)"]);
    expect(denyIndex(q)).toBe(1);
  });
  test('"recommended": "deny", "advise": "deny" and a "(Recommended)" tag all point at Deny', () => {
    expect(ask({ options: ["Approve"], recommended: "deny" }).recommended).toBe(1);
    expect(ask({ options: ["Approve", "Deny"], advise: "deny" }).recommended).toBe(1);
    expect(ask({ options: ["Approve", "Deny (Recommended)"] }).recommended).toBe(1);
    expect(ask({ options: ["Ship", "Hold"], approval: true, recommended: "deny" }).recommended).toBe(2);
  });
  test("ordinary and multi-select questions get no Deny", () => {
    const q = ask({ options: ["A", "Decline the offer"] });
    expect(q.approval).toBeUndefined();
    expect(q.options).not.toContain(DENY_OPTION);
    expect(denyIndex(q)).toBe(-1);
    expect(ask({ options: ["Approve", "B"], multi: true }).options).not.toContain(DENY_OPTION);
  });
  test("a full 25-option approval question makes room for Deny", () => {
    const opts = ["Approve", ...Array.from({ length: 24 }, (_, k) => `o${k}`)];
    const q = ask({ options: opts, recommended: 3 });
    expect(q.options).toHaveLength(25);
    expect(q.options.at(-2)).toBe(DENY_OPTION);
    expect(q.options.at(-1)).toMatch(/^✏️ Other/);
    expect(q.recommended).toBe(3);
  });
});

describe("Deny button rendering", () => {
  const base: AskQuestion = { id: "a", question: "Merge it?", options: ["Approve", DENY_OPTION, "✏️ Other (type or dictate a reply)"], multi: false, approval: true };
  test("normal: a red '⛔ Deny' button; Approve unchanged; Cancel on its own row", () => {
    const rows = flat(askRows("s1", 0, { ...base, recommended: 0 }));
    expect(rows).toHaveLength(2);
    const [approve, deny, other] = rows[0]!;
    expect(approve).toMatchObject({ label: "1", style: ButtonStyle.Primary });
    expect(deny).toMatchObject({ custom_id: "ask:s1:0:1", label: "2 ⛔ Deny", style: ButtonStyle.Danger });
    expect(deny!.style).not.toBe(ButtonStyle.Success);
    expect(other).toMatchObject({ label: "3 ✏️" });
    expect(rows[1]).toEqual([expect.objectContaining({ custom_id: "askcancel:s1", label: "Cancel question", style: ButtonStyle.Danger })]);
  });
  test("deny advised: green 'Deny (Recommended)'", () => {
    const deny = flat(askRows("s1", 0, { ...base, recommended: 1 }))[0]![1]!;
    expect(deny).toMatchObject({ label: "2 ⛔ Deny (Recommended)", style: ButtonStyle.Success });
    expect(deny.label).toContain("Deny (Recommended)");
  });
  test("at most 5 buttons per row and Deny/Other always kept when options pass the button limit", () => {
    const options = [...Array.from({ length: 22 }, (_, k) => (k === 0 ? "Approve" : `o${k}`)), DENY_OPTION, "✏️ Other (type or dictate a reply)"];
    const rows = flat(askRows("s2", 0, { ...base, options, recommended: 22 }));
    expect(rows.every((r) => r.length <= 5)).toBe(true);
    expect(rows.length).toBeLessThanOrEqual(5);
    const all = rows.flat();
    expect(all).toHaveLength(21);
    expect(all.find((b) => b.custom_id === "ask:s2:0:22")).toMatchObject({ label: "23 ⛔ Deny (Recommended)", style: ButtonStyle.Success });
    expect(all.some((b) => b.custom_id === "ask:s2:0:other")).toBe(true);
    expect(rows.at(-1)).toEqual([expect.objectContaining({ custom_id: "askcancel:s2" })]);
  });
  test("disabled rows keep every button, all disabled", () => {
    const rows = askRows("s1", 0, base, new Set(), "", { disabled: true });
    expect(flat(rows).flat().every((b) => b.disabled === true)).toBe(true);
    expect(hasLiveButtons({ components: rows.map((r) => r.toJSON()) })).toBe(false);
    expect(hasLiveButtons({ components: askRows("s1", 0, base).map((r) => r.toJSON()) })).toBe(true);
    expect(hasLiveButtons({ components: [] })).toBe(false);
  });
  test("gate approvals: red Deny normally, green '⛔ Deny (Recommended)' when advised", () => {
    expect(approvalButtons("abc123")[1]).toEqual({ id: "deny:abc123", label: "⛔ Deny abc123", style: "danger" });
    expect(approvalButtons("abc123", true)[0]).toEqual({ id: "deny:abc123", label: "⛔ Deny (Recommended) · abc123", style: "success" });
  });
});

describe("Deny callback", () => {
  test("ask menu: the Deny pick answers the question with Deny, which goes back to the waiting run", () => {
    const dir = mkdtempSync(join(tmpdir(), "denyask-"));
    try {
      const s = new AskStore(dir, 1000);
      const q = ask({ options: ["Approve"], recommended: "deny" });
      const set = s.create("c1", [q], 1000);
      const d = denyIndex(q);
      expect(isDenyPick(q, [d])).toBe(true);
      expect(isDenyPick(q, [0])).toBe(false);
      expect(pickedLine(q, [d], "")).toBe("⛔ **Denied** (2) · nothing was approved.");
      expect(pickedLine(q, [0], "")).toBe("✅ **1**");
      const r = s.answer(AskStore.customId(set.setId, 0), [String(d)], 1001);
      if (typeof r === "string") throw new Error(`answer: ${r}`);
      expect(r.answers.a).toEqual([DENY_OPTION]);
      expect(answersText(r)).toContain("Merge it? → ⛔ Deny");
      expect(s.openSets(undefined, 1002)).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const press = (customId: string, content = "🔐 Approval request") => {
    const calls: { kind: string; arg: unknown }[] = [];
    const i = {
      customId,
      message: { content },
      reply: async (o: unknown) => void calls.push({ kind: "reply", arg: o }),
      update: async (o: unknown) => void calls.push({ kind: "update", arg: o }),
    };
    return { i, calls };
  };
  const row = (id: string, rec: boolean, disabled: boolean) => ({ id, rec, disabled });

  test("gate approval: Deny records a denied receipt, disables the buttons and shows the denial", async () => {
    const dir = mkdtempSync(join(tmpdir(), "denygate-"));
    try {
      const e = createEntry(dir, { command: "true", cwd: "/tmp", reason: "r", channelId: "c", sessionKey: "s", runId: "r" });
      const mgr = new Approvals({ queueDir: dir, log: () => {}, send: async () => {}, privateChannel: async () => null, herdr: () => ({ code: 1, out: "" }) });
      const deps = { allowed: true, deny: (id: string, by: string) => mgr.deny(id, by, "denied"), row, log: () => {} };
      const { i, calls } = press(`deny:${e.id}`, "🔐 Approval request\n⛔ **Recommended: Deny** — patch is gone");
      expect(await handleDenyPress(i, deps)).toBe("cancelled");
      expect(readReceipt(dir, e.id)).toMatchObject({ status: "denied", detail: "by the owner (⛔ Deny button)" });
      expect(calls).toEqual([{ kind: "update", arg: { content: `🔐 Approval request\n⛔ **Recommended: Deny** — patch is gone\n\n${DENIED_LINE}`, components: [{ id: e.id, rec: true, disabled: true }] } }]);
      // A second press: no longer pending; the denied message (disabled buttons) is left as it is.
      const again = press(`deny:${e.id}`);
      expect(await handleDenyPress(again.i, deps)).toBe("unknown");
      expect(again.calls.map((c) => c.kind)).toEqual(["reply"]);
      // Approve after Deny: nothing runs.
      expect(mgr.approveButton(e.id, "the owner")).not.toBe("started");
      expect(readReceipt(dir, e.id)?.status).toBe("denied");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("not allowed (another user, or not the bot's message): nothing is denied", async () => {
    let denied = 0;
    const { i, calls } = press("deny:abcd1234");
    expect(await handleDenyPress(i, { allowed: false, deny: () => (denied++, "cancelled"), row, log: () => {} })).toBe("not-owner");
    expect(denied).toBe(0);
    expect(calls).toEqual([{ kind: "reply", arg: { content: "Only the owner can deny.", flags: MessageFlags.Ephemeral } }]);
  });

  test("a running request is not denied and its message is left alone", async () => {
    const { i, calls } = press("deny:abcd1234");
    expect(await handleDenyPress(i, { allowed: true, deny: () => "running", row, log: () => {} })).toBe("running");
    expect(calls.map((c) => c.kind)).toEqual(["reply"]);
  });

  test("the denied line is added once, fits in 2000 characters and never lands inside a cut code block", () => {
    const long = "x".repeat(1990);
    expect(deniedContent(long).length).toBeLessThanOrEqual(2000);
    expect(deniedContent(deniedContent("a"))).toBe(`a\n\n${DENIED_LINE}`);
    const fenced = deniedContent("Command:\n```\n" + "y".repeat(2100));
    expect(fenced.length).toBeLessThanOrEqual(2000);
    expect(fenced.match(/```/g)).toHaveLength(2);
    expect(fenced.endsWith(`\`\`\`\n\n${DENIED_LINE}`)).toBe(true);
  });
});

describe("review cases", () => {
  test("Deny/Other keep their buttons wherever they sit in a long menu", () => {
    const options = [...Array.from({ length: 24 }, (_, k) => (k === 0 ? "Approve" : k === 19 ? "Reject" : `o${k}`)), "✏️ Other (type or dictate a reply)"];
    const q: AskQuestion = { id: "a", question: "Q?", options, multi: false, approval: true };
    const ids = askRows("s3", 0, q).flatMap((r) => (r.toJSON().components as { custom_id: string }[]).map((b) => b.custom_id));
    expect(ids).toContain("ask:s3:0:19");
    expect(ids).toContain("ask:s3:0:other");
    expect(ids.filter((x) => x.startsWith("ask:")).length).toBe(20);
  });
  test("a full approval question never loses Approve or the recommended option", () => {
    const last = ask({ options: [...Array.from({ length: 24 }, (_, k) => `o${k}`), "Approve"] });
    expect(last.options).toContain("Approve");
    expect(last.options).toHaveLength(25);
    expect(last.options.slice(-2)).toEqual([DENY_OPTION, "✏️ Other (type or dictate a reply)"]);
    const otherFirst = ask({ options: ["✏️ Other", ...Array.from({ length: 23 }, (_, k) => `o${k}`), "Approve"], recommended: 24 });
    expect(otherFirst.options).toContain("Approve");
    expect(otherFirst.options[otherFirst.recommended!]).toBe("Approve");
    expect(otherFirst.options.slice(0, 2)).toEqual([DENY_OPTION, "✏️ Other"]);
  });
  test("recommended at or after ✏️ Other shifts with the inserted Deny; descriptions stay aligned", () => {
    const q = ask({ options: [{ label: "Approve", description: "ship it" }, { label: "✏️ Other", description: "type" }, { label: "Later", description: "tomorrow" }], recommended: 2 });
    expect(q.options).toEqual(["Approve", DENY_OPTION, "✏️ Other", "Later"]);
    expect(q.descriptions).toEqual(["ship it", "", "type", "tomorrow"]);
    expect(q.recommended).toBe(3);
  });
  test("a set saved before this change (no approval field) keeps plain buttons", () => {
    const old: AskQuestion = { id: "a", question: "Q?", options: ["Approve", "Deny", "✏️ Other"], multi: false };
    expect(denyIndex(old)).toBe(-1);
    expect(isDenyPick(old, [1])).toBe(false);
    expect(flat(askRows("s4", 0, old))[0]!.map((b) => b.label)).toEqual(["1", "2", "3 ✏️"]);
  });
  test("only short labels count as Approve/Deny", () => {
    const choice = ask({ options: ["Approve PR #1 first", "Approve PR #2 first"] });
    expect(choice.approval).toBeUndefined();
    const custom = ask({ options: ["Approve", "Reject and rewrite it"] });
    expect(custom.options).toEqual(["Approve", "Reject and rewrite it", DENY_OPTION, "✏️ Other (type or dictate a reply)"]);
    expect(ask({ options: ["Approve", "No"] }).options).toEqual(["Approve", "No", "✏️ Other (type or dictate a reply)"]);
    expect(ask({ options: ["Approve `ww2rupw4`", "Wait"] }).approval).toBe(true);
  });
});

test("a full approval question keeps an option tagged (Recommended); errors name the right minimum", () => {
  const q = ask({ options: ["Approve", ...Array.from({ length: 23 }, (_, k) => `o${k}`), "Later (Recommended)"] });
  expect(q.options).toContain("Later");
  expect(q.options[q.recommended!]).toBe("Later");
  expect(extractAsk('```ask\n{"questions":[{"question":"Q?","options":[],"approval":true}]}\n```').error).toBe("question 1 needs text and at least 1 option");
  expect(extractAsk('```ask\n{"questions":[{"question":"Q?","options":["A"]}]}\n```').error).toBe("question 1 needs text and at least 2 options");
});
