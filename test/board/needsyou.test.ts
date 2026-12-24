import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AskSetLite, type BoardChannel, type BoardMsg, type ChanInfo, type FmItem, isNeedsYouBoard, linkLabel, openMenus, NeedsYouBoard, needsYouEntries, needsYouGroup, needsYouRow, newlyNeeding, renderNeedsYou, snapshot } from "../../src/board/needsyou.ts";

const DASH = "https://dash.example/reports/firstmate/";
const NOW = 1_800_000_000_000;
const MSG = "https://discord.com/channels/1/2/3";
const items: FmItem[] = [
  { id: "w1", t: "Pick a domain", s: "waiting", action: "Do the step", q: MSG, cts: NOW - 3 * 3600_000 },
  { id: "o1", t: "Which model?", s: "open", action: "Do the step", q: "https://discord.com/channels/1/2/4", cts: NOW - 5 * 60_000 },
  // Owner 2026-10-25 (needs-you-action-gate): queued (📨 answered) and no-action cards are never listed.
  { id: "o2", t: "Owner bug report queued", s: "open", action: "Do the step", src: "https://discord.com/channels/1/2/6", cts: NOW, queued: 1 },
  { id: "w2", t: "FYI no action", s: "waiting", q: "https://discord.com/channels/1/2/7", cts: NOW },
  { id: "b1", t: "Login needed", s: "blocked", action: "Do the step", n: "🧾 Receipt blocked (x): login", src: "https://discord.com/channels/1/2/5", cts: NOW - 3 * 86400_000 },
  { id: "b2", t: "Blocked on another card", s: "blocked", action: "Do the step", cts: NOW },
  { id: "tr", t: "Sell 100 XYZ acct 1234", area: "trading", s: "waiting", action: "Do the step", q: "https://discord.com/channels/1/2/8", cts: NOW },
  { id: "nolink", t: "No link", s: "waiting", action: "Do the step", q: "https://github.com/x/pull/1" },
  { id: "d", t: "Done", s: "done", q: MSG },
];

describe("renderNeedsYou", () => {
  const text = renderNeedsYou(items, NOW, DASH);
  test("groups in order with counts", () => {
    expect(isNeedsYouBoard(text)).toBe(true);
    const w = text.indexOf("Waiting on you** (3)");
    const o = text.indexOf("Open questions** (1)");
    const b = text.indexOf("Blocked on you** (2)");
    expect(w).toBeGreaterThan(0);
    expect(o).toBeGreaterThan(w);
    expect(b).toBeGreaterThan(o);
    expect(text).not.toContain("Done");
    expect(text).toContain("Blocked on another card"); // it names an owner step and no blocker card
  });
  test("rows link the Discord message, else the dashboard card", () => {
    expect(text).toContain(`🏃 Pick a domain · 3h\n👉 1. Do the step\n🔗 [Open](<${MSG}>)`);
    expect(text).toContain("🏃 Which model? · 5m");
    expect(text).toContain("🔗 [Open](<https://discord.com/channels/1/2/5>)");
    // Card needsyou-catch-all-questions (owner 2026-12-23): a step without a menu is a row too; it opens the dashboard card.
    expect(text).toContain(`🏃 No link\n👉 1. Do the step\n🔗 [Open](<${DASH}?item=nolink>)`);
    expect(text).not.toContain("Owner bug report queued");
    expect(text).not.toContain("FYI no action");
    expect(text).not.toContain("📨");
  });
  test("trading cards show only a link, no title or account data", () => {
    expect(text).toContain(`💹 tr · 0m\n👉 1. Open the card and do the step it names.\n🔗 [Open](<https://discord.com/channels/1/2/8>)`);
    expect(text).not.toContain("XYZ");
    expect(text).not.toContain("1234");
  });
  test("empty state", () => {
    const e = renderNeedsYou([{ id: "d", s: "done" }], NOW, DASH);
    expect(e).toContain("✅ Nothing needs you right now.");
    expect(e).toContain(`${DASH}?tab=needs`);
  });
  test("stays under the Discord limit", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: `x${i}`, t: "A fairly long card title that keeps going on", s: "waiting", action: "Do the step", q: MSG }));
    const t = renderNeedsYou(many, NOW, DASH);
    expect(t.length).toBeLessThanOrEqual(2000);
    expect(t).toMatch(/➕ \d+ more on the dashboard/);
  });
});

