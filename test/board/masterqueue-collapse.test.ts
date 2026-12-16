import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buttonsPage,
  COLLAPSED_META,
  dropMessages,
  isMasterBoard,
  isMasterToggleId,
  masterButtons,
  MasterQueueBoard,
  MQ_BLOCKED_PREFIX,
  MQ_CHECK_PREFIX,
  MQ_NEEDS_PREFIX,
  MQ_PAUSED_PREFIX,
  MQ_QUEUED_PREFIX,
  MQ_RUN_PREFIX,
  pageButtons,
  paginateRunningRows,
  parseMasterToggle,
  queuedButtons,
  queuedSummaryLine,
  readCards,
  readReceipts,
  renderMasterView,
  runningButtons,
  runningSummaryLine,
  SNAPSHOT_TTL_MS,
  type LiveJob,
  type MasterToggleMeta,
  type Row,
  type ToggleSection,
} from "../../src/board/masterqueue.ts";
import type { BoardChannel, BoardMsg } from "../../src/board/needsyou.ts";
import { parseStatusAction, renderStatusReply, STATUS_RUN_PREFIX } from "../../src/mirror/statusreply.ts";

const NOW = 1_800_000_000_000;
const DASH = "https://dash.example/reports/firstmate/";
const MSG = "https://discord.com/channels/1/2/3";
const EMOJI = (s: string) => ({ vertex: "📈", discord: "💬", trading: "📊" })[s];

function makeRunning(n: number, opts: { stack?: (i: number) => string | undefined; host?: (i: number) => Row["host"] } = {}): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `card:run-${i}`,
    title: `Run ${String(i).padStart(2, "0")} long title`,
    link: `${DASH}?item=run-${i}`,
    where: `<#${100 + i}>`,
    state: "running" as const,
    at: NOW - (n - i) * 60_000,
    stack: opts.stack ? opts.stack(i) : i % 3 === 0 ? "vertex" : "discord",
    host: opts.host ? opts.host(i) : i % 2 === 0 ? "rig" : "boat",
    card: `run-${i}`,
  }));
}

function makeQueued(n: number, opts: { stack?: (i: number) => string | undefined } = {}): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    key: `card:q-${i}`,
    title: `Queued ${String(i).padStart(2, "0")} long title`,
    link: `${DASH}?item=q-${i}`,
    where: `<#${200 + i}>`,
    state: "queued" as const,
    at: NOW - (n - i) * 60_000,
    stack: opts.stack ? opts.stack(i) : i % 2 === 0 ? "vertex" : "discord",
    card: `q-${i}`,
  }));
}

const DISCORD_EPOCH_MS = 1_420_070_400_000;
function youngSnowflake(ms: number, seq: number): string {
  return String((BigInt(ms - DISCORD_EPOCH_MS) << 22n) | BigInt(seq));
}

function fakeChannel(botId: string, opts: { withBulkDelete?: boolean; youngIds?: boolean } = {}) {
  const list: (BoardMsg & { components?: unknown[] })[] = [];
  let n = 0;
  let edits = 0;
  let failNextSend = -1;
  let failNextEdit = -1;
  const sends: { content: string; components?: unknown[] }[] = [];
  const fetchLimits: number[] = [];
  const bulkDeletes: string[][] = [];
  const mk = (content: string, author = botId, components?: unknown[]) => {
    const seq = ++n;
    const m: BoardMsg & { components?: unknown[] } = {
      id: opts.youngIds ? youngSnowflake(NOW - 60_000, seq) : String(seq),
      content,
      components,
      author: { id: author },
      edit: async (o) => {
        if (failNextEdit === 0) {
          failNextEdit = -1;
          throw new Error("simulated edit failure");
        }
        if (failNextEdit > 0) failNextEdit--;
        edits++;
        m.content = o.content;
        if ("components" in o) m.components = o.components;
      },
      delete: async () => void (list.includes(m) && list.splice(list.indexOf(m), 1)),
    };
    return m;
  };
  const ch: BoardChannel = {
    send: async (o) => {
      if (failNextSend === 0) {
        failNextSend = -1;
        throw new Error("simulated post failure");
      }
      if (failNextSend > 0) failNextSend--;
      sends.push({ content: o.content, components: o.components });
      const m = mk(o.content, botId, o.components);
      list.unshift(m);
      return m;
    },
    ...(opts.withBulkDelete
      ? {
          bulkDelete: async (ids: string[]) => {
            bulkDeletes.push([...ids]);
            const drop = new Set(ids);
            for (let i = list.length - 1; i >= 0; i--) if (drop.has(list[i]!.id)) list.splice(i, 1);
          },
        }
      : {}),
    messages: {
      fetch: async (o?: { limit?: number }) => {
        const lim = o?.limit ?? 100;
        fetchLimits.push(lim);
        return new Map(list.slice(0, lim).map((m) => [m.id, m]));
      },
    },
  };
  return {
    ch,
    list,
    sends,
    fetchLimits,
    bulkDeletes,
    getEdits: () => edits,
    failSendAfter: (okCount: number) => { failNextSend = okCount; },
    failEditAfter: (okCount: number) => { failNextEdit = okCount; },
    post: (content: string, author: string) => { const m = mk(content, author); list.unshift(m); return m; },
  };
}

