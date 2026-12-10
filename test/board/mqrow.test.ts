import { describe, expect, test } from "bun:test";
import { cutTitle, INDENT, itemRow, rankPrefix, ROW_WIDTH, titleBudget, topLine, visWidth } from "../../src/board/mqrow.ts";
import { rowLine, type Row } from "../../src/board/masterqueue.ts";
import { blockerRow, type Blocker } from "../../src/board/mainblocker.ts";

const NOW = Date.UTC(2026, 10, 26, 15);
const LONG = "A very long card title that would wrap on an iPhone screen for sure";
const first = (s: string) => s.split("\n")[0]!;

describe("mq-unified-rows: one row format", () => {
  test("visWidth counts masked links by label and emoji as 2", () => {
    expect(visWidth("[abc](<https://x.y/z>)")).toBe(3);
    expect(visWidth("⚙️🖥️ x")).toBe(6);
  });
  test("more emojis cut the title more", () => {
    expect(titleBudget({ icon: "⚙️🖥️🟠🧠⚡", when: "1h 5m", cardUrl: "u" })).toBeLessThan(titleBudget({ icon: "💤", when: "1h 5m", cardUrl: "u" }));
  });
  test("bullets stack one per line (card mq-blocks-trace-stacked)", () => {
    expect(itemRow({ icon: "💤", title: "x", when: "1m", bullets: ["🔗 a", "🔎 b"] }).split("\n")).toHaveLength(3);
  });

  const base: Row = { key: "card:x", title: LONG, state: "running", at: NOW - 65 * 60_000, where: "<#123456789012345678>", link: "https://discord.com/channels/1/2", card: "https://d/?item=x" } as Row;
  const rows: [string, Row][] = (["running", "queued", "paused", "check", "blocked", "bot", "needs", "done"] as const).map((s) => [s, { ...base, state: s, steps: ["press Approve"], chip: "🚧 CI run" } as Row]);
  rows.push(["running+emojis", { ...base, host: "rig", fast: true, think: "🧠", bees: 3 } as Row]);
  for (const [name, r] of rows) {
    test(`${name}: top line fits ${ROW_WIDTH} cells, title -> card, Chat -> Discord, no Status line`, () => {
      const out = rowLine(r, NOW, undefined, "⚙️");
      expect(visWidth(first(out))).toBeLessThanOrEqual(ROW_WIDTH);
      expect(first(out)).toContain(`](<${r.card}>)`);
      expect(first(out)).toContain(` · [Chat](<${r.link}>)`);
      expect(first(out)).not.toContain("[Card]");
      expect(out).not.toContain("Status");
      for (const l of out.split("\n").slice(1)) expect(l).toMatch(/^\u2003\u2003↳ \p{Extended_Pictographic}/u);
    });
  }

  test("blocker row: shared top line, ⛓️ Blocks N bullet, no Status", () => {
    const b = { kind: "card", key: "card:x", name: LONG, held: 3, heldIds: ["a", "b", "c"], since: NOW - 3_600_000 } as Blocker;
    const out = blockerRow(b, NOW, { cards: [{ id: "x", t: LONG, s: "waiting" } as never], dash: "https://d/", trace: () => "🔎 [trace](<https://t>)" });
    expect(visWidth(first(out))).toBeLessThanOrEqual(ROW_WIDTH);
    expect(first(out)).toBe(topLine({ icon: first(out).split(" ")[0]!, title: LONG, link: "https://d/?item=x", when: "1h 0m", cardUrl: "https://d/?item=x" }));
    expect(out).toContain("⛓️ [Blocks 3](<");
    expect(out).not.toContain("Status");
  });
});

