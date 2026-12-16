import { describe, expect, test } from "bun:test";
import { buttonIds, inertButtons, systemNoteKind } from "../../src/channels/fmsystem.ts";

describe("systemNoteKind", () => {
  test.each([
    ["🧭 → stack: 💬 **discord** (keywords) · ✅ done · [open](<u>)", "route-note"],
    ["🧭 Overseer: `vertex-db` same wait in 5 beats", "overseer"],
    ["🔁 Notice in <#157>: 🎨 Redrawn → https://x", "notice"],
    ["📨 Answer from <#157>: Remove old separators? → https://x", "answer-note"],
    ["🧹 Not on Needs you: card mq-bookends: q is not a menu", "not-on-needs-you"],
    ["🧹 Missing from Needs you: card mq-bookends waits on you, but has no linked active menu, Approve button, or secret form.", "not-on-needs-you"],
    ["🧹 Idle channel cleanup: 5 channel(s) quiet over 24 h", "idle-cleanup"],
    ["↩️ Already answered: **Yes** for \"q\"", "already-answered"],
    ["→ 💬 discord · existing job `restart-flow` (owner pick): <#1>", "job-pick"],
    ["💬 discord: is this a follow-up to `fm-clean` (<#1>) or a new job?", "job-menu"],
    ["💬 discord (routed by judge discord 0.60 (keyword tie: a, b); also 🛠️ infra): is this a follow-up to `x` (<#1>) or a new job?", "job-menu"],
    ["❓ **Question 1 of 2**\nReact fix?", "question-part"],
  ])("%s", (t, k) => expect(systemNoteKind(t)).toBe(k));
  test.each([
    "plain answer",
    "🔔 alert",
    "📋 **Master queue**",
    "🎙️ from **x**: *hi*",
    "📁 FIRSTMATE archive",
    "🧹 Hidden from Needs you (already answered elsewhere): [Pick](<https://discord.com/channels/1/2/3>). Close this old menu.",
    "🧹 Hidden from Needs you (no active card): [Pick](<https://discord.com/channels/1/2/3>). Close this menu or link it to a card.",
  ])("not a note: %s", (t) => expect(systemNoteKind(t)).toBeNull());
});

describe("inertButtons / buttonIds", () => {
  const row = (...ids: (string | undefined)[]) => ({ type: 1, components: ids.map((id) => (id ? { type: 2, custom_id: id } : { type: 2, url: "https://x" })) });
  test("read-aloud, links and log views are inert; stop/approve are live", () => {
    expect(inertButtons(buttonIds([row("speak:1", undefined, "sb:1", "diag:1")]))).toBe(true);
    expect(inertButtons(buttonIds([row("speak:1", "stop:5")]))).toBe(false);
    expect(inertButtons(buttonIds([row("approve:x")]))).toBe(false);
  });
  test("an ask button is inert only when its set is closed", () => {
    expect(inertButtons(buttonIds([row("ask:a:0:0")]))).toBe(false);
    expect(inertButtons(buttonIds([row("ask:a:0:0")]), true)).toBe(true);
  });
});

describe("jobroute buttons (review finding 1)", () => {
  const row = { type: 1, components: [{ type: 2, custom_id: "jobroute:123:job" }] };
  test("live unless the caller says its route is gone", () => {
    expect(inertButtons(buttonIds([row]))).toBe(false);
    expect(inertButtons(buttonIds([row]), false, (id) => id.startsWith("jobroute:123"))).toBe(true);
  });
});

describe("status notes (owner 2026-11-15)", () => {
  test.each([
    ["━━━━━━━━━━━━━━━━━━━━\n🤖 **Bot restart**\n———\n⚠️ **Restart skipped:** x", "bot-restart"],
    ["📊 **AI usage** · <t:1:f>", "ai-usage"],
    ["⏰ **Reminder set** for 9:00", "reminder-set"],
    ["🩺 **Check** · <t:1:f>", "check"],
  ])("%s", (t, k) => expect(systemNoteKind(t)).toBe(k));
  test("open-question pointers stay (the bot deletes them when the set is answered)", () => expect(systemNoteKind("❓ Open question in <#1>: x → u")).toBeNull());
});

test("a reminder with a warning is not a note", () => expect(systemNoteKind("⏰ **Reminder set** for 9:00\n⚠️ It did not appear")).toBeNull());