test("groups and new-card detection", () => {
  expect(needsYouGroup(items[3]!)).toBeNull();
  const prev = snapshot(items);
  expect(newlyNeeding(items, prev)).toEqual([]);
  const next = items.map((i) => (i.id === "d" ? { ...i, s: "open", action: "Do the step", q: MSG } : i));
  expect(newlyNeeding(next, prev).map((i) => i.id)).toEqual(["d"]);
  // blocked never alerts on its own
  expect(newlyNeeding([{ id: "z", s: "blocked", action: "Do the step", q: MSG }], {})).toEqual([]);
});

/** Fake channel: list is newest-first, like Discord. */
function fakeChannel(botId: string) {
  const list: BoardMsg[] = [];
  let n = 0;
  const mk = (content: string, author = botId): BoardMsg => {
    const m: BoardMsg = {
      id: String(++n),
      content,
      author: { id: author },
      edit: async (o) => void (m.content = o.content),
      delete: async () => void (list.includes(m) && list.splice(list.indexOf(m), 1)),
    };
    return m;
  };
  const ch: BoardChannel = {
    send: async (o) => {
      const m = mk(o.content);
      list.unshift(m);
      return m;
    },
    messages: { fetch: async () => new Map(list.map((m) => [m.id, m])) },
  };
  const post = (content: string, author: string) => list.unshift(mk(content, author));
  return { ch, list, post };
}

describe("NeedsYouBoard keep-last", () => {
  test("posts once, edits in place, moves below new messages, cleans old boards, alerts new cards", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ny-"));
    const file = join(dir, "items.json");
    const write = (its: FmItem[]) => writeFileSync(file, JSON.stringify({ items: its }));
    write(items);
    const f = fakeChannel("bot");
    // A stale board from before a restart, plus an older duplicate.
    f.post("✍️ **Needs you** old", "bot");
    f.post("✍️ **Needs you** older", "bot");
    const b = new NeedsYouBoard({ getChannel: async () => f.ch, botId: () => "bot", itemsFile: file, stateFile: join(dir, "s.json"), dash: DASH, log: () => {}, now: () => NOW });
    await b.refresh();
    expect(f.list.filter((m) => isNeedsYouBoard(m.content)).length).toBe(1);
    expect(f.list[0]!.content).toContain("Pick a domain");

    // Owner writes below: board moves back to the bottom, still one board.
    f.post("hi", "owner");
    await b.refresh(true);
    expect(isNeedsYouBoard(f.list[0]!.content)).toBe(true);
    expect(f.list.filter((m) => isNeedsYouBoard(m.content)).length).toBe(1);

    // Card change while last: edited in place (same id).
    const id = f.list[0]!.id;
    write(items.map((i) => (i.id === "d" ? { ...i, s: "waiting", action: "Do the step", q: MSG, t: "New ask" } : i)));
    await b.refresh();
    expect(f.list.some((m) => m.content.startsWith("🔔 Needs you:") && m.content.includes("New ask"))).toBe(true);
    expect(isNeedsYouBoard(f.list[0]!.content)).toBe(true);
    expect(f.list[0]!.id).not.toBe(id); // alert went above, so the board was re-posted below it
    expect(f.list.filter((m) => isNeedsYouBoard(m.content)).length).toBe(1);

    const id2 = f.list[0]!.id;
    write([]);
    await b.refresh();
    expect(f.list[0]!.id).toBe(id2);
    expect(f.list[0]!.content).toContain("✅ Nothing needs you right now.");
  });
});