describe("Master queue collapsed Running & Queued summaries (card master-queue-show-hide-all)", () => {
  test("15 running + 16 queued jobs collapse to 1 message each summary line with top/bottom dashboard links intact", () => {
    const rows: Row[] = [
      ...makeQueued(16),
      ...makeRunning(15),
      { key: "card:chk", title: "Needs check item", where: "▶️ Restarting: blockers done", state: "check", at: NOW - 120_000, card: "chk" },
      { key: "card:blk", title: "Blocked item", where: "⛔ waiting on CI", state: "blocked", at: NOW - 180_000, card: "blk" },
      { key: "card:need", title: "Owner step", where: MSG, state: "needs", at: NOW - 60_000, steps: ["Tap Approve"] },
    ];
    const { pages, meta, pageSections, controlsPage } = renderMasterView(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { stackEmoji: EMOJI });
    expect(meta).toMatchObject({ runningCount: 15, runningExpanded: false, queuedCount: 16, queuedExpanded: false, checkCount: 1, checkExpanded: false, blockedCount: 1, blockedExpanded: false, needsCount: 1, needsExpanded: true });
    expect(pageSections).toEqual(["queued", "check", "blocked", "running", "needs"]);
    expect(controlsPage).toBe(3);
    expect(pages[0]).toContain("⏳ **Queued** (16)");
    expect(pages[0]).toContain(`💬 discord 8 · 📈 vertex 8 → [list](<${DASH}?tab=running>)`);
    expect(pages[0]).not.toContain("Queued 00");
    expect(pages[3]).toContain("⚙️ **Running** (15)");
    expect(pages[3]).toContain(`💬 discord 10 · 📈 vertex 5 · 🖥️ 8 rig · ⛵ 7 boat → [list](<${DASH}?tab=running>)`);
    expect(pages[3]).not.toContain("Run 00");
    expect(pages[0]).toContain(`🗂️ [Dashboard](<${DASH}>)`);
    expect(pages.at(-1)).toContain(`🗂️ [Dashboard](<${DASH}>)`);
  });

  test("running = 0 and queued = 0 omit both sections and return empty toggle buttons", () => {
    const rows: Row[] = [{ key: "card:blk", title: "Blocked item", where: "⛔ waiting", state: "blocked", at: NOW - 60_000 }];
    const { pages, meta } = renderMasterView(rows, NOW, DASH);
    expect(meta).toEqual({ ...COLLAPSED_META, blockedCount: 1, blockedExpanded: false });
    expect(pages.join("\n")).not.toContain("**Running**");
    expect(pages.join("\n")).not.toContain("**Queued**");
    expect(runningButtons(meta)).toEqual([]);
    expect(queuedButtons(meta)).toEqual([]);
    expect(masterButtons(false, false, true, meta).map((b) => b.customId)).toEqual(["autogrind:off"]);
  });

  test("pageButtons places each section's toggle on its own page (max 3 buttons, never grouping Queued under Running)", () => {
    const collapsedMeta: MasterToggleMeta = { ...COLLAPSED_META, runningCount: 12, queuedCount: 16, blockedCount: 4 };
    const runRow = pageButtons("running", true, false, true, true, collapsedMeta);
    expect(runRow.map((b) => [b.customId, b.label])).toEqual([
      ["mqrun:show", "Show all running (12)"],
      ["maint:pause", "Pause all"],
      ["autogrind:off", "Pause autogrind"],
    ]);
    const queuedRow = pageButtons("queued", false, false, true, true, collapsedMeta);
    expect(queuedRow.map((b) => [b.customId, b.label])).toEqual([["mqqueued:show", "Show all queued (16)"]]);
    const expandedMeta: MasterToggleMeta = { ...collapsedMeta, runningExpanded: true, queuedExpanded: true };
    expect(pageButtons("running", true, false, true, true, expandedMeta).map((b) => [b.customId, b.label])).toEqual([
      ["mqrun:hide", "Hide running"],
      ["maint:pause", "Pause all"],
      ["autogrind:off", "Pause autogrind"],
    ]);
    expect(pageButtons("queued", false, false, true, true, expandedMeta).map((b) => [b.customId, b.label])).toEqual([
      ["mqqueued:hide", "Hide queued"],
    ]);
    expect(runRow.length).toBeLessThanOrEqual(3);
    expect(runRow.some((b) => b.customId.includes("prev") || b.customId.includes("next"))).toBe(false);
  });

  test("expanding Running shows ALL 30 items at once across consecutive <= 1900-char board messages (no page P/K)", () => {
    const rows = [...makeQueued(4), ...makeRunning(30)];
    const v = renderMasterView(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { runningExpanded: true, stackEmoji: EMOJI });
    expect(v.meta).toMatchObject({ runningCount: 30, runningExpanded: true, queuedCount: 4, queuedExpanded: false });
    expect(v.pages.length).toBeGreaterThan(2);
    for (const pg of v.pages) {
      expect(pg.length).toBeLessThanOrEqual(1900);
      expect(isMasterBoard(pg)).toBe(true);
    }
    const joined = v.pages.join("\n");
    expect(joined).toContain("⚙️ **Running** (30)");
    expect(joined).not.toContain("· page ");
    for (let i = 0; i < 30; i++) expect(joined).toContain(`Run ${String(i).padStart(2, "0")}`);
    // Newest at top, oldest at bottom.
    expect(joined.indexOf("Run 29")).toBeLessThan(joined.indexOf("Run 00"));
    // Queued stays collapsed.
    expect(joined).not.toContain("Queued 00");
    // Buttons attach to the final page of Running (the one ending with Run 00).
    const at = buttonsPage(v.pages);
    expect(v.pages[at]).toContain("Run 00");
  });

  test("expanding Queued shows ALL 30 items at once across consecutive <= 1900-char board messages, numbered N..1", () => {
    const rows = [...makeQueued(30), ...makeRunning(6)];
    const v = renderMasterView(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { queuedExpanded: true, stackEmoji: EMOJI });
    expect(v.meta).toMatchObject({ runningCount: 6, runningExpanded: false, queuedCount: 30, queuedExpanded: true });
    expect(v.pages.length).toBeGreaterThan(2);
    for (const pg of v.pages) {
      expect(pg.length).toBeLessThanOrEqual(1900);
      expect(isMasterBoard(pg)).toBe(true);
    }
    const joined = v.pages.join("\n");
    expect(joined).toContain("⏳ **Queued** (30)");
    for (let i = 0; i < 30; i++) expect(joined).toContain(`Queued ${String(i).padStart(2, "0")}`);
    // 30. (newest) at top, 1. (oldest) at bottom.
    expect(joined.indexOf("30. ⏳")).toBeGreaterThan(-1);
    expect(joined.indexOf("1. ⏳")).toBeGreaterThan(joined.indexOf("30. ⏳"));
    // Running stays collapsed on the buttons page.
    expect(joined).not.toContain("Run 00");
    expect(v.pages[buttonsPage(v.pages)]).toContain("⚙️ **Running** (6)");
  });

  test("expanding BOTH Running and Queued simultaneously shows every item under <= 1900 chars per message with no orphan headings", () => {
    const rows = [...makeQueued(22), ...makeRunning(22)];
    const v = renderMasterView(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { runningExpanded: true, queuedExpanded: true, stackEmoji: EMOJI });
    expect(v.meta).toMatchObject({ runningCount: 22, runningExpanded: true, queuedCount: 22, queuedExpanded: true });
    for (const pg of v.pages) {
      expect(pg.length).toBeLessThanOrEqual(1900);
      expect(isMasterBoard(pg)).toBe(true);
      // No page ends with a section heading + rule alone.
      expect(pg.trimEnd().endsWith("———————————")).toBe(false);
    }
    const joined = v.pages.join("\n");
    for (let i = 0; i < 22; i++) {
      expect(joined).toContain(`Queued ${String(i).padStart(2, "0")}`);
      expect(joined).toContain(`Run ${String(i).padStart(2, "0")}`);
    }
    expect(joined.indexOf("Queued 00")).toBeLessThan(joined.indexOf("Run 21"));
    expect(v.pages[buttonsPage(v.pages)]).toContain("Run 00");
  });

  test("runningSummaryLine, queuedSummaryLine and renderStatusReply respect tight limits without overflowing", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ stack: `long-stack-${i}`, host: "rig" as const }));
    const tightRun = runningSummaryLine(many, "https://very-long-dashboard-host.example/reports/firstmate/", undefined, 30);
    expect(tightRun.length).toBeLessThanOrEqual(30);
    const tightQ = queuedSummaryLine(many, "https://very-long-dashboard-host.example/reports/firstmate/", undefined, 30);
    expect(tightQ.length).toBeLessThanOrEqual(30);
    const statusTight = renderStatusReply({
      running: [{ id: 1, label: "job one", since: NOW, place: "<#1>", group: "vertex" }],
      queued: Array.from({ length: 10 }, (_, i) => ({ id: i + 2, label: `queued item ${i}`, since: NOW })),
      max: 4,
      draining: false,
      dash: DASH,
      expanded: false,
      formatAge: () => "1m",
      limit: 260,
    });
    expect(statusTight.content.length).toBeLessThanOrEqual(260);
  });

  test("paginateRunningRows cuts an over-long line with ellipsis so !status pages always fit", () => {
    const pages = paginateRunningRows(["a".repeat(200), "short"], 50);
    expect(pages).toEqual([[`${"a".repeat(49)}…`], ["short"]]);
  });
});