describe("mq-unified-rows: review fixes", () => {
  test("Discord custom emoji count as one emoji (2 cells)", () => {
    expect(visWidth("<a:spin_gear:123456789> <:prov_anthropic:987> x")).toBe(7);
    const prod = rowLine({ key: "card:x", title: "A long running job title here", state: "running", at: NOW, where: "", mark: "<:prov_anthropic:987>" } as Row, NOW, undefined, "<a:spin_gear:123456789>");
    expect(first(prod)).toContain("A long running job");
  });
  test("cutTitle counts wide characters as 2 cells and keeps emoji whole", () => {
    expect(visWidth(cutTitle("漢字漢字漢字漢字漢字", 9))).toBeLessThanOrEqual(9);
    expect(cutTitle("ab👨‍👩‍👧cd efgh", 5)).toBe("ab👨‍👩‍👧…");
  });
});

describe("mq-links-uniform-and-stats-audit: uniform links across every collapsible section (owner 2026-12-09)", () => {
  const DASH = "https://dash/firstmate/";
  const MSG = "https://discord.com/channels/1/2/3";
  const nameLink = (line: string) => first(line).replace(/^(`\s*\d+\.` )?\S+ /, "").match(/^\[[^\]]*\]\(<([^>]+)>\)/)?.[1];
  const chatLinkOf = (line: string) => first(line).match(/ · \[Chat\]\(<([^>]+)>\)/)?.[1];
  const states = ["running", "queued", "paused", "check", "blocked", "bot", "needs", "done", "failed"] as const;
  for (const s of states) {
    test(`${s}: all 4 (cardUrl, discordLink) quadrants are uniform and fit ${ROW_WIDTH} cells`, () => {
      const cardUrl = `${DASH}?item=x`;
      // Q1: card + Discord link -> title opens card, secondary · [Chat] opens Discord
      const both = rowLine({ key: "card:x", title: LONG, state: s, at: NOW, where: "", link: MSG, card: cardUrl, steps: ["a"] } as Row, NOW);
      expect(nameLink(both)).toBe(cardUrl);
      expect(chatLinkOf(both)).toBe(MSG);
      expect(first(both)).not.toContain("[Card]");
      expect(visWidth(first(both))).toBeLessThanOrEqual(ROW_WIDTH);
      // Q2: card only (no Discord link) -> title opens card, no · [Chat], no duplicate · [Card]
      const cardOnly = rowLine({ key: "card:x", title: LONG, state: s, at: NOW, where: "", card: cardUrl, steps: ["a"] } as Row, NOW);
      expect(nameLink(cardOnly)).toBe(cardUrl);
      expect(chatLinkOf(cardOnly)).toBeUndefined();
      expect(first(cardOnly)).not.toContain("[Card]");
      expect(visWidth(first(cardOnly))).toBeLessThanOrEqual(ROW_WIDTH);
      // Q2b: card + same dashboard link -> title opens card, no · [Chat] and no ↗️ [Open]
      const withDash = rowLine({ key: "card:x", title: "T", state: s, at: NOW, where: "", link: cardUrl, card: cardUrl, steps: ["a"] } as Row, NOW);
      expect(nameLink(withDash)).toBe(cardUrl);
      expect(chatLinkOf(withDash)).toBeUndefined();
      expect(withDash).not.toContain("↗️ [Open]");
      // Q3: cardless + Discord link -> plain title, secondary · [Chat] opens Discord, fits ROW_WIDTH
      const discordOnly = rowLine({ key: "menu:m1", title: LONG, state: s, at: NOW, where: "", link: MSG, steps: ["a"] } as Row, NOW);
      expect(nameLink(discordOnly)).toBeUndefined();
      expect(chatLinkOf(discordOnly)).toBe(MSG);
      expect(visWidth(first(discordOnly))).toBeLessThanOrEqual(ROW_WIDTH);
      // Q4: cardless + no Discord link -> plain title, no · [Chat]
      const plain = rowLine({ key: "job:1", title: LONG, state: s, at: NOW, where: "", steps: ["a"] } as Row, NOW);
      expect(nameLink(plain)).toBeUndefined();
      expect(chatLinkOf(plain)).toBeUndefined();
      expect(visWidth(first(plain))).toBeLessThanOrEqual(ROW_WIDTH);
    });
  }
  test("blockers: card title -> dashboard card, Discord job/source -> · [Chat], CI run -> ↗️ [Open]", () => {
    const card = blockerRow({ kind: "card", key: "card:x", name: "X", held: 1, heldIds: ["a"], since: NOW } as Blocker, NOW, { cards: [{ id: "x", t: "X", s: "partial", src: MSG } as never], dash: DASH });
    expect(nameLink(card)).toBe(`${DASH}?item=x`);
    expect(chatLinkOf(card)).toBe(MSG);
    expect(first(card)).not.toContain("[Card]");
    const noSrc = blockerRow({ kind: "card", key: "card:x", name: "X", held: 1, heldIds: ["a"], since: NOW } as Blocker, NOW, { cards: [{ id: "x", t: "X", s: "partial" } as never], dash: DASH });
    expect(nameLink(noSrc)).toBe(`${DASH}?item=x`);
    expect(chatLinkOf(noSrc)).toBeUndefined();
    const botQ = blockerRow({ kind: "bot", key: "bot:queue", name: LONG, link: MSG, held: 2, heldIds: ["a", "b"], since: NOW } as Blocker, NOW, { cards: [], dash: DASH });
    expect(nameLink(botQ)).toBeUndefined();
    expect(chatLinkOf(botQ)).toBe(MSG);
    expect(visWidth(first(botQ))).toBeLessThanOrEqual(ROW_WIDTH);
    const ci = blockerRow({ kind: "ci", key: "ci:r", name: "CI r", link: "https://gitlab.example/p/-/pipelines/9", held: 1, heldIds: ["a"], since: NOW } as Blocker, NOW, { cards: [], dash: DASH });
    expect(nameLink(ci)).toBeUndefined();
    expect(chatLinkOf(ci)).toBeUndefined();
    expect(ci).toContain("↗️ [Open](<https://gitlab.example/p/-/pipelines/9>)");
  });
  test("card rows: title always links card page; source message or job channel renders as · [Chat]", () => {
    const { cardRows } = require("../../src/board/masterqueue.ts");
    const rows = cardRows([{ id: "m", t: "M", s: "running", job: "wB:p1", src: MSG }, { id: "n", t: "N", s: "running", job: "wB:p2" }], new Map(), NOW, DASH);
    const by = Object.fromEntries(rows.map((r: Row) => [r.key, r]));
    expect(by["card:m"].link).toBe(MSG);
    expect(nameLink(rowLine(by["card:m"], NOW))).toBe(`${DASH}?item=m`);
    expect(chatLinkOf(rowLine(by["card:m"], NOW))).toBe(MSG);
    expect(by["card:n"].link).toBeUndefined();
    expect(nameLink(rowLine(by["card:n"], NOW))).toBe(`${DASH}?item=n`);
    expect(chatLinkOf(rowLine(by["card:n"], NOW))).toBeUndefined();
    const res = { guild: "G", job: (j: string) => (j === "wB:p2" ? { channelId: "77" } : undefined) };
    const live = Object.fromEntries(cardRows([{ id: "n", t: "N", s: "running", job: "wB:p2" }], new Map(), NOW, DASH, res).map((r: Row) => [r.key, r]));
    expect(live["card:n"].link).toBe("https://discord.com/channels/G/77");
    expect(nameLink(rowLine(live["card:n"], NOW))).toBe(`${DASH}?item=n`);
    expect(chatLinkOf(rowLine(live["card:n"], NOW))).toBe("https://discord.com/channels/G/77");
  });
});

