import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { botRows, cardRows, MasterQueueBoard, type McCard, type Receipt } from "../../src/board/masterqueue.ts";
import { loadOpenMenus, NeedsYouBoard, type BoardChannel } from "../../src/board/needsyou.ts";

const NOW = Date.parse("2026-12-28T05:00:00Z");
const HOUR = 3_600_000;
const DASH = "https://dash.example/";
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function folder(items: McCard[]): { dir: string; itemsFile: string; asksFile: string } {
  const dir = mkdtempSync(join(tmpdir(), "board-turns-"));
  dirs.push(dir);
  mkdirSync(join(dir, "receipts"));
  writeFileSync(join(dir, "items.json"), JSON.stringify({ items }));
  writeFileSync(join(dir, "asks.json"), JSON.stringify({ sets: [], closed: [] }));
  return { dir, itemsFile: join(dir, "items.json"), asksFile: join(dir, "asks.json") };
}

/** A channel whose answers are ready at once, as with a warm cache: an `await` on it gives no turn back. */
function readyChannel(): BoardChannel {
  let n = 0;
  return {
    send: async (o) => ({ id: String(++n), content: o.content, author: { id: "bot" }, edit: async () => {}, delete: async () => {} }),
    messages: { fetch: async () => new Map() },
  };
}

/** Turns of the event loop that pass while `work` runs. */
async function turnsDuring(work: () => Promise<unknown>): Promise<number> {
  let turns = 0;
  let counting = true;
  const count = (): void => { if (!counting) return; turns++; setImmediate(count); };
  setImmediate(count);
  await work();
  counting = false;
  return turns;
}

/** 3,000 cards that finished days ago, each with a job; two that run; one that finished an hour ago. */
const manyCards = (): McCard[] => [
  ...Array.from({ length: 3_000 }, (_, i) => ({ id: `old-${i}`, t: `Old ${i}`, s: "done", job: `wB:p${i}`, cts: NOW - 72 * HOUR })),
  { id: "run-1", t: "Run one", s: "running", job: "wB:pR1", cts: NOW - HOUR },
  { id: "run-2", t: "Run two", s: "running", job: "wB:pR2", cts: NOW - HOUR },
  { id: "new-done", t: "Just done", s: "done", job: "wB:pD1", cts: NOW - HOUR },
];