describe("MasterQueueBoard Show All / Hide lifecycle, clean collapse, and safety invariants", () => {
  test("Show all -> Hide for Running and Queued chunks cleanly, deletes ONLY board pages, preserves non-board messages, edits in place when count unchanged, and auto-resets at 0", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-col-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      // Pre-existing non-board FIRSTMATE messages (owner + bot reply): must NEVER be deleted or edited.
      const ownerMsg = f.post("Owner note in FIRSTMATE", "owner");
      const botNote = f.post("✅ Started job foo", "bot");
      let live: LiveJob[] = [
        ...Array.from({ length: 20 }, (_, i) => ({
          id: i + 1,
          title: `Run job ${String(i).padStart(2, "0")} details`,
          channelId: `c${i}`,
          link: MSG,
          state: "running" as const,
          since: NOW - (20 - i) * 60_000,
          stack: i % 2 === 0 ? "vertex" : "discord",
        })),
        ...Array.from({ length: 18 }, (_, i) => ({
          id: 100 + i,
          title: `Queued job ${String(i).padStart(2, "0")} details`,
          channelId: `q${i}`,
          link: MSG,
          state: "queued" as const,
          since: NOW - (18 - i) * 60_000,
          stack: i % 2 === 0 ? "vertex" : "discord",
        })),
      ];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) => pageButtons(section ?? null, includeControls, false, live.some((j) => j.state === "running"), true, meta ?? COLLAPSED_META),
        stackEmoji: EMOJI,
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      const boardMsgs = () => f.list.filter((m) => isMasterBoard(m.content)).reverse();
      const buttonsOnBoard = () => boardMsgs().flatMap((m) => (m.components ?? []) as { customId: string; label: string }[]);

      // 1. Initial render: Queued on page 0, Running on page 1, Stats on page 2 (3 messages).
      await b.refresh();
      expect(b.toggleMeta()).toMatchObject({ runningCount: 20, runningExpanded: false, queuedCount: 18, queuedExpanded: false });
      expect(boardMsgs().length).toBe(3);
      expect(((boardMsgs()[0]?.components ?? []) as { customId: string; label: string }[]).map((c) => [c.customId, c.label])).toEqual([
        ["mqqueued:show", "Show all queued (18)"],
      ]);
      expect(((boardMsgs()[1]?.components ?? []) as { customId: string; label: string }[]).map((c) => [c.customId, c.label])).toEqual([
        ["mqrun:show", "Show all running (20)"],
        ["maint:pause", "Pause all"],
        ["autogrind:off", "Pause autogrind"],
      ]);

      // 2. While collapsed, count changes update labels in place (0 new sends).
      const sendsAfterInit = f.sends.length;
      live = live.filter((j) => j.id !== 1 && j.id !== 100);
      await b.refresh();
      expect(f.sends.length).toBe(sendsAfterInit);
      expect(buttonsOnBoard().filter((c) => c.customId.startsWith("mq")).map((c) => c.label)).toEqual(["Show all queued (17)", "Show all running (19)"]);

      // 3. Expand Running -> chunks across multiple board messages; ALL 19 running jobs visible; Queued stays collapsed.
      const mRunShow = await b.toggleSection("running", "show");
      expect(mRunShow).toMatchObject({ runningCount: 19, runningExpanded: true, queuedCount: 17, queuedExpanded: false });
      const expandedRunPages = boardMsgs();
      expect(expandedRunPages.length).toBeGreaterThan(2);
      const runText = expandedRunPages.map((m) => m.content).join("\n");
      for (let i = 1; i < 20; i++) expect(runText).toContain(`Run job ${String(i).padStart(2, "0")}`);
      expect(runText).not.toContain("Queued job");
      expect(buttonsOnBoard().filter((c) => c.customId.startsWith("mq")).map((c) => c.customId)).toEqual(["mqqueued:show", "mqrun:hide"]);
      expect(b.boardIds()).toEqual(new Set(expandedRunPages.map((m) => m.id)));

      // 4. Rapid duplicate "show" is a no-op (no extra sends or edits).
      const sendsBeforeDup = f.sends.length;
      const editsBeforeDup = f.getEdits();
      await b.toggleSection("running", "show");
      expect(f.sends.length).toBe(sendsBeforeDup);
      expect(f.getEdits()).toBe(editsBeforeDup);

      // 5. Expand Queued while Running stays expanded -> both sections shown in full.
      const mBoth = await b.toggleSection("queued", "show");
      expect(mBoth).toMatchObject({ runningCount: 19, runningExpanded: true, queuedCount: 17, queuedExpanded: true });
      const expandedBothPages = boardMsgs();
      expect(expandedBothPages.length).toBeGreaterThan(expandedRunPages.length);
      const bothText = expandedBothPages.map((m) => m.content).join("\n");
      for (let i = 1; i < 18; i++) expect(bothText).toContain(`Queued job ${String(i).padStart(2, "0")}`);
      for (let i = 1; i < 20; i++) expect(bothText).toContain(`Run job ${String(i).padStart(2, "0")}`);
      expect(buttonsOnBoard().filter((c) => c.customId.startsWith("mq")).map((c) => c.customId)).toEqual(["mqqueued:hide", "mqrun:hide"]);

      // 6. Hide Running -> only Queued remains expanded; zero orphan messages.
      await b.toggleSection("running", "hide");
      expect(b.toggleMeta()).toMatchObject({ runningCount: 19, runningExpanded: false, queuedCount: 17, queuedExpanded: true });
      const qOnlyText = boardMsgs().map((m) => m.content).join("\n");
      expect(qOnlyText).not.toContain("Run job");
      expect(qOnlyText).toContain("Queued job 01");

      // 7. Hide Queued -> collapses cleanly back to 2 board messages; zero orphan board messages; non-board messages untouched!
      await b.toggleSection("queued", "hide");
      expect(b.toggleMeta()).toMatchObject({ runningCount: 19, runningExpanded: false, queuedCount: 17, queuedExpanded: false });
      expect(boardMsgs().length).toBe(3);
      expect(f.list).toContain(ownerMsg);
      expect(f.list).toContain(botNote);
      expect(f.list.length).toBe(5); // exactly ownerMsg + botNote + 3 board messages

      // 8. Small section (2 running jobs): Show -> Hide edits in place with 0 extra sends!
      live = live.filter((j) => j.state === "running").slice(0, 2);
      await b.refresh();
      const sendsSmall = f.sends.length;
      const smallIds = boardMsgs().map((m) => m.id);
      await b.toggleSection("running", "show");
      expect(f.sends.length).toBe(sendsSmall);
      expect(boardMsgs().map((m) => m.id)).toEqual(smallIds);
      expect(boardMsgs()[0]!.content).toContain("Run job");
      await b.toggleSection("running", "hide");
      expect(f.sends.length).toBe(sendsSmall);
      expect(boardMsgs().map((m) => m.id)).toEqual(smallIds);

      // 9. Expand Running then drop to 0 -> auto-resets runningExpanded=false, omits Running & toggle buttons.
      await b.toggleSection("running", "show");
      expect(b.toggleMeta().runningExpanded).toBe(true);
      live = [];
      await b.refresh();
      expect(b.toggleMeta()).toEqual(COLLAPSED_META);
      expect(boardMsgs().map((m) => m.content).join("\n")).not.toContain("**Running**");

      // 10. Verify parseMasterToggle and prefixes.
      expect(parseMasterToggle(`${MQ_RUN_PREFIX}show`)).toEqual({ section: "running", action: "show" });
      expect(parseMasterToggle(`${MQ_QUEUED_PREFIX}hide`)).toEqual({ section: "queued", action: "hide" });
      expect(parseMasterToggle(`${MQ_RUN_PREFIX}next`)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("failed mid-stream post during expand rolls back toggle state and lastMeta (no desync or stuck retry loop)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-fail-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      // 40 running jobs: 2 collapsed pages -> 4 expanded pages (2 incremental appends), so failSendAfter(1) fails mid-stream.
      const live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Job ${i} long description text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta) => masterButtons(false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await b.refresh();
      const collapsedIds = [...b.boardIds()];
      expect(b.toggleMeta().runningExpanded).toBe(false);

      // Simulate Discord failing on the 2nd message of the multi-message expand post.
      f.failSendAfter(1);
      const afterFail = await b.toggleSection("running", "show");
      expect(afterFail.runningExpanded).toBe(false);
      expect(b.toggleMeta().runningExpanded).toBe(false);
      // Old collapsed board remains intact; partial message was cleaned up.
      expect([...b.boardIds()]).toEqual(collapsedIds);
      expect(f.list.filter((m) => isMasterBoard(m.content)).map((m) => m.id).reverse()).toEqual(collapsedIds);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("interleaved alert between board pages triggers clean repost instead of leaving alert wedged mid-board", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-mid-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      const live: LiveJob[] = [{ id: 1, title: "Job 1", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: (m) => m.content.startsWith("🔔"),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });
      await b.refresh();
      expect(f.list.length).toBe(2);
      const oldIds = [...b.boardIds()];
      // Wedge a 🔔 alert between page 0 (f.list[1]) and page 1 (f.list[0]).
      f.list.splice(1, 0, { id: "alert-mid", content: "🔔 Needs you", author: { id: "bot" }, edit: async () => {}, delete: async () => {} });
      await b.refresh();
      // Board reposted contiguously below the alert; old split pages removed; alert untouched.
      expect(f.list.some((m) => m.id === "alert-mid")).toBe(true);
      expect([...b.boardIds()]).not.toEqual(oldIds);
      expect(isMasterBoard(f.list[0]!.content)).toBe(true);
      expect(isMasterBoard(f.list[1]!.content)).toBe(true);
      expect(f.list[2]!.id).toBe("alert-mid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("queuedSummaryLine ignores host counts even when input Row objects carry host", () => {
    const withHosts: Row[] = [
      { key: "card:q1", title: "Q1", where: "<#1>", state: "queued", at: NOW - 60_000, stack: "vertex", host: "rig" },
      { key: "card:q2", title: "Q2", where: "<#2>", state: "queued", at: NOW - 30_000, stack: "discord", host: "boat" },
    ];
    const line = queuedSummaryLine(withHosts, DASH, EMOJI);
    expect(line).toBe(`💬 discord 1 · 📈 vertex 1 → [list](<${DASH}?tab=running>)`);
    expect(line).not.toContain("rig");
    expect(line).not.toContain("boat");
    const { pages } = renderMasterView(withHosts, NOW, DASH, 1900, "⚙️", "", [], "", "", { stackEmoji: EMOJI });
    expect(pages.join("\n")).not.toContain("🖥️");
    expect(pages.join("\n")).not.toContain("⛵");
  });

  test("Running=0 with expanded multi-page Queued places toggle buttons cleanly without Running buttons", () => {
    const rows: Row[] = [...makeQueued(35)];
    const { pages, meta, pageSections, controlsPage } = renderMasterView(rows, NOW, DASH, 1900, "⚙️", "", [], "", "", { queuedExpanded: true, stackEmoji: EMOJI });
    expect(meta).toMatchObject({ runningCount: 0, runningExpanded: false, queuedCount: 35, queuedExpanded: true });
    expect(pages.length).toBeGreaterThanOrEqual(3);
    for (const p of pages) expect(p.length).toBeLessThanOrEqual(1900);
    const qPage = pageSections.indexOf("queued");
    expect(qPage).toBeGreaterThanOrEqual(0);
    expect(qPage).toBeLessThan(pages.length - 1);
    expect(pages[qPage]!).toContain("1. ⏳");
    expect(pageButtons("queued", false, false, false, true, meta).map((b) => b.customId)).toEqual([`${MQ_QUEUED_PREFIX}hide`]);
    expect(controlsPage).toBe(pages.length - 1);
    expect(pageButtons(null, true, false, false, true, meta).map((b) => b.customId)).toEqual(["autogrind:off"]);
  });

  test("queued dropping to 0 while queuedExpanded=true auto-resets queuedExpanded=false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-qzero-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      let live: LiveJob[] = [
        { id: 1, title: "Q job 1", channelId: "c1", link: MSG, state: "queued", since: NOW - 60_000 },
        { id: 2, title: "Q job 2", channelId: "c2", link: MSG, state: "queued", since: NOW - 30_000 },
      ];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta) => masterButtons(false, false, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });
      await b.refresh();
      await b.toggleSection("queued", "show");
      expect(b.toggleMeta()).toMatchObject({ runningCount: 0, runningExpanded: false, queuedCount: 2, queuedExpanded: true });
      live = [];
      await b.refresh();
      expect(b.toggleMeta()).toEqual(COLLAPSED_META);
      expect(f.list.map((m) => m.content).join("\n")).not.toContain("**Queued**");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("partial editPages failure + failed fallback post clears cache so Hide click or next poll resyncs Discord", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-part-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      // One waiting card gives page 1 section="needs" so masterButtons changes on BOTH page 0 and page 1 during toggle.
      writeFileSync(items, JSON.stringify({ items: [{ id: "n1", t: "Need pick", s: "waiting", action: "Pick one", q: MSG }] }));
      const f = fakeChannel("bot");
      const live: LiveJob[] = [
        { id: 1, title: "Small run 1", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 },
        { id: 2, title: "Small run 2", channelId: "c2", link: MSG, state: "running", since: NOW - 30_000 },
      ];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta) => masterButtons(false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });
      await b.refresh();
      expect(f.list.length).toBe(2);
      // Page 0 edits to expanded (writing mqrun:hide), page 1 edit throws, and fallback post also fails.
      f.failEditAfter(1);
      f.failSendAfter(0);
      const afterFail = await b.toggleSection("running", "show");
      expect(afterFail.runningExpanded).toBe(false);
      // Discord page 0 was partially mutated to expanded while memory stayed collapsed.
      const page0 = () => [...f.list].reverse()[0]!;
      expect(page0().content).toContain("Small run 1");
      // Clicking the displayed Hide button must NOT no-op; it must rewrite page 0 back to collapsed.
      const editsBefore = f.getEdits();
      await b.toggleSection("running", "hide");
      expect(f.getEdits()).toBeGreaterThan(editsBefore);
      expect(page0().content).not.toContain("Small run 1");
      expect(page0().content).toContain("→ [list]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cold-start fetchLimit=100 cleans up >40 stale expanded board pages via bulkDelete without touching non-board messages", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-cold-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot", { withBulkDelete: true, youngIds: true });
      const ownerMsg = f.post("Owner note in FIRSTMATE", "owner");
      // Pre-populate 45 stale board pages (oldest first: page 0 has MASTER_HEAD, pages 1..44 start with \u2063).
      f.post("📋 **Master queue** · updated <t:1:t>\nold page 0", "bot");
      for (let i = 1; i < 45; i++) f.post(`\u2063old page ${i}`, "bot");
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => [{ id: 1, title: "Job 1", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }],
        mayBeBelow: () => false,
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });
      await b.refresh();
      expect(f.fetchLimits[0]).toBe(100);
      expect(f.bulkDeletes.length).toBeGreaterThanOrEqual(1);
      // All 45 stale board pages are gone; only ownerMsg + the 2 new collapsed board pages remain.
      expect(f.list).toContain(ownerMsg);
      expect(f.list.length).toBe(3);
      expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("dropMessages deduplicates IDs, chunks >100 young snowflakes into 100-item bulkDelete + single delete tail", async () => {
    const bulkCalls: string[][] = [];
    const singleDeletes: string[] = [];
    const msgs: BoardMsg[] = Array.from({ length: 101 }, (_, i) => {
      const id = youngSnowflake(NOW - 60_000, i + 1);
      return {
        id,
        content: `\u2063p${i}`,
        author: { id: "bot" },
        edit: async () => {},
        delete: async () => { singleDeletes.push(id); },
      };
    });
    // Include duplicate entries to verify Map deduplication.
    const withDupes = [...msgs, msgs[0]!, msgs[50]!, msgs[100]!];
    const ch: BoardChannel = {
      send: async () => msgs[0]!,
      bulkDelete: async (ids) => { bulkCalls.push([...ids]); },
      messages: { fetch: async () => new Map() },
    };
    await dropMessages(ch, withDupes, NOW);
    expect(bulkCalls.length).toBe(1);
    expect(bulkCalls[0]!.length).toBe(100);
    expect(singleDeletes).toEqual([msgs[100]!.id]);
  });
});