describe("mq-unified-rows: channel lines never wrap (owner msg 1450000001115684864)", () => {
  const { CHANNEL_LABEL_MAX } = require("../../src/board/masterqueue.ts");
  const labels = (s: string) => [...s.matchAll(/\[([^\]]*)\]\(</g)].map((m) => m[1]!);
  for (const s of ["running", "queued", "paused", "check", "blocked", "bot", "done"] as const) {
    test(`${s}: no native channel mention, link labels ≤ ${CHANNEL_LABEL_MAX}, every bullet fits ${ROW_WIDTH} cells`, () => {
      const out = rowLine({ key: "card:x", title: "T", state: s, at: NOW, guild: "G", where: "<#123456789>", stack: "a-very-long-stack-name-here", stackChannel: "987654321" } as Row, NOW);
      expect(out).not.toMatch(/<#\d+>/);
      for (const l of out.split("\n").slice(1)) {
        for (const lb of labels(l)) expect([...lb].length).toBeLessThanOrEqual(CHANNEL_LABEL_MAX);
        for (const part of l.split(" · ")) expect(visWidth(part.trim()) + 4).toBeLessThanOrEqual(ROW_WIDTH);
      }
    });
  }
  test("a job channel becomes 💬 [job channel](<url>)", () => {
    const out = rowLine({ key: "card:x", title: "T", state: "running", at: NOW, guild: "G", where: "<#5>" } as Row, NOW);
    expect(out).toContain("💬 [job channel](<https://discord.com/channels/G/5>)");
  });
});

describe("master-queue-emoji-align-indent: fixed-width monospace rank & ↳ sub-item indent", () => {
  test("rankPrefix pads 1..9 to match 10..99 in monospace so emojis align vertically", () => {
    expect(rankPrefix(undefined)).toBe("");
    expect(rankPrefix(1)).toBe("` 1.` ");
    expect(rankPrefix(3)).toBe("` 3.` ");
    expect(rankPrefix(7)).toBe("` 7.` ");
    expect(rankPrefix(9)).toBe("` 9.` ");
    expect(rankPrefix(10)).toBe("`10.` ");
    expect(rankPrefix(99)).toBe("`99.` ");
    for (const n of [1, 3, 7, 9, 10, 42, 99]) {
      expect(visWidth(rankPrefix(n))).toBe(4);
      expect(rankPrefix(n).length).toBe(6); // "`XX.` "
    }
  });

  test("topLine and itemRow use monospace rank and ↳-indented sub-items", () => {
    const row1 = itemRow({ n: 1, icon: "⏳", title: "Alpha", when: "⏳ 1m", bullets: ["🧭 meta-dev stack", "💬 job channel"] });
    const row10 = itemRow({ n: 10, icon: "⏳", title: "Beta", when: "⏳ 2m", bullets: ["🧭 meta-dev stack", "💬 job channel"] });
    expect(row1).toBe("` 1.` ⏳ Alpha · ⏳ 1m\n\u2003\u2003↳ 🧭 meta-dev stack\n\u2003\u2003↳ 💬 job channel");
    expect(row10).toBe("`10.` ⏳ Beta · ⏳ 2m\n\u2003\u2003↳ 🧭 meta-dev stack\n\u2003\u2003↳ 💬 job channel");
    expect(INDENT).toBe("\u2003\u2003↳ ");
    expect(visWidth("` 1.` ⏳")).toBe(visWidth("`10.` ⏳"));
  });

  test("long numbered titles keep identical width budget across 1..99 and stay within ROW_WIDTH", () => {
    const b1 = titleBudget({ n: 1, icon: "⏳", when: "⏳ 12m", link: "https://discord.com/channels/1/2", cardUrl: "https://d/?item=x" });
    const b10 = titleBudget({ n: 10, icon: "⏳", when: "⏳ 12m", link: "https://discord.com/channels/1/2", cardUrl: "https://d/?item=x" });
    expect(b1).toBe(b10);
    for (const n of [1, 3, 7, 9, 10, 42, 99]) {
      const line = topLine({ n, icon: "⏳", title: LONG, when: "⏳ 12m", link: "https://discord.com/channels/1/2", cardUrl: "https://d/?item=x" });
      expect(visWidth(line)).toBeLessThanOrEqual(ROW_WIDTH);
    }
  });
});