describe("board redraws give the event loop back (card bot-board-redraw-minute-stall)", () => {
  test("one Master queue redraw takes several turns, and looks up the panes of shown cards only", async () => {
    const f = folder(manyCards());
    const asked: string[] = [];
    const board = new MasterQueueBoard({
      getChannel: async () => channel, botId: () => "bot", jobs: () => [], mayBeBelow: () => false, itemsFile: f.itemsFile,
      receiptsDir: join(f.dir, "receipts"), stateFile: join(f.dir, "mq.json"), dash: DASH, log: () => {}, now: () => NOW,
      resolvers: { guild: "1", job: (job) => { asked.push(job); return { tab: job }; }, channel: () => undefined },
    });
    const channel = readyChannel();
    expect(await turnsDuring(() => board.refresh())).toBeGreaterThanOrEqual(3);
    expect([...new Set(asked)].sort()).toEqual(["wB:pD1", "wB:pR1", "wB:pR2"]);
    expect(asked.length).toBeLessThan(30);
  });

  test("one Needs-you refresh takes several turns", async () => {
    const f = folder(manyCards());
    const channel = readyChannel();
    const board = new NeedsYouBoard({
      getChannel: async () => channel, botId: () => "bot", itemsFile: f.itemsFile, stateFile: join(f.dir, "needs.json"), dash: DASH, log: () => {}, now: () => NOW,
      alertsOnly: true, asksFile: f.asksFile, chanInfo: async () => null, guildId: "1",
    });
    expect(await turnsDuring(() => board.refresh())).toBeGreaterThanOrEqual(6);
  });

  test("a menu answered elsewhere is closed in the turn of that decision", async () => {
    // The owner answered set `a` in another channel after set `s` was asked: the audit closes `s`.
    const q = { id: "q", question: "Which route should the import job take today?", options: ["Take the first route", "Take the second route"] };
    const s = { setId: "s", card: "c", channelId: "c1", questions: [q], createdAt: NOW - HOUR, messageIds: { "0": "101" } };
    const a = { ...s, setId: "a", channelId: "c2", messageIds: { "0": "102" }, answered: true, answeredAt: NOW - HOUR / 2, answers: { q: ["Take the first route"] } };
    const f = folder([{ id: "c", t: "Import job", s: "running" }]);
    writeFileSync(f.asksFile, JSON.stringify({ sets: [s], closed: [a] }));
    let turn = 0;
    let readAt = -1;
    const closedAt: { ids: string[]; turn: number }[] = [];
    const channel = readyChannel();
    const board = new NeedsYouBoard({
      getChannel: async () => channel, botId: () => "bot", itemsFile: f.itemsFile, stateFile: join(f.dir, "needs.json"), dash: DASH, log: () => {}, now: () => NOW,
      alertsOnly: true, asksFile: f.asksFile, chanInfo: async () => ({ name: "x", archived: false, trading: false }), guildId: "1",
      steps: () => { if (readAt < 0) readAt = turn; return []; },
      closeMenus: async (ids) => { closedAt.push({ ids, turn }); return ids; },
    });
    let counting = true;
    const count = (): void => { if (!counting) return; turn++; setImmediate(count); };
    setImmediate(count);
    await board.refresh();
    counting = false;
    expect(closedAt.map((c) => c.ids)).toEqual([["s"]]);
    expect(closedAt[0]!.turn - readAt).toBe(1); // the menus are read one turn after the steps
  });

  test("a menu that is answered while the refresh waits is no open row", async () => {
    const f = folder([]);
    const set = (id: string) => ({ setId: id, channelId: "c1", questions: [{ id: "q", question: `Question ${id}?` }], createdAt: NOW - HOUR, messageIds: { "0": `10${id.length}` } });
    const [first, second] = [set("a"), set("bb")];
    writeFileSync(f.asksFile, JSON.stringify({ sets: [first, second], closed: [] }));
    const rows = await loadOpenMenus({
      asksFile: f.asksFile, guildId: "1", chanInfo: async () => ({ name: "x", archived: false, trading: false }),
      steps: async () => { // the owner answers `a` now
        writeFileSync(f.asksFile, JSON.stringify({ sets: [second], closed: [{ ...first, answered: true, answers: { q: ["Yes"] } }] }));
        return [];
      },
    }, [], undefined, NOW);
    expect(rows.map((r) => r.label)).toEqual(["Question bb?"]);
  });
});

describe("rows of finished cards", () => {
  const card: McCard = { id: "c", t: "Card", s: "done", job: "wB:p1", cts: NOW - 13 * HOUR };
  const rowsOf = (cards: McCard[], receipts = new Map<string, Receipt>()) => cardRows(cards, receipts, NOW, DASH).map((r) => [r.key, r.state]);
  test("a card shows for 12 h after its receipt, else after its last change", () => {
    expect(rowsOf([card])).toEqual([]);
    expect(rowsOf([{ ...card, cts: NOW - 11 * HOUR }])).toEqual([["card:c", "done"]]);
    expect(rowsOf([card], new Map([["c", { card: "c", result: "done", tsMs: NOW - HOUR }]]))).toEqual([["card:c", "done"]]);
    expect(rowsOf([{ ...card, cts: NOW - HOUR }], new Map([["c", { card: "c", result: "done", tsMs: NOW - 13 * HOUR }]]))).toEqual([]);
    expect(rowsOf([{ ...card, cts: undefined }])).toEqual([]);
  });
  test("a bot job links its card by the channel lookup, and by the full lookup when there is no other", () => {
    const job = { id: 1, title: "Job", channelId: "200000000000000001", state: "running" as const, since: NOW };
    const card200 = (res: Parameters<typeof botRows>[3]) => botRows([job], [], NOW, res, [card], DASH)[0]?.card;
    expect(card200({ job: () => undefined, channel: () => job.channelId })).toBe(`${DASH}?item=c`);
    expect(card200({ job: () => ({ channelId: job.channelId }) })).toBe(`${DASH}?item=c`);
  });
});