test("labels never break masked links (owner 2026-10-22)", () => {
  const long = "Example Org OS: build email unsubscribe + suppression (checklist item 18) for the [new] flow";
  for (const raw of [long, "Fix `x` and *y* <z>", "See https://x.com/a and example.com/b", "a|b~c_d\\e"]) {
    const l = linkLabel(raw);
    expect(l).not.toMatch(/[[\]()<>`*_~|\\]/);
    expect(l).not.toMatch(/https?:|\.com/);
  }
  expect(linkLabel(long).length).toBeLessThanOrEqual(70);
  expect(linkLabel("See example.com/b now")).toBe("See example now");
  const row = needsYouRow({ id: "a", s: "blocked", action: "Do the step", t: long, src: "https://discord.com/channels/1/2" } as FmItem, "⛔", 0, "https://d/");
  expect(row).toContain("(<https://d/?item=a>)");
});

describe("open menus (owner 2026-10-22)", () => {
  const { openMenus, renderNeedsYou: render } = require("../../src/board/needsyou.ts");
  const sets = [
    { setId: "a", channelId: "1", questions: [{ id: "x", question: "What next for the [TV]?" }, { id: "y", question: "Done" }], answers: { y: ["ok"] }, createdAt: 1000, messageIds: { "0": "11", "1": "12" } },
    { setId: "b", channelId: "2", questions: [{ id: "z", question: "Buy 10 AAPL?" }], createdAt: 2000, messageIds: { "0": "21" } },
    { setId: "c", channelId: "3", questions: [{ id: "z", question: "archived" }], createdAt: 3000, messageIds: { "0": "31" } },
    { setId: "d", channelId: "4", questions: [{ id: "z", question: "deleted" }], createdAt: 4000, messageIds: { "0": "41" } },
    { setId: "e", channelId: "1", questions: [{ id: "z", question: "linked" }], createdAt: 5000, messageIds: { "0": "51" } },
  ];
  const chans = new Map<string, unknown>([
    ["1", { name: "📺-tv-setup", archived: false, trading: false }],
    ["2", { name: "💹-copytrade-triage", archived: false, trading: true }],
    ["3", { name: "old", archived: true, trading: false }],
    ["4", null],
  ]);
  // The linking card is itself a Needs-you row, so its menu shows once, as the card (card open-question-needsyou).
  const items = [{ id: "c1", s: "waiting", action: "Pick one", q: "https://discord.com/channels/9/1/51" }, { id: "tv-setup", s: "partial" }];
  test("filters, newest first, trading hides text", () => {
    const rows = openMenus(sets, items, chans, "9");
    expect(rows.map((r: { label: string }) => r.label)).toEqual(["Question from another channel", "archived", "Trading question: copytrade-triage", "What next for the TV?"]);
    expect(rows[1].link).toBe(""); // archived channel: the bot posts the menu again
    expect(rows[3].link).toBe("https://discord.com/channels/9/1/11");
    const text = render([], 10_000, "", 1900, rows);
    expect(text).toContain("❓ **Open menus** (4)");
    expect(text).not.toContain("AAPL");
  });
  test("trading card rows carry the id", () => {
    const text = render([{ id: "mwb-push-redeploy", s: "waiting", action: "Do the step", q: MSG, area: "trading", t: "Sell 5 AAPL" }], 10_000, "");
    expect(text).toContain("💹 mwb-push-redeploy");
    expect(text).not.toContain("AAPL");
  });
});

test("no empty group header when the board is full", () => {
  const menus = Array.from({ length: 30 }, (_, i) => ({ key: `k${i}`, label: `Menu question number ${i}`, link: `https://discord.com/channels/1/2/${1000 + i}`, createdAt: 0 }));
  const text = renderNeedsYou([{ id: "x", s: "blocked", action: "Do the step", q: "https://discord.com/channels/1/2/3", t: "Blocked thing" }], 1, "https://d/", 1900, menus);
  expect(text).not.toContain("Blocked on you");
  expect(text).toContain("more on the dashboard");
  expect(text.length).toBeLessThanOrEqual(2000);
});

test("dismissed menus stay off the board (owner 2026-10-22)", () => {
  const sets = [{ setId: "s", channelId: "c", questions: [{ id: "a", question: "Q?" }], createdAt: 1, messageIds: { "0": "m1" } }];
  const chans = new Map([["c", { name: "job-x", archived: false, trading: false }]]);
  const cards = [{ id: "job-x", s: "partial" }];
  expect(openMenus(sets, cards, chans, "g").length).toBe(1);
  expect(openMenus(sets, cards, chans, "g", new Set(["m1"])).length).toBe(0);
});

test("link labels are plain text: no emoji or middle dot inside [..] (owner 2026-10-23)", () => {
  expect(linkLabel("🐘 Example Org · PlanetScale ✅")).toBe("Example Org - PlanetScale");
  const row = needsYouRow({ id: "mwb-push-redeploy", s: "blocked", action: "Do the step", area: "Trading", t: "buy 10 x" } as FmItem, "⛔", 0, "https://d/");
  expect(row).toContain("🏃 💹 mwb-push-redeploy");
  expect(/\[[^\]]*\p{Extended_Pictographic}[^\]]*\]\(/u.test(row)).toBe(false);
});

describe("needs-you alerts are removed once seen (owner 2026-10-23)", () => {
  const setup = () => {
    const dir = mkdtempSync(join(tmpdir(), "nya-"));
    const file = join(dir, "items.json");
    const write = (its: FmItem[]) => writeFileSync(file, JSON.stringify({ items: its }));
    write([]);
    const f = fakeChannel("bot");
    let now = NOW;
    const b = new NeedsYouBoard({ getChannel: async () => f.ch, botId: () => "bot", ownerId: "owner", itemsFile: file, stateFile: join(dir, "s.json"), dash: DASH, log: () => {}, now: () => now });
    const alerts = () => f.list.filter((m) => m.content.startsWith("🔔 "));
    return { f, b, write, alerts, tick: (ms: number) => void (now += ms) };
  };
  const ask: FmItem = { id: "n", t: "New ask", s: "waiting", action: "Do the step", q: MSG };
  test("old untracked alerts are deleted; a new alert stays until 30 min pass", async () => {
    const t = setup();
    t.f.post("🔔 Needs you: legacy", "bot");
    await t.b.refresh();
    expect(t.alerts().length).toBe(0);
    t.write([ask]);
    await t.b.refresh();
    expect(t.alerts().length).toBe(1);
    t.tick(10 * 60_000); await t.b.refresh();
    expect(t.alerts().length).toBe(1);
    t.tick(21 * 60_000); await t.b.refresh();
    expect(t.alerts().length).toBe(0);
  });
  test("owner message or reaction after the alert marks it seen", async () => {
    const t = setup();
    await t.b.refresh(); t.write([ask]); await t.b.refresh();
    t.tick(1000); t.b.onMessage({ content: "ok", author: { id: "someone-else" } }); await t.b.refresh();
    expect(t.alerts().length).toBe(1);
    t.b.onMessage({ content: "ok", author: { id: "owner" } }); await t.b.refresh();
    expect(t.alerts().length).toBe(0);
    t.write([ask, { ...ask, id: "n2" }]); t.tick(1000); await t.b.refresh();
    expect(t.alerts().length).toBe(1);
    t.tick(1000); t.b.onReaction("owner"); await t.b.refresh();
    expect(t.alerts().length).toBe(0);
  });
  test("answering the card (it leaves the group) removes its alert", async () => {
    const t = setup();
    await t.b.refresh(); t.write([ask]); await t.b.refresh();
    t.write([{ ...ask, s: "partial", queued: 1 }]); await t.b.refresh();
    expect(t.alerts().length).toBe(0);
    expect(t.f.list.filter((m) => isNeedsYouBoard(m.content)).length).toBe(1);
  });
});

import { isTradingCard } from "../../src/board/needsyou.ts";
import { cardRows as cardRowsT } from "../../src/board/masterqueue.ts";
test("trading cards: area trading, 'Trading: …' or stack trading hide the title", () => {
  expect(isTradingCard({ area: "trading" })).toBe(true);
  expect(isTradingCard({ area: "Trading: options" })).toBe(true);
  expect(isTradingCard({ area: "tools", stack: "trading" })).toBe(true);
  expect(isTradingCard({ area: "trading-cards game" })).toBe(false);
  expect(isTradingCard({})).toBe(false);
  const rows = cardRowsT([{ id: "x", t: "SECRET 100 shares", area: "Trading: options", s: "running", job: "wB:p1" }], new Map(), 1_800_000_000_000, "https://d/");
  expect(rows[0]!.title).toBe("x");
  expect(cardRowsT([{ id: "y", t: "SOXX call spread plan", area: "trading", s: "running", job: "wB:p1" }], new Map(), 1_800_000_000_000, "https://d/")[0]!.title).toBe("SOXX call spread plan");
});

describe("needs-you action gate (owner 2026-10-25, card needs-you-action-gate)", () => {
  const { actionSteps, actionBlock, hasOwnerAction, STEP_MAX } = require("../../src/board/needsyou.ts");
  test("admission: action required, queued excluded", () => {
    expect(needsYouGroup({ id: "a", s: "waiting", q: MSG } as FmItem)).toBe(null);
    expect(needsYouGroup({ id: "a", s: "waiting", q: MSG, action: "  " } as FmItem)).toBe(null);
    expect(needsYouGroup({ id: "a", s: "open", q: MSG, action: "Pick", queued: 1 } as FmItem)).toBe(null);
    expect(needsYouGroup({ id: "a", s: "partial", action: "Pick" } as FmItem)).toBe(null);
    expect(needsYouGroup({ id: "a", s: "waiting", q: MSG, action: "Tap Approve" } as FmItem)).toBe("waiting");
    expect(hasOwnerAction({ action: "x", queued: "1792847920186" })).toBe(false);
  });
  test("the owner's own queued bug report (pw64 case) is not listed", () => {
    const t = renderNeedsYou([{ id: "pw64-hd-fueltank-bleed", t: "Fuel tank bleed", s: "partial", queued: "1", src: MSG, action: "x" } as FmItem], NOW, DASH);
    expect(t).toContain("Nothing needs you");
  });
  test("steps: semicolons, numbered lists, sentences with numbers, code", () => {
    expect(actionSteps("Tap Approve; Enter code")).toEqual(["Tap Approve", "Enter code"]);
    expect(actionSteps("1. Open menu 2. Pick B 3. Wait")).toEqual(["Open menu", "Pick B", "Wait"]);
    expect(actionSteps("Approve the PR by Oct 3. Then merge it")).toEqual(["Approve the PR by Oct 3. Then merge it"]);
    expect(actionSteps("Run `a; b` in shell")).toEqual(["Run `a; b` in shell"]);
    expect(actionSteps("a\n- b")).toEqual(["a", "b"]);
    expect(actionSteps("x".repeat(2000))[0]!.length).toBe(STEP_MAX);
  });
  test("block shape: bars, YOUR ACTION, numbered steps, link; long action keeps the link", () => {
    const b = actionBlock("T", ["a", "b"], MSG);
    expect(b).toBe(`🏃 T\n👉 1. a 2. b\n🔗 [Open](<${MSG}>)`);
    const row = needsYouRow({ id: "l", t: "L", s: "waiting", q: MSG, action: "y".repeat(5000) } as FmItem, "✍️", NOW, DASH);
    expect(row.length).toBeLessThan(500);
    expect(row).toContain("🔗 [Open]");
  });
});

import { actionBlock as _ab } from "../../src/board/needsyou";
import { it as _it, expect as _ex } from "bun:test";
_it("menu rows have no 👉 step line (owner 2026-10-25, msg 1450000000251658240)", () => {
  const b = _ab("Q", [], "https://discord.com/channels/1/2/3");
  _ex(b).not.toContain("👉");
  _ex(b).toBe("🏃 Q\n🔗 [Open](<https://discord.com/channels/1/2/3>)");
});

// Card blocked-question-surfacing (owner 2026-11-05): an owner-blocked card without an action still reaches Needs you
// with a direct link to its question message.
import { needsYouGroup as _nyg, needsYouEntries as _nye, needsYouRow as _nyr } from "../../src/board/needsyou.ts";
import { test as _t, expect as _e } from "bun:test";
_t("blocked card with q and no action is listed with a direct Answer link", () => {
  const q = "https://discord.com/channels/1/2/3";
  const it = { id: "bqs", t: "Blocked on owner menu", s: "blocked", q, cts: 1 } as never;
  _e(_nyg(it)).toBe("blocked");
  _e(_nye([it], []).some((e) => e.kind === "card" && e.item.id === "bqs")).toBe(true);
  const row = _nyr(it, "⛔", 2, "https://dash");
  _e(row).toContain(q);
  _e(row).not.toContain("?item=");
  _e(_nyg({ ...(it as object), queued: "1" } as never)).toBe(null);
  _e(_nyg({ id: "x", t: "x", s: "blocked", src: "https://discord.com/channels/1/2" } as never)).toBe(null);
});

describe("no dead links (owner 2026-11-07, card needsyou-no-dead-links)", () => {
  test("an action that only points at a menu is no row without that menu, even with an alert src", async () => {
    const { needsYouEntries } = await import("../../src/board/needsyou.ts");
    const stale: FmItem = { id: "bridge", t: "Bridge redaction", s: "waiting", action: "Answer the open question menu (link)", src: "https://discord.com/channels/1/2/99" };
    expect(needsYouGroup(stale)).toBeNull();
    expect(needsYouGroup({ ...stale, s: "open" })).toBeNull();
    expect(needsYouEntries([stale], [])).toEqual([]);
    expect(renderNeedsYou([stale], NOW, DASH)).not.toContain("Bridge redaction");
  });
  test("a blocked card whose src is an alert/progress post is not listed; a blocked receipt src is", () => {
    const alert: FmItem = { id: "b", s: "blocked", action: "Read the linked message and reply", src: "https://discord.com/channels/1/2/99", n: "working on MR !73" };
    expect(needsYouGroup(alert)).toBeNull();
    expect(needsYouGroup({ ...alert, n: "🧾 Receipt blocked (11-07): needs owner pick" })).toBe("blocked");
    expect(needsYouGroup({ ...alert, n: "🧾 Receipt blocked (11-07): x", blockedBy: ["ext:gitlab"] })).toBeNull();
  });
  test("stale action after the answer: running card is never listed", () => {
    expect(needsYouGroup({ id: "r", s: "running", action: "Answer the open question menu", q: MSG })).toBeNull();
  });
  test("each row names its step in at most 6 words", async () => {
    const { needsYouEntries, shortStep } = await import("../../src/board/needsyou.ts");
    expect(shortStep("Pick the data route in the linked menu, then wait for the job")).toBe("Pick the data route…");
    expect(shortStep("Run `fm-spawn --stack trading wB:p3 --flow full` now")).toBe("Run fm-spawn --stack trading wB:p3 --flow…");
    expect(shortStep("Open https://example.com/settings and turn off 2FA")).toBe("Open example.com and turn off 2FA");
    expect(shortStep("1. Log in 2. Click Settings")).toBe("Log in…");
    expect(shortStep("Approve deploy")).toBe("Approve deploy");
    const [e] = needsYouEntries([{ id: "w", s: "waiting", q: MSG, action: "Paste key at https://x.example/drop then tell FIRSTMATE it is done" }], []);
    expect(e?.kind === "card" && e.item.action).toBe("Paste key at x.example then tell…");
  });
});

describe("every open menu with a live job is on Needs you (owner 2026-11-10, card open-question-needsyou)", () => {
  const H = 3600_000;
  const sets = [
    { setId: "alert", channelId: "a", questions: [{ id: "q", question: "Bridge redaction?" }], createdAt: 0, messageIds: { "0": "1450000000532676608" } },
    { setId: "run", channelId: "r", questions: [{ id: "q", question: "Running job ask" }], createdAt: 0, messageIds: { "0": "2" } },
    { setId: "live", channelId: "l", questions: [{ id: "q", question: "Live ask" }], createdAt: 0, messageIds: { "0": "3" } },
    { setId: "done", channelId: "d", questions: [{ id: "q", question: "Done job ask" }], createdAt: 0, messageIds: { "0": "4" } },
  ];
  const chans = new Map([
    ["a", { name: "🚨-omp-alerts", archived: false, trading: false }],
    ["r", { name: "🔧-bridge-redact-exampleorg", archived: false, trading: false }],
    ["l", { name: "🔧-pick-route", archived: false, trading: false }],
    ["d", { name: "🔧-old-job", archived: false, trading: false }],
  ]);
  const cards: FmItem[] = [{ id: "bridge-redact-exampleorg", s: "running" }, { id: "pick-route", s: "partial" }, { id: "old-job", s: "done" }];
  test("age and a done card never hide an open menu (owner 2026-12-23)", () => {
    for (const now of [1 * H, 7 * H, 30 * 24 * H])
      expect(openMenus(sets, cards, chans, "g", new Set(), now).map((r: { key: string }) => r.key).sort()).toEqual(["alert/q", "done/q", "live/q", "run/q"]);
  });
  test("a card that links the menu but is not a Needs-you row (worker set it running) does not hide it", () => {
    const linker: FmItem[] = [...cards, { id: "x", s: "running", q: "https://discord.com/channels/9/8/2" }];
    expect(openMenus(sets, linker, chans, "g", new Set(), 1 * H).map((r: { key: string }) => r.key)).toContain("run/q");
    const surfaced: FmItem[] = [...cards, { id: "x", s: "waiting", action: "Pick", q: "https://discord.com/channels/9/8/2" }];
    expect(openMenus(sets, surfaced, chans, "g", new Set(), 1 * H).map((r: { key: string }) => r.key)).not.toContain("run/q");
  });
});

test("q must be a live owner step: open menu, pending Approve or waiting secret drop (card needsyou-no-dead-links)", async () => {
  const { setOwnerStepSource, openMenuMsgIds } = await import("../../src/board/needsyou.ts");
  const card = (q: string): FmItem => ({ id: "v", s: "waiting", action: "Answer the open question menu", q });
  try {
    setOwnerStepSource(() => new Set(["3"]));
    expect(needsYouGroup(card("https://discord.com/channels/1/2/3"))).toBe("waiting");
    // An instruction/progress message (no buttons, not in asks.json, approvals or drops) is no owner step.
    expect(needsYouGroup(card("https://discord.com/channels/1/2/1450000000549453824"))).toBeNull();
    expect(needsYouGroup({ ...card("https://discord.com/channels/1/2/9"), s: "blocked" })).toBeNull();
  } finally {
    setOwnerStepSource(null);
  }
  const dir = mkdtempSync(join(tmpdir(), "ny-"));
  writeFileSync(join(dir, "asks.json"), JSON.stringify({ sets: [
    { setId: "a", channelId: "c", questions: [{ id: "x", question: "Q" }, { id: "y", question: "R" }], createdAt: 0, messageIds: { "0": "m1", "1": "m2" }, answers: { y: ["1"] } },
    { setId: "b", channelId: "c", questions: [{ id: "x", question: "Q" }], createdAt: 0, messageIds: { "0": "m3" }, answered: true },
  ] }));
  expect([...openMenuMsgIds(join(dir, "asks.json"))]).toEqual(["m1"]);
});

test("vertex-close-live-recheck (FIRSTMATE 11-07): an answered menu's plain follow-up is no live q", async () => {
  // Menu 1450000000545259520 was answered 20:47; the job then set s=waiting, q = its plain "Got it" follow-up message
  // 1450000000549453824 (no buttons) and a stale action. The gate must leave it off Needs you.
  const { setOwnerStepSource, openMenuMsgIds } = await import("../../src/board/needsyou.ts");
  const dir = mkdtempSync(join(tmpdir(), "ny-vc-"));
  const asks = join(dir, "asks.json");
  writeFileSync(asks, JSON.stringify({ sets: [
    { setId: "vc", channelId: "1450000000541065216", questions: [{ id: "q1", question: "Test trade?" }], createdAt: 0,
      messageIds: { "0": "1450000000545259520" }, answers: { q1: ["1"] }, answered: true },
  ] }));
  const G = "https://discord.com/channels/1450000000012582912/1450000000541065216";
  const card: FmItem = { id: "vertex-close-live-recheck", s: "waiting", action: "Answer the open question menu (link)", q: `${G}/1450000000549453824` };
  try {
    setOwnerStepSource(() => openMenuMsgIds(asks));
    expect(needsYouGroup(card)).toBeNull();
    expect(needsYouGroup({ ...card, q: `${G}/1450000000545259520` })).toBeNull(); // the answered menu itself
    expect(renderNeedsYou([card], NOW, DASH)).not.toContain("vertex-close-live-recheck");
  } finally {
    setOwnerStepSource(null);
  }
});

test("refresh publishes the live step ids and the full list, also during an alert pause (card needsyou-catch-all-questions)", async () => {
  const { setOwnerStepSource } = await import("../../src/board/needsyou.ts");
  const dir = mkdtempSync(join(tmpdir(), "ny-steps-"));
  const file = join(dir, "items.json");
  writeFileSync(file, JSON.stringify({ items: [{ id: "v", t: "Renew the domain", s: "waiting", action: "Pay the invoice", q: "https://discord.com/channels/1/2/99", cts: 5 }] }));
  writeFileSync(join(dir, "asks.json"), JSON.stringify({ sets: [] }));
  const sent: { content: string }[] = [];
  const ch = { send: async (o: { content: string }) => (sent.push(o), { id: String(sent.length), content: o.content, author: { id: "bot" }, edit: async () => {}, delete: async () => {} }), messages: { fetch: async () => new Map() } };
  const posted: string[] = [];
  try {
    setOwnerStepSource(() => new Set(["777"]));
    const b = new NeedsYouBoard({ getChannel: async () => ch as never, botId: () => "bot", itemsFile: file, stateFile: join(dir, "s.json"), dash: DASH, log: () => {}, now: () => NOW,
      alerts: false, alertsOnly: true, asksFile: join(dir, "asks.json"), chanInfo: async () => null, guildId: "g", paused: () => true, postSteps: async (cards) => { posted.push(...cards.map((c) => c.id)); } });
    await b.refresh();
    expect(JSON.parse(readFileSync(join(dir, "needs-you-steps.json"), "utf8"))).toEqual({ at: NOW, ids: ["777"], done: [], rows: [{ key: "card:v", kind: "card", label: "Renew the domain", link: `${DASH}?item=v`, createdAt: 5, card: "v", group: "waiting" }] });
    expect(posted).toEqual(["v"]);
    expect(sent.filter((m) => m.content.startsWith("🧹"))).toEqual([]);
  } finally {
    setOwnerStepSource(null);
  }
});

// Card needsyou-chained-blocked-menu: a chained blocked card's own menu must show somewhere (menu row or card row).
test("a chained blocked card's own question menu is not hidden when its card row is dropped", () => {
  const sets = [{ setId: "bq", channelId: "c", card: "chain-b", questions: [{ id: "q", question: "B's own question" }], createdAt: 0, messageIds: { "0": "77" } }];
  const chans = new Map([["c", { name: "🔧-chain-b", archived: false, trading: false }]]);
  const items: FmItem[] = [
    { id: "chain-a", t: "Root A", s: "waiting", action: "Pick A", q: "https://discord.com/channels/9/8/66", cts: 1 },
    { id: "chain-b", t: "Blocked B", s: "blocked", action: "Pick B", blockedBy: "chain-a", q: "https://discord.com/channels/9/8/77", cts: 2 } as FmItem,
  ];
  const menus = openMenus(sets as never, items, chans, "9");
  const entries = needsYouEntries(items, menus);
  const shown = entries.some((e) => (e.kind === "menu" && e.menu.key === "bq/q") || (e.kind === "card" && e.item.id === "chain-b"));
  expect(shown).toBe(true);
});

// Card needsyou-stale-answered (2026-11-26): a blocked receipt for FIRSTMATE/agents, or with the owner answer
// already recorded, is an agent step and never a Needs-you row.
_t("agent-directed blocked receipt is not Needs you", () => {
  const src = "https://discord.com/channels/1/2/5";
  const base = { id: "ag", t: "x", s: "blocked", src, cts: 1 };
  _e(_nyg({ ...base, n: "🧾 Receipt blocked (x): login needed" } as never)).toBe("blocked");
  _e(_nyg({ ...base, n: "🧾 Receipt blocked (11-26 19:20): Needs FIRSTMATE: start this card outside the job sandbox (owner approved, answer 2)" } as never)).toBe(null);
  _e(_nyg({ ...base, n: "🧾 Receipt blocked (x): Needs FIRSTMATE: spawn it\n🧾 Receipt blocked (y): owner approved X, but now needs a login code" } as never)).toBe("blocked");
  _e(_nyg({ ...base, n: "🧾 Receipt blocked (x): owner approved X, but now needs a login code (waiting for FIRSTMATE review)" } as never)).toBe("blocked");
});

test("openMenus preserves AskSetLite.card on MenuRow (card mq-blocked-missing-card-links)", () => {
  const sets: AskSetLite[] = [
    { setId: "s-card", channelId: "c1", createdAt: NOW - 60_000, card: "my-card", questions: [{ id: "q1", question: "Approve?" }], messageIds: { "0": "m1" } },
    { setId: "s-none", channelId: "c1", createdAt: NOW - 60_000, questions: [{ id: "q2", question: "No card?" }], messageIds: { "0": "m2" } },
  ];
  const chans = new Map([["c1", { name: "job", archived: false, trading: false }]]);
  const menus = openMenus(sets, [{ id: "my-card", t: "My card", s: "running" }], chans, "9", new Set(), NOW);
  expect(menus.find((m) => m.key === "s-card/q1")?.card).toBe("my-card");
  expect(menus.find((m) => m.key === "s-none/q2")?.card).toBeUndefined();
});

