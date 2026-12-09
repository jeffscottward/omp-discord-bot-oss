import { describe, expect, test } from "bun:test";
import { COLLAPSED_META, paginateRunningRows, parseMasterToggle, queuedButtons, queuedSummaryLine, runningButtons, runningSummaryLine } from "../../src/board/runningcollapse.ts";
import { formatQueued, parseStatusAction, renderStatusReply, STATUS_RUN_PREFIX, type StatusJobView } from "../../src/mirror/statusreply.ts";

const emoji = (s: string) => ({ vertex: "📈", discord: "💬" })[s];
const DASH = "https://example/reports/firstmate/";

describe("runningSummaryLine (card discord-queue-collapse)", () => {
  test("counts per stack (most first, then name), hosts in fixed order, dashboard link last", () => {
    const rows = [
      ...Array.from({ length: 3 }, () => ({ stack: "vertex", host: "boat" as const })),
      { stack: "discord", host: "rig" as const },
      { stack: "alpha", host: "rig" as const },
      { host: "mac" as const },
    ];
    expect(runningSummaryLine(rows, DASH, emoji)).toBe(`📈 vertex 3 · alpha 1 · 💬 discord 1 · other 1 · 🖥️ 2 rig · ⛵ 3 boat · 💻 1 mac → [list](<${DASH}?tab=running>)`);
  });
  test("no rows -> empty; no dash -> no link; no host -> no host tokens", () => {
    expect(runningSummaryLine([], DASH)).toBe("");
    expect(runningSummaryLine([{ stack: "x" }], "")).toBe("x 1");
  });
  test("too many stacks: stack tokens cut with …, hosts and link kept, within maxLen", () => {
    const rows = Array.from({ length: 60 }, (_, i) => ({ stack: `stack-number-${i}`, host: "rig" as const }));
    const s = runningSummaryLine(rows, DASH, undefined, 300);
    expect(s.length).toBeLessThanOrEqual(300);
    expect(s).toContain(" · … · 🖥️ 60 rig → [list](");
  });
});

describe("paginateRunningRows", () => {
  test("pages stay within budget and keep order", () => {
    const rows = Array.from({ length: 30 }, (_, i) => `row ${i} ${"x".repeat(50)}`);
    const pages = paginateRunningRows(rows, 200);
    expect(pages.length).toBeGreaterThan(1);
    for (const p of pages) expect(p.join("\n").length).toBeLessThanOrEqual(200);
    expect(pages.flat()).toEqual(rows);
  });
  test("an over-long line is cut so pages progress; empty input -> []", () => {
    const pages = paginateRunningRows(["y".repeat(500), "short"], 100);
    expect(pages[0]![0]!.length).toBe(100);
    expect(pages[0]![0]!.endsWith("…")).toBe(true);
    expect(pages.flat()[1]).toBe("short");
    expect(paginateRunningRows([], 100)).toEqual([]);
  });
});

describe("runningButtons / queuedButtons / parseMasterToggle", () => {
  test("collapsed: Show all running/queued (N); none when count is 0", () => {
    expect(runningButtons(COLLAPSED_META)).toEqual([]);
    expect(queuedButtons(COLLAPSED_META)).toEqual([]);
    expect(runningButtons({ runningCount: 15, runningExpanded: false })).toEqual([{ customId: "mqrun:show", label: "Show all running (15)", emoji: "▶️" }]);
    expect(queuedButtons({ queuedCount: 12, queuedExpanded: false })).toEqual([{ customId: "mqqueued:show", label: "Show all queued (12)", emoji: "▶️" }]);
  });
  test("expanded: single Hide button per section (no Prev/Next on Master queue)", () => {
    expect(runningButtons({ runningCount: 30, runningExpanded: true })).toEqual([{ customId: "mqrun:hide", label: "Hide running", emoji: "◀️" }]);
    expect(queuedButtons({ queuedCount: 25, queuedExpanded: true })).toEqual([{ customId: "mqqueued:hide", label: "Hide queued", emoji: "◀️" }]);
  });
  test("queuedSummaryLine counts stacks and links dashboard ?tab=running", () => {
    expect(queuedSummaryLine([], DASH)).toBe("");
    expect(queuedSummaryLine([{ stack: "vertex" }, { stack: "vertex" }, { stack: "discord" }, {}], DASH, emoji)).toBe(`📈 vertex 2 · 💬 discord 1 · other 1 → [list](<${DASH}?tab=running>)`);
    expect(queuedSummaryLine([{ stack: "x" }], "")).toBe("x 1");
  });
  test("parseMasterToggle handles mqrun and mqqueued show/hide only", () => {
    expect(parseMasterToggle("mqrun:show")).toEqual({ section: "running", action: "show" });
    expect(parseMasterToggle("mqrun:hide")).toEqual({ section: "running", action: "hide" });
    expect(parseMasterToggle("mqqueued:show")).toEqual({ section: "queued", action: "show" });
    expect(parseMasterToggle("mqqueued:hide")).toEqual({ section: "queued", action: "hide" });
    expect(parseMasterToggle("mqrun:next")).toBeUndefined();
    expect(parseMasterToggle("mqrun:prev")).toBeUndefined();
    expect(parseMasterToggle(`${STATUS_RUN_PREFIX}show`)).toBeUndefined();
    expect(parseMasterToggle("maint:pause")).toBeUndefined();
  });
});