describe("!status collapsed/expanded parity (renderStatusReply)", () => {
  test("bounds long queued lists and keeps expanded paged replies <= 1900 chars with stateless target-page buttons", () => {
    const running = Array.from({ length: 30 }, (_, i) => ({
      id: i + 1,
      label: `#job-${i} long running task title text here`,
      since: NOW - i * 1000,
      place: `<#${300 + i}>`,
      group: i % 2 === 0 ? "vertex" : "discord",
    }));
    const queued = Array.from({ length: 40 }, (_, i) => ({
      id: 100 + i,
      label: `#queued-${i} waiting task title text here`,
      since: NOW - i * 1000,
    }));
    const collapsed = renderStatusReply({ running, queued, max: 30, draining: false, dash: DASH, formatAge: () => "3m", stackEmoji: EMOJI });
    expect(collapsed.content.length).toBeLessThanOrEqual(1900);
    expect(collapsed.content).toContain("💬 discord 15 · 📈 vertex 15");
    expect(collapsed.content).toContain("more queued");
    expect(collapsed.buttons).toEqual([{ customId: `${STATUS_RUN_PREFIX}show`, label: "Show running (30)", emoji: "▶️" }]);

    const page0 = renderStatusReply({ running, queued, max: 30, draining: false, dash: DASH, expanded: true, page: 0, formatAge: () => "3m", stackEmoji: EMOJI });
    expect(page0.content.length).toBeLessThanOrEqual(1900);
    expect(page0.content).toContain("(page 1/");
    expect(page0.buttons.map((b) => [b.customId, Boolean(b.disabled)])).toEqual([
      [`${STATUS_RUN_PREFIX}hide`, false],
      [`${STATUS_RUN_PREFIX}prev:0`, true],
      [`${STATUS_RUN_PREFIX}next:1`, false],
    ]);
    expect(parseStatusAction(page0.buttons[2]!.customId)).toEqual({ expanded: true, page: 1 });
  });
});

