// Owner 2026-11-03 (msg 1450000000385875968): the 📋 Master queue reads from the bottom up.
// Owner 2026-11-14 (card mq-stats-reorder, msg 1450000000763363328): from the bottom: ✍️ Needs you, 📊 Stats,
// 🚧 Blockers, ⛔ Blocked, Running, Needs Check, then Paused and Queued.
import { expect, test } from "bun:test";
import { renderMasterPages, type Row } from "../../src/board/masterqueue.ts";

const row = (key: string, state: Row["state"], at: number): Row => ({ key, title: key, where: "x", state, at });
const ORDER = ["**Queued**", "**Paused**", "**Needs Check**", "**Running**", "**Blocked**", "🚧 **Blockers**", "📊 **Stats**", "🤖 **Bots:**", "Finished, last", "**Needs you**"];
const mixed = (n: number): Row[] => {
  const out: Row[] = [];
  for (const [s, p] of [["running", "r"], ["queued", "q"], ["paused", "p"], ["blocked", "b"], ["check", "c"], ["needs", "n"], ["done", "d"]] as const)
    for (let i = 1; i <= n; i++) out.push(row(`${p}-${i}-${"x".repeat(40)}`, s, i));
  return out;
};

test("top to bottom: Queued, Paused, Needs Check, Running, Blocked, Blockers, Stats, Needs you; oldest row lowest", () => {
  const rows = [row("r-old", "running", 1), row("r-new", "running", 2), row("q-old", "queued", 1), row("q-new", "queued", 2), row("b1", "blocked", 1), row("c1", "check", 1), row("pa", "paused", 1), row("d1", "done", 1), row("n-old", "needs", 1), row("n-new", "needs", 2)];
  const t = renderMasterPages(rows, 10_000, "", 100_000, "⚙️", "", ["blocker line"]).join("\n");
  const at = (s: string) => t.indexOf(s);
  ORDER.slice(1).forEach((next, i) => {
    const prev = ORDER[i] ?? "";
    expect(at(prev)).toBeGreaterThan(-1);
    expect(at(prev)).toBeLessThan(at(next));
  });
  // Running and Queued rows are collapsed by default (card master-queue-show-hide-all); expanded view keeps newest above oldest.
  expect(t).not.toContain("r-new");
  expect(t).not.toContain("q-new");
  const expanded = renderMasterPages(rows, 10_000, "", 100_000, "⚙️", "", ["blocker line"], "", "", { runningExpanded: true, queuedExpanded: true }).join("\n");
  expect(expanded.indexOf("r-new")).toBeGreaterThan(-1);
  expect(expanded.indexOf("r-new")).toBeLessThan(expanded.indexOf("r-old"));
  expect(expanded.indexOf("q-new")).toBeGreaterThan(-1);
  expect(expanded.indexOf("q-new")).toBeLessThan(expanded.indexOf("q-old"));
  expect(at("n-new")).toBeLessThan(at("n-old"));
  // Head (title + dashboard link) stays at the very top.
  expect(t.indexOf("**Master queue**")).toBeLessThan(at("**Queued**"));
});

for (const pagesWanted of [1, 2, 3]) {
  test(`${pagesWanted} page(s): section order holds and 📊 Stats sits right above ✍️ Needs you on the last page`, () => {
    const rows = mixed(4);
    let limit = 100_000;
    if (pagesWanted > 1) {
      const total = renderMasterPages(rows, 10_000, "https://d.example/", 100_000).join("\n").length;
      limit = Math.ceil(total / pagesWanted) + 250;
    }
    const pages = renderMasterPages(rows, 10_000, "https://d.example/", limit);
    expect(pages.length).toBeGreaterThanOrEqual(Math.max(2, pagesWanted)); // card mq-buttons-below-running: Running always ends a page
    const t = pages.join("\n");
    const present = ORDER.filter((s) => s !== "🚧 **Blockers**");
    present.slice(1).forEach((next, i) => expect(t.indexOf(present[i] ?? "")).toBeLessThan(t.indexOf(next)));
    // 📊 Stats and ✍️ Needs you are together on the last page.
    expect(pages.at(-1)).toContain("📊 **Stats**");
    expect(pages.at(-1)).toContain("**Needs you**");
    const between = t.slice(t.indexOf("📊 **Stats**"), t.indexOf("**Needs you**"));
    expect(between).not.toMatch(/\*\*(Running|Blocked|Queued|Paused|Needs Check)\*\*/);
  });
}

test("the last page ends with the same '📋 Master queue · updated' line as the top, then the dashboard link", () => {
  const pages = renderMasterPages(mixed(4), 10_000, "https://d.example/", 900);
  expect(pages.length).toBeGreaterThan(1);
  const stamp = "📋 **Master queue** · updated <t:10:t>";
  const lastLines = (pages.at(-1) ?? "").split("\n");
  expect(lastLines.slice(-3)).toEqual([stamp, "🗂️ [Dashboard](<https://d.example/>)", "━━━━━━━━━━━━━━━━━━━━"]);
  expect((pages[0] ?? "").split("\n")[1]).toBe(stamp);
  for (const p of pages.slice(1, -1)) expect(p).not.toContain("updated <t:");
});

test("an empty board also ends with the 'updated' line above the dashboard link", () => {
  const ls = (renderMasterPages([], 10_000, "https://d.example/")[0] ?? "").split("\n");
  expect(ls.slice(-3)).toEqual(["📋 **Master queue** · updated <t:10:t>", "🗂️ [Dashboard](<https://d.example/>)", "━━━━━━━━━━━━━━━━━━━━"]);
});

test("Stats + Needs you longer than one page: Stats starts a page, Needs you continues on the next", () => {
  const rows = mixed(2).filter((r) => r.state !== "needs");
  for (let i = 1; i <= 40; i++) rows.push(row(`n-${i}-${"y".repeat(40)}`, "needs", i));
  const pages = renderMasterPages(rows, 10_000, "https://d.example/", 900);
  const p = pages.findIndex((x) => x.includes("📊 **Stats**"));
  // Owner 2026-11-14 (msg 1450000000780140544): one blank line above Stats when it starts a page.
  expect(pages[p]?.replace("\u2063\u200b\n", "").startsWith("📊 **Stats**")).toBe(true);
  expect(pages.at(-1)).toContain("n-1-");
});

// Card restart-fix-76a0f6f: the gate at 76a0f6f showed a last page with only the dashboard link and the rule.
test("the closing rule, updated line and dashboard link never sit alone on the last page", () => {
  for (let n = 1; n <= 60; n++)
    for (const limit of [500, 700, 900, 1900]) {
      const rows = mixed(2).filter((r) => r.state !== "needs");
      for (let i = 1; i <= n; i++) rows.push(row(`n-${i}-${"y".repeat(40)}`, "needs", i));
      const pages = renderMasterPages(rows, 10_000, "https://d.example/", limit);
      const last = pages.at(-1) ?? "";
      expect(last).toContain("n-1-");
      expect(last).toContain("📋 **Master queue** · updated <t:10:t>");
      expect(last).toContain("🗂️ [Dashboard](<https://d.example/>)");
      for (const p of pages) {
        expect(p.length).toBeLessThanOrEqual(limit);
        // Review P3: a single ✍️ Needs you row keeps its heading; no page ends with the heading and no rows.
        if (p.includes("✍️ **Needs you**")) expect(p).toMatch(/✍️ \*\*Needs you\*\*[^]*n-\d+-/);
      }
    }
});