describe("!status reply (renderStatusReply)", () => {
  const job = (id: number, group = "vertex"): StatusJobView => ({ id, label: `#chan-${id} some job label text`, since: 0, place: `<#${id}>`, group });
  const base = { queued: [], max: 4, draining: false, dash: DASH, formatAge: () => "5m", stackEmoji: emoji };
  test("no running jobs: header only, no buttons", () => {
    const r = renderStatusReply({ ...base, running: [] });
    expect(r.content).toBe("**omp bridge** — running 0/4, queued 0");
    expect(r.buttons).toEqual([]);
  });
  test("collapsed by default: one summary line + Show button, no job rows", () => {
    const r = renderStatusReply({ ...base, running: [job(1), job(2), job(3, "<#9>")] });
    expect(r.content.split("\n")).toEqual(["**omp bridge** — running 3/4, queued 0", `📈 vertex 2 · <#9> 1 → [list](<${DASH}?tab=running>)`]);
    expect(r.buttons).toEqual([{ customId: `${STATUS_RUN_PREFIX}show`, label: "Show running (3)", emoji: "▶️" }]);
  });
  test("expanded: rows + Hide; many rows page within the limit with target pages in ids", () => {
    const running = Array.from({ length: 80 }, (_, i) => job(i + 1));
    const one = renderStatusReply({ ...base, running: running.slice(0, 2), expanded: true });
    expect(one.content).toContain("▶️ #1 #chan-1 some job label text — 5m (<#1>)");
    expect(one.buttons.map((b) => b.customId)).toEqual([`${STATUS_RUN_PREFIX}hide`]);
    const p0 = renderStatusReply({ ...base, running, expanded: true, page: 0 });
    expect(p0.content.length).toBeLessThanOrEqual(1900);
    expect(p0.content).toMatch(/\(page 1\/\d+\)/);
    expect(p0.buttons.map((b) => [b.customId, !!b.disabled])).toEqual([[`${STATUS_RUN_PREFIX}hide`, false], [`${STATUS_RUN_PREFIX}prev:0`, true], [`${STATUS_RUN_PREFIX}next:1`, false]]);
    const far = renderStatusReply({ ...base, running, expanded: true, page: 99 });
    expect(far.content.length).toBeLessThanOrEqual(1900);
    expect(far.buttons.at(-1)!.disabled).toBe(true);
    const ids = new Set(far.buttons.map((b) => b.customId));
    expect(ids.size).toBe(far.buttons.length);
  });
  test("queued lines are bounded; button ids parse back", () => {
    const q = Array.from({ length: 100 }, (_, i) => ({ id: i, label: `queued job ${i} with a long label`, since: 0 }));
    const lines = formatQueued(q, () => "1m", 800);
    expect(lines.join("\n").length).toBeLessThan(900);
    expect(lines.at(-1)).toMatch(/^… \d+ more queued$/);
    expect(parseStatusAction(`${STATUS_RUN_PREFIX}show`)).toEqual({ expanded: true, page: 0 });
    expect(parseStatusAction(`${STATUS_RUN_PREFIX}hide`)).toEqual({ expanded: false, page: 0 });
    expect(parseStatusAction(`${STATUS_RUN_PREFIX}next:3`)).toEqual({ expanded: true, page: 3 });
    expect(parseStatusAction("mqrun:show")).toBeUndefined();
  });
});