describe("Master queue per-section collapsible buttons (card master-queue-collapsible-sections)", () => {
  test("every section (Queued, Paused, Needs Check, Blocked, Running, Needs you) gets its own button directly underneath it (no 🚧 Blockers)", () => {
    const rows: Row[] = [
      ...makeQueued(3),
      { key: "card:p1", title: "Paused item", where: "⏸️ paused", state: "paused", at: NOW - 100_000, stack: "discord" },
      { key: "card:c1", title: "Check item", where: "▶️ Restarting: blockers done", state: "check", at: NOW - 90_000, stack: "meta-dev" },
      ...makeRunning(4),
      { key: "card:b1", title: "Blocked item 1", where: "⛔ waiting on CI", state: "blocked", at: NOW - 80_000, stack: "discord" },
      { key: "card:b2", title: "Blocked item 2", where: "⛔ waiting on PR", state: "blocked", at: NOW - 70_000, stack: "vertex" },
      { key: "card:n1", title: "Needs item", where: MSG, state: "needs", at: NOW - 60_000, stack: "discord", steps: ["Approve"] },
    ];
    const top = ["🚧 **PR #99** blocks 2 cards", "🚧 **CI queue** blocks 1 card"];
    const v = renderMasterView(rows, NOW, DASH, 1900, "⚙️", "", top, "", "", { stackEmoji: EMOJI });
    expect(v.pageSections).toEqual(["queued", "paused", "check", "blocked", "running", "needs"]);
    expect(v.controlsPage).toBe(4);
    // Verify top-to-bottom section order: Queued -> Paused -> Needs Check -> Stats -> Blocked -> Running -> Needs you
    const joined = v.pages.join("\n");
    expect(joined).not.toContain("🚧 **Blockers**");
    const headings = [
      "⏳ **Queued**",
      "⏸️ **Paused**",
      "✅ 🔧 🔍 **Needs Check**",
      "📊 **Stats**",
      "⛔ **Blocked**",
      "⚙️ **Running**",
      "✍️ **Needs you**",
    ];
    const positions = headings.map((h) => joined.indexOf(h));
    for (let k = 0; k < positions.length; k++) {
      expect(positions[k]).toBeGreaterThan(-1);
      if (k > 0) expect(positions[k]).toBeGreaterThan(positions[k - 1]!);
    }

    for (let i = 0; i < v.pages.length; i++) {
      const btns = pageButtons(v.pageSections[i]!, i === v.controlsPage, false, true, true, v.meta);
      expect(btns.length).toBeGreaterThanOrEqual(1);
      expect(btns.length).toBeLessThanOrEqual(3);
      if (v.pageSections[i] === "running") {
        expect(btns.map((b) => b.customId)).toEqual([`${MQ_RUN_PREFIX}show`, "maint:pause", "autogrind:off"]);
      }
      if (v.pageSections[i] === "queued") {
        expect(btns.map((b) => b.customId)).toEqual([`${MQ_QUEUED_PREFIX}show`]);
      }
      if (v.pageSections[i] === "blocked") {
        expect(btns.map((b) => b.customId)).toEqual([`${MQ_BLOCKED_PREFIX}show`]);
      }
      if (v.pageSections[i] === "needs") {
        expect(btns.map((b) => b.customId)).toEqual([`${MQ_NEEDS_PREFIX}hide`]);
      }
    }
    expect(v.pages[3]).toContain("⛔ **Blocked** (2)");
    expect(v.pages[3]).not.toContain("Blocked item 1");
    expect(v.pages[4]).toContain("⚙️ **Running** (4)");
    expect(v.pages[5]).toContain("Needs item");
  });

  test("parseMasterToggle and isMasterToggleId recognize all 6 active section prefixes plus legacy mqblockers: stale guard", () => {
    const cases: [string, ToggleSection, "show" | "hide"][] = [
      [`${MQ_RUN_PREFIX}show`, "running", "show"],
      [`${MQ_QUEUED_PREFIX}hide`, "queued", "hide"],
      [`${MQ_PAUSED_PREFIX}show`, "paused", "show"],
      [`${MQ_CHECK_PREFIX}hide`, "check", "hide"],
      [`${MQ_BLOCKED_PREFIX}show`, "blocked", "show"],
      [`${MQ_NEEDS_PREFIX}hide`, "needs", "hide"],
    ];
    for (const [id, section, action] of cases) {
      expect(isMasterToggleId(id)).toBe(true);
      expect(parseMasterToggle(id)).toEqual({ section, action });
    }
    // Pre-deploy mqblockers:* buttons route into the stale-board handler instead of timing out.
    expect(isMasterToggleId("mqblockers:show")).toBe(true);
    expect(isMasterToggleId("mqblockers:hide")).toBe(true);
    expect(parseMasterToggle("mqblockers:show")).toBeUndefined();
    expect(parseMasterToggle("mqblockers:hide")).toBeUndefined();
    expect(isMasterToggleId("autogrind:off")).toBe(false);
    expect(parseMasterToggle("autogrind:off")).toBeUndefined();
    const { fitTokens } = require("../../src/board/runningcollapse.ts");
    expect(fitTokens(["a", "very-long-stack-token"], ["k"], " → x", 16)).toBe("a · … · k → x");
    expect(fitTokens(["very-long-stack-token"], ["keep-host"], " → x", 8)).toBe("… → x");
    expect(fitTokens(["very-long-stack-token"], ["keep-host"], " → long-suffix", 4).length).toBeLessThanOrEqual(4);
  });

  test("MasterQueueBoard toggles Blocked and Needs you independently without affecting Running or Queued", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-indep-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(
        items,
        JSON.stringify({
          items: [
            { id: "blk1", t: "Blocked task", s: "partial" },
            { id: "need1", t: "Owner pick", s: "waiting", action: "Pick A or B", q: MSG },
          ],
        }),
      );
      writeFileSync(join(dir, "receipts", "blk1.json"), JSON.stringify({ card: "blk1", result: "blocked", tsMs: NOW - 60_000, summary: "waiting on CI" }));
      const f = fakeChannel("bot");
      const live: LiveJob[] = [{ id: 1, title: "Run job", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });
      await b.refresh();
      expect(b.toggleMeta()).toMatchObject({ runningExpanded: false, blockedCount: 1, blockedExpanded: false, needsCount: 1, needsExpanded: true });

      const m1 = await b.toggleSection("blocked", "show");
      expect(m1).toMatchObject({ runningExpanded: false, blockedExpanded: true, needsExpanded: true });
      const text1 = f.list.filter((m) => isMasterBoard(m.content)).map((m) => m.content).join("\n");
      expect(text1).toContain("Blocked task");

      const m2 = await b.toggleSection("needs", "hide");
      expect(m2).toMatchObject({ runningExpanded: false, blockedExpanded: true, needsExpanded: false });
      const text2 = f.list.filter((m) => isMasterBoard(m.content)).map((m) => m.content).join("\n");
      expect(text2).toContain("Blocked task");
      expect(text2).not.toContain("Owner pick");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Master queue instant toggle cache & incremental updates (card master-queue-instant-toggle-cache)", () => {
  test("readCards serves unchanged items.json from cache, isolates array mutations, and invalidates on write, rename, corrupt JSON, and delete", () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-rc-"));
    try {
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [{ id: "c1", t: "First", s: "running" }] }));

      const r1 = readCards(items);
      expect(r1?.map((c) => c.id)).toEqual(["c1"]);
      // Mutating returned array must not poison the cached array.
      r1!.push({ id: "injected", t: "Bad", s: "running" });
      expect(readCards(items)?.map((c) => c.id)).toEqual(["c1"]);

      // In-place overwrite invalidates cache.
      writeFileSync(items, JSON.stringify({ items: [{ id: "c1", t: "First", s: "running" }, { id: "c2", t: "Second", s: "planned" }] }));
      expect(readCards(items)?.map((c) => c.id)).toEqual(["c1", "c2"]);

      // Atomic rename invalidates cache even with same byte length.
      const tmp = join(dir, "items.json.tmp");
      writeFileSync(tmp, JSON.stringify({ items: [{ id: "c3", t: "Third", s: "running" }, { id: "c4", t: "Fourth", s: "planned" }] }));
      renameSync(tmp, items);
      expect(readCards(items)?.map((c) => c.id)).toEqual(["c3", "c4"]);

      // Corrupt JSON returns null and does not cache the error.
      writeFileSync(items, "{not-valid-json");
      expect(readCards(items)).toBeNull();
      writeFileSync(items, JSON.stringify({ items: [{ id: "c5", t: "Recovered", s: "running" }] }));
      expect(readCards(items)?.map((c) => c.id)).toEqual(["c5"]);

      // Deleted file returns null and clears cache.
      unlinkSync(items);
      expect(readCards(items)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readReceipts caches per-file stats, isolates Map mutations, handles add/delete/rename/in-place overwrite, and evicts corrupt overwrites", () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-rr-"));
    try {
      const r1 = join(dir, "a.json");
      writeFileSync(r1, JSON.stringify({ card: "a", result: "blocked", tsMs: 1000, summary: "v1" }));

      const m1 = readReceipts(dir);
      expect(m1.get("a")?.summary).toBe("v1");
      // Mutating returned Map must not poison cache.
      m1.set("ghost", { card: "ghost", result: "done", tsMs: 1 });
      expect(readReceipts(dir).has("ghost")).toBe(false);

      // In-place overwrite updates receipt.
      writeFileSync(r1, JSON.stringify({ card: "a", result: "blocked", tsMs: 2000, summary: "v2" }));
      expect(readReceipts(dir).get("a")?.summary).toBe("v2");

      // Atomic rename updates receipt.
      const tmp = join(dir, "a.json.tmp");
      writeFileSync(tmp, JSON.stringify({ card: "a", result: "done", tsMs: 3000, summary: "v3" }));
      renameSync(tmp, r1);
      expect(readReceipts(dir).get("a")?.summary).toBe("v3");

      // New file added.
      const r2 = join(dir, "b.json");
      writeFileSync(r2, JSON.stringify({ card: "b", result: "failed", tsMs: 4000, summary: "err" }));
      expect(readReceipts(dir).get("b")?.summary).toBe("err");

      // Corrupt overwrite of previously valid file evicts stale receipt; persistent bad file stays skipped cleanly.
      writeFileSync(r2, "{broken");
      expect(readReceipts(dir).has("b")).toBe(false);
      expect(readReceipts(dir).has("b")).toBe(false);
      expect(readReceipts(dir).get("a")?.summary).toBe("v3");

      // Delete removes receipt.
      unlinkSync(r1);
      expect(readReceipts(dir).has("a")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("snapshot toggle performs 0 loadOpenMenus and 0 messages.fetch calls, expands incrementally with only M-N sends, and collapses with 0 sends + 1 bulkDelete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-snap-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const asksFile = join(dir, "asks.json");
      writeFileSync(asksFile, JSON.stringify({ sets: [{ id: "s1", channelId: "ch-ask", messageId: "m1", askedAt: NOW - 60_000, questions: [{ text: "Pick?" }], answers: {} }] }));
      let chanInfoCalls = 0;
      const f = fakeChannel("bot", { withBulkDelete: true, youngIds: true });
      const live: LiveJob[] = [
        ...Array.from({ length: 40 }, (_, i) => ({
          id: i + 1,
          title: `Running job ${String(i).padStart(2, "0")} long title text`,
          channelId: `c${i}`,
          link: MSG,
          state: "running" as const,
          since: NOW - (40 - i) * 60_000,
          stack: "vertex",
        })),
        ...Array.from({ length: 5 }, (_, i) => ({
          id: 200 + i,
          title: `Queued job ${i}`,
          channelId: `q${i}`,
          link: MSG,
          state: "queued" as const,
          since: NOW - (5 - i) * 60_000,
          stack: "discord",
        })),
      ];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        stackEmoji: EMOJI,
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
        menus: {
          asksFile,
          guildId: "1",
          chanInfo: async () => {
            chanInfoCalls++;
            return { name: "job-ch", archived: false, trading: false };
          },
        },
      });

      const boardMsgs = () => f.list.filter((m) => isMasterBoard(m.content)).reverse();

      // Cold start populates board and snapshot.
      await b.refresh();
      const collapsedIds = boardMsgs().map((m) => m.id);
      const N = collapsedIds.length;
      expect(N).toBe(3); // Queued, Running, Stats+Needs
      expect(chanInfoCalls).toBe(1);
      const fetchesBeforeToggle = f.fetchLimits.length;
      const sendsBeforeExpand = f.sends.length;
      const bulkBeforeExpand = f.bulkDeletes.length;

      // Track per-message edits on page 0 (Queued — unchanged when Running expands).
      let page0Edits = 0;
      const origPage0Edit = boardMsgs()[0]!.edit;
      boardMsgs()[0]!.edit = async (o) => {
        page0Edits++;
        return origPage0Edit(o);
      };
      // Mutate items.json and receipts/ on disk AFTER refresh(): a snapshot toggle must perform 0 readCards/readReceipts
      // disk reads, so neither the newly written card nor receipt appears until the next full refresh.
      writeFileSync(items, JSON.stringify({ items: [{ id: "disk-only", t: "Disk-only card", s: "partial" }] }));
      writeFileSync(join(dir, "receipts", "disk-only.json"), JSON.stringify({ card: "disk-only", result: "blocked", tsMs: NOW, summary: "disk receipt" }));

      // Expand Running (3 -> 5 pages): 0 chanInfo, 0 messages.fetch, 0 disk reads, 0 page-0 edits, 0 deletes, ONLY M-N sends, existing IDs preserved!
      await b.toggleSection("running", "show");
      const expandedIds = boardMsgs().map((m) => m.id);
      const M = expandedIds.length;
      expect(M).toBeGreaterThan(N);
      expect(chanInfoCalls).toBe(1); // 0 loadOpenMenus calls
      expect(f.fetchLimits.length).toBe(fetchesBeforeToggle); // 0 messages.fetch calls
      expect(page0Edits).toBe(0); // unchanged page 0 not touched
      expect(f.sends.length - sendsBeforeExpand).toBe(M - N); // ONLY M-N trailing pages sent
      expect(f.bulkDeletes.length).toBe(bulkBeforeExpand); // 0 deletes
      expect(expandedIds.slice(0, N)).toEqual(collapsedIds); // existing message IDs kept in place
      expect(boardMsgs().map((m) => m.content).join("\n")).not.toContain("Disk-only card"); // 0 readCards/readReceipts on snapshot toggle

      // Collapse Running (M -> N): 0 chanInfo, 0 messages.fetch, 0 sends, 1 bulkDelete of ONLY M-N trailing IDs!
      const sendsBeforeCollapse = f.sends.length;
      await b.toggleSection("running", "hide");
      expect(chanInfoCalls).toBe(1);
      expect(f.fetchLimits.length).toBe(fetchesBeforeToggle);
      expect(f.sends.length).toBe(sendsBeforeCollapse); // 0 sends on collapse
      expect(boardMsgs().map((m) => m.id)).toEqual(collapsedIds);
      expect(f.bulkDeletes.length).toBe(bulkBeforeExpand + 1);
      expect(f.bulkDeletes.at(-1)!.sort()).toEqual(expandedIds.slice(N).sort());

      // Non-mayBeBelow onMessage() resets boardPos (so next toggle fetches & moves below the owner message)
      // while preserving this.snapshot (still 0 chanInfo / 0 disk reads until the next full refresh).
      const chatter = f.post("Owner chatter", "owner");
      b.onMessage(chatter);
      b.stop();
      await b.toggleSection("running", "show");
      expect(chanInfoCalls).toBe(1); // snapshot preserved across onMessage()
      expect(boardMsgs().map((m) => m.content).join("\n")).not.toContain("Disk-only card");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("below_allowed alert below board: expand falls back to full repost (never wedges alert), collapse shrinks in place cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-below-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot", { withBulkDelete: true, youngIds: true });
      const live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Run ${i} long text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: (m) => m.content.startsWith("🔔"),
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await b.refresh();
      // A 🔔 alert lands below the board and notifies onMessage -> boardPos downgrades to below_allowed.
      const alert1 = f.post("🔔 Needs you ping", "bot");
      b.onMessage(alert1);

      // Expand while below_allowed: MUST NOT append below alert1 (which would wedge alert1 mid-board); must repost contiguously below alert1.
      const fetchesBefore = f.fetchLimits.length;
      await b.toggleSection("running", "show");
      expect(f.fetchLimits.length).toBeGreaterThan(fetchesBefore);
      const expandedCount = f.list.filter((m) => isMasterBoard(m.content)).length;
      expect(expandedCount).toBeGreaterThan(2);
      const alertIdx = f.list.findIndex((m) => m.id === alert1.id);
      expect(alertIdx).toBe(expandedCount); // all expanded board pages sit contiguously below alert1
      for (let i = 0; i < expandedCount; i++) expect(isMasterBoard(f.list[i]!.content)).toBe(true);

      // Another 🔔 alert lands below the now-expanded 4-page board -> below_allowed.
      const alert2 = f.post("🔔 Second ping", "bot");
      b.onMessage(alert2);
      const fetchesBeforeCollapse = f.fetchLimits.length;
      const sendsBeforeCollapse = f.sends.length;

      // Collapse while below_allowed (M < N): skips messages.fetch, 0 sends, trims trailing pages, keeps alert2 at bottom!
      await b.toggleSection("running", "hide");
      expect(f.fetchLimits.length).toBe(fetchesBeforeCollapse);
      expect(f.sends.length).toBe(sendsBeforeCollapse);
      expect(f.list[0]!.id).toBe(alert2.id);
      expect(isMasterBoard(f.list[1]!.content)).toBe(true);
      expect(isMasterBoard(f.list[2]!.content)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("onMessage arriving mid-await prevents stale strict_bottom promotion and heals interleave", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-race-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      const live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Run ${i} long text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      let injectOwnerOnFetch = true;
      const origFetch = f.ch.messages.fetch;
      let boardRef!: MasterQueueBoard;
      f.ch.messages.fetch = async (o) => {
        const res = await origFetch(o);
        if (injectOwnerOnFetch) {
          injectOwnerOnFetch = false;
          // Owner posts AFTER fetch snapshot is taken, BEFORE refresh commits boardPos.
          const ownerMsg = f.post("owner message mid-fetch", "owner");
          boardRef.onMessage(ownerMsg);
        }
        return res;
      };
      boardRef = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      // Cold start posts 2 pages, then mid-fetch owner message arrives during a second refresh.
      injectOwnerOnFetch = false;
      await boardRef.refresh();
      injectOwnerOnFetch = true;
      await boardRef.refresh();
      boardRef.stop(); // clear debounced move timer so we directly test toggleSection's boardPos

      // Next toggle MUST NOT skip fetch (boardPos stayed "unknown" due to mid-fetch epoch bump); reposts below owner message!
      const fetchesBefore = f.fetchLimits.length;
      await boardRef.toggleSection("running", "show");
      expect(f.fetchLimits.length).toBeGreaterThan(fetchesBefore);
      const expandedCount = f.list.filter((m) => isMasterBoard(m.content)).length;
      expect(expandedCount).toBeGreaterThan(2);
      const ownerIdx = f.list.findIndex((m) => m.content === "owner message mid-fetch");
      expect(ownerIdx).toBe(expandedCount); // all expanded pages sit contiguously below the owner message
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("1st-send failure rolls back cleanly, edit-after-append failure cleans up appended pages and reposts, and manually deleted page self-heals on toggle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-heal-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      const live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Run ${i} long text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      const boardMsgs = () => f.list.filter((m) => isMasterBoard(m.content)).reverse();
      await b.refresh();
      const initIds = boardMsgs().map((m) => m.id);

      // 1. 1st-send failure during expand aborts cleanly with old board intact.
      f.failSendAfter(0);
      const rFail = await b.toggleSection("running", "show");
      expect(rFail.runningExpanded).toBe(false);
      expect(boardMsgs().map((m) => m.id)).toEqual(initIds);

      // 2. Edit fails AFTER incremental appends succeeded: appended pages are dropped and full repost succeeds cleanly with no orphans.
      f.failEditAfter(0);
      const rEditFail = await b.toggleSection("running", "show");
      expect(rEditFail.runningExpanded).toBe(true);
      const expandedCount = boardMsgs().length;
      expect(expandedCount).toBeGreaterThan(2);
      expect(f.list.length).toBe(expandedCount); // zero orphan pages left behind

      // 3. Manually deleted board page (simulated by failing edit on page 0 and removing it from channel): toggle Hide self-heals via fetch + repost.
      const doomed = boardMsgs()[0]!;
      doomed.edit = async () => { throw new Error("Unknown Message"); };
      f.list.splice(f.list.indexOf(doomed), 1);
      const rHeal = await b.toggleSection("running", "hide");
      expect(rHeal.runningExpanded).toBe(false);
      expect(boardMsgs().length).toBe(2);
      expect(f.list.length).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("head and foot updated timestamps stay identical across ageOnly polls + snapshot toggle, and schedule() invalidates snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-ts-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [{ id: "n1", t: "Need pick", s: "waiting", action: "Pick", q: MSG }] }));
      const f = fakeChannel("bot");
      let now = NOW;
      let noticeText = "Initial notice";
      const live: LiveJob[] = [
        { id: 1, title: "Q job 1", channelId: "c1", link: MSG, state: "queued", since: NOW - 60_000 },
        ...Array.from({ length: 20 }, (_, i) => ({
          id: 10 + i,
          title: `Run ${i} long text`,
          channelId: `r${i}`,
          link: MSG,
          state: "running" as const,
          since: NOW - 60_000,
        })),
      ];
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        notice: () => noticeText,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => now,
      });

      const stampOf = (s: string) => s.match(/updated <t:(\d+):t>/)?.[1];
      const boardMsgs = () => f.list.filter((m) => isMasterBoard(m.content)).reverse();

      await b.refresh();
      const t0 = String(Math.floor(NOW / 1000));
      expect(stampOf(boardMsgs()[0]!.content)).toBe(t0);
      expect(stampOf(boardMsgs().at(-1)!.content)).toBe(t0);

      // Advance 5 min (< AGE_REPOST_MS): poll hits ageOnly no-op; snapshot.fetchedAt updates, renderAt stays NOW.
      now += 5 * 60_000;
      await b.refresh();
      expect(stampOf(boardMsgs()[0]!.content)).toBe(t0);
      expect(stampOf(boardMsgs().at(-1)!.content)).toBe(t0);

      // Snapshot toggle expands Running (page 0 stays skipped, last page appended with renderAt = t0): head and foot stamps match!
      await b.toggleSection("running", "show");
      expect(stampOf(boardMsgs()[0]!.content)).toBe(t0);
      expect(stampOf(boardMsgs().at(-1)!.content)).toBe(t0);

      // External schedule() (e.g. Pause/Autogrind) invalidates snapshot so the next toggle picks up new notice immediately.
      noticeText = "Updated pause notice";
      b.schedule(60_000, true);
      b.stop();
      await b.toggleSection("running", "hide");
      expect(boardMsgs()[0]!.content).toContain("Updated pause notice");

      // Snapshot older than SNAPSHOT_TTL_MS forces a fresh data load on toggle.
      noticeText = "Expired TTL notice";
      now += SNAPSHOT_TTL_MS + 1_000;
      await b.toggleSection("running", "show");
      expect(boardMsgs()[0]!.content).toContain("Expired TTL notice");
      const tFinal = String(Math.floor(now / 1000));
      expect(stampOf(boardMsgs()[0]!.content)).toBe(tFinal);
      expect(stampOf(boardMsgs().at(-1)!.content)).toBe(tFinal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mayBeBelow alert arriving mid-multi-page send sets boardPos unknown so next toggle fetches and heals interleave", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-midsend-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      const live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Job ${i} long description text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      let boardRef!: MasterQueueBoard;
      let injectOnSend = false;
      const origSend = f.ch.send;
      f.ch.send = async (o) => {
        const m = await origSend(o);
        if (injectOnSend) {
          injectOnSend = false;
          const midAlert = f.post("🔔 Mid-send alert", "bot");
          boardRef.onMessage(midAlert);
        }
        return m;
      };
      boardRef = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: (m) => m.content.startsWith("🔔"),
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await boardRef.refresh();
      injectOnSend = true;
      // Expand 2 -> 4 pages (2 sends): midAlert lands between the 1st and 2nd appended message while sending === true.
      await boardRef.toggleSection("running", "show");
      boardRef.stop();

      // Because sending === true caused onMessage to mark boardPos="unknown", collapse MUST NOT skip fetch and MUST heal the interleave!
      const fetchesBefore = f.fetchLimits.length;
      await boardRef.toggleSection("running", "hide");
      expect(f.fetchLimits.length).toBeGreaterThan(fetchesBefore);
      expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(2);
      // Both collapsed board pages sit contiguously below midAlert (indices 0 and 1, alert at index 2).
      expect(isMasterBoard(f.list[0]!.content)).toBe(true);
      expect(isMasterBoard(f.list[1]!.content)).toBe(true);
      expect(f.list[2]!.content).toBe("🔔 Mid-send alert");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("non-fast-path M < N shrink deletes each excess page strictly once (no double-delete) and preserves strict_bottom", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-nodupdel-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot", { withBulkDelete: true, youngIds: true });
      let live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Job ${i} long description text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      const deletedOnce = new Set<string>();
      let doubleDeletes = 0;
      const origBulk = f.ch.bulkDelete!;
      f.ch.bulkDelete = async (ids: string[]) => {
        for (const id of ids) {
          if (deletedOnce.has(id)) {
            doubleDeletes++;
            throw new Error("10008 Unknown Message");
          }
          deletedOnce.add(id);
        }
        return origBulk(ids);
      };
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await b.refresh();
      await b.toggleSection("running", "show"); // 2 -> 4 pages
      expect(f.list.length).toBe(4);

      // Full refresh shrinks 4 -> 2 pages via fetchChannelState path (mine contains all 4 pages).
      live = live.slice(0, 2);
      await b.refresh();
      expect(f.list.length).toBe(2);
      expect(doubleDeletes).toBe(0);

      // Because boardPos stayed strict_bottom, next toggle still skips messages.fetch!
      const fetchesBefore = f.fetchLimits.length;
      await b.toggleSection("running", "hide");
      expect(f.fetchLimits.length).toBe(fetchesBefore);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mid-fetch mayBeBelow alert during M > N expand forces fallback repost instead of wedging alert mid-board", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-midfetch-alert-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      let live: LiveJob[] = [{ id: 1, title: "Job 1", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }];
      let boardRef!: MasterQueueBoard;
      let injectAlertOnFetch = false;
      const origFetch = f.ch.messages.fetch;
      f.ch.messages.fetch = async (o) => {
        const res = await origFetch(o);
        if (injectAlertOnFetch) {
          injectAlertOnFetch = false;
          const alert = f.post("🔔 Mid-fetch alert", "bot");
          boardRef.onMessage(alert);
        }
        return res;
      };
      boardRef = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: (m) => m.content.startsWith("🔔"),
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await boardRef.refresh();
      await boardRef.toggleSection("running", "show");
      // Now expand via full refresh (2 -> 4 pages) while a 🔔 alert arrives mid-fetch.
      live = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Job ${i} long description text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      injectAlertOnFetch = true;
      await boardRef.refresh();

      const boardCount = f.list.filter((m) => isMasterBoard(m.content)).length;
      expect(boardCount).toBe(4);
      // All 4 board pages sit contiguously below the alert (indices 0..3); alert is at index 4 (never wedged!).
      expect(f.list.findIndex((m) => m.content === "🔔 Mid-fetch alert")).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M > N edit failure with failed rollback drop passes orphans to fallbackRepost and retries cleanup", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-orphan-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      let live: LiveJob[] = [{ id: 1, title: "Job 1", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }];
      const origSend = f.ch.send;
      let failFirstDeleteOnce = false;
      f.ch.send = async (o) => {
        const m = await origSend(o);
        if (failFirstDeleteOnce) {
          failFirstDeleteOnce = false;
          const origDel = m.delete;
          let failedOnce = false;
          m.delete = async () => {
            if (!failedOnce) {
              failedOnce = true;
              throw new Error("transient delete failure");
            }
            return origDel();
          };
        }
        return m;
      };
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await b.refresh();
      await b.toggleSection("running", "show");
      live = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Job ${i} long description text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      failFirstDeleteOnce = true;
      f.failEditAfter(0);
      await b.refresh();

      // Fallback repost retried deleting the orphan appended message -> exact 4 board pages, 0 orphans!
      expect(f.list.length).toBe(4);
      expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("delayed Gateway MessageCreate with older snowflake and failed M < N drop both reset boardPos and self-heal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-sf-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot", { youngIds: true });
      const live: LiveJob[] = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        title: `Job ${i} long description text`,
        channelId: `c${i}`,
        link: MSG,
        state: "running" as const,
        since: NOW - i * 60_000,
      }));
      const b = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => live,
        mayBeBelow: (m) => m.content.startsWith("🔔"),
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      await b.refresh();
      await b.toggleSection("running", "show"); // 4 pages with snowflakes seq 1..4

      // 1. Delayed Gateway event for a 🔔 alert whose snowflake is older than the last sent board page!
      const olderId = youngSnowflake(NOW - 120_000, 1);
      f.list.splice(1, 0, { id: olderId, content: "🔔 Delayed wedged alert", author: { id: "bot" }, edit: async () => {}, delete: async () => {} });
      b.onMessage({ id: olderId, content: "🔔 Delayed wedged alert", author: { id: "bot" } });
      b.stop();

      const fetchesBefore = f.fetchLimits.length;
      await b.toggleSection("running", "hide");
      expect(f.fetchLimits.length).toBeGreaterThan(fetchesBefore);
      expect(f.list.findIndex((m) => m.id === olderId)).toBe(2); // healed: both board pages sit below alert

      // 2. Failed trailing delete on M < N sets boardPos = "unknown" so next toggle fetches and cleans up the zombie page.
      await b.toggleSection("running", "show"); // 4 pages at strict_bottom
      const zombie = f.list[0]!; // newest board page (trailing page 3)
      const origDel = zombie.delete;
      let failOnce = true;
      zombie.delete = async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("delete failed once");
        }
        return origDel();
      };
      await b.toggleSection("running", "hide"); // trailing delete fails once -> boardPos resets to unknown
      const fetchesBeforeZombieHeal = f.fetchLimits.length;
      await b.toggleSection("running", "show"); // fetches, sees zombie, cleans it up cleanly
      expect(f.fetchLimits.length).toBeGreaterThan(fetchesBeforeZombieHeal);
      expect(f.list.filter((m) => isMasterBoard(m.content)).length).toBe(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("schedule() called mid-refresh prevents stale pre-schedule data from repopulating this.snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mq-snap-race-"));
    try {
      mkdirSync(join(dir, "receipts"));
      const items = join(dir, "items.json");
      writeFileSync(items, JSON.stringify({ items: [] }));
      const f = fakeChannel("bot");
      let noticeText = "Before pause";
      let boardRef!: MasterQueueBoard;
      let callScheduleOnFetch = false;
      const origFetch = f.ch.messages.fetch;
      f.ch.messages.fetch = async (o) => {
        const res = await origFetch(o);
        if (callScheduleOnFetch) {
          callScheduleOnFetch = false;
          noticeText = "After pause";
          boardRef.schedule(60_000, true);
          boardRef.stop();
        }
        return res;
      };
      boardRef = new MasterQueueBoard({
        getChannel: async () => f.ch,
        botId: () => "bot",
        jobs: () => [{ id: 1, title: "Job 1", channelId: "c1", link: MSG, state: "running", since: NOW - 60_000 }],
        notice: () => noticeText,
        mayBeBelow: () => false,
        components: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls = true) =>
          pageButtons(section ?? null, includeControls, false, true, true, meta ?? COLLAPSED_META),
        itemsFile: items,
        receiptsDir: join(dir, "receipts"),
        stateFile: join(dir, "mq.json"),
        dash: DASH,
        log: () => {},
        now: () => NOW,
      });

      callScheduleOnFetch = true;
      await boardRef.refresh();
      // Snapshot was invalidated mid-refresh by schedule(): next toggle MUST reload fresh "After pause" notice!
      await boardRef.toggleSection("running", "show");
      expect(f.list.map((m) => m.content).join("\n")).toContain("After pause");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
