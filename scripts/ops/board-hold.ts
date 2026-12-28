/**
 * How long do board redraws hold the bot? (card bot-board-redraw-minute-stall). Run on the rig.
 *   bun scripts/ops/board-hold.ts              one minute of board work, 5 times, on the real files with fake Discord objects
 *   bun scripts/ops/board-hold.ts --live 420   GET /health of the live bot each 100 ms for 420 s; prints each hold over 250 ms
 * It writes only to a temp folder and posts nothing.
 */
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { MasterQueueBoard, readCards, type Resolvers } from "../../src/board/masterqueue.ts";
import { answeredAtByMenu, NeedsYouBoard, openMenuMsgIds, setOwnerStepSource, type BoardChannel, type BoardMsg, type MenuSource } from "../../src/board/needsyou.ts";
import { renderStackSubQueue } from "../../src/board/stackqueue.ts";
import { STATE_DIR } from "../../src/config.ts";
import { refreshSecretValues } from "../../src/core/redact.ts";
import { nextTurn } from "../../src/core/turns.ts";
import { JobPlaces } from "../../src/main/job-places.ts";
import type { MirrorEntry, RigHerdr } from "../../src/mirror/mirror-types.ts";
import { loadCatalog } from "../../src/router/stackcatalog.ts";
import { seedSecretValuesForTests } from "../../src/security/secrets.ts";

const HEALTH = "http://127.0.0.1:47821/health";

async function live(secs: number): Promise<void> {
  const slow: { at: number; ms: number }[] = [];
  const asked: Promise<void>[] = [];
  const end = Date.now() + secs * 1000;
  while (Date.now() < end) {
    const at = Date.now();
    asked.push(fetch(HEALTH).then((r) => r.text(), () => "").then(() => { const ms = Date.now() - at; if (ms >= 250) slow.push({ at, ms }); }));
    await Bun.sleep(100);
  }
  await Promise.all(asked);
  // Requests sent during one hold all end with it: the first one shows its length.
  const holds: { at: number; ms: number }[] = [];
  for (const s of slow.sort((a, b) => a.at - b.at)) {
    const last = holds.at(-1);
    if (!last || s.at > last.at + last.ms + 50) holds.push(s);
  }
  for (const h of holds) console.log(`${new Date(h.at).toISOString().slice(11, 21)} ${h.ms} ms`);
  const over = (ms: number) => holds.filter((h) => h.ms > ms).length;
  console.log(`${secs} s: ${over(250)} holds over 250 ms, ${over(500)} over 500 ms, ${over(1000)} over 1 s, ${over(3000)} over 3 s; longest ${Math.max(0, ...holds.map((h) => h.ms))} ms`);
}

function fakeChannel(): BoardChannel {
  const msgs = new Map<string, BoardMsg>();
  return {
    send: async (o) => {
      await Bun.sleep(30);
      const m: BoardMsg = {
        id: String(10n ** 18n + BigInt(msgs.size + 1)), content: o.content, author: { id: "me" },
        edit: async (e) => { await Bun.sleep(30); m.content = e.content; },
        delete: async () => { msgs.delete(m.id); },
      };
      msgs.set(m.id, m);
      return m;
    },
    messages: { fetch: async () => { await Bun.sleep(30); return new Map([...msgs].reverse()); } },
  };
}

function rigHerdr(): RigHerdr {
  const run = (...cmd: string[]) => Bun.spawnSync(cmd).stdout.toString();
  return { at: Date.now(), panes: run("herdr", "pane", "list"), tabs: run("herdr", "tab", "list"), ps: run("ps", "-eo", "args") };
}

async function bench(): Promise<void> {
  const mc = join(homedir(), "Documents/reports/web/chief");
  const itemsFile = join(mc, "items.json");
  const tmp = mkdtempSync(join(tmpdir(), "board-hold-"));
  const asksFile = join(tmp, "asks.json");
  copyFileSync(join(STATE_DIR, "asks.json"), asksFile);
  copyFileSync(join(STATE_DIR, "needs-you-state.json"), join(tmp, "needs-you-state.json")); // else every card sends an alert
  setOwnerStepSource(() => openMenuMsgIds(asksFile), () => answeredAtByMenu(asksFile));
  // The bot reads the secret values outside the event loop.
  seedSecretValuesForTests([]);
  refreshSecretValues([]);

  const entries = JSON.parse(readFileSync(join(STATE_DIR, "agents.json"), "utf8")) as MirrorEntry[];
  const { stacks } = loadCatalog();
  const herdr = rigHerdr();
  const places = new JobPlaces({ stateDir: STATE_DIR, entries: () => entries, herdr: () => herdr });
  let lookups = 0;
  const resolvers: Resolvers = {
    guild: "1",
    job: (job) => { lookups++; return places.place(job); },
    channel: (job) => places.channel(job),
    areaStack: (area) => stacks.find((s) => [area.toLowerCase().trim(), area.toLowerCase().split(":")[0]!.trim()].some((x) => x === s.name || s.areas?.some((y) => y.toLowerCase() === x)))?.name,
  };
  const menus: MenuSource = { asksFile, guildId: "1", chanInfo: async () => ({ name: "x", archived: false, trading: false }) };
  const shared = { botId: () => "me", itemsFile, dash: "https://dash.example/", log: () => {}, guildId: "1" };
  let stackBoards: Promise<unknown> = Promise.resolve();
  const masterChannel = fakeChannel();
  const needsChannel = fakeChannel();
  const master = new MasterQueueBoard({
    ...shared, getChannel: async () => masterChannel, jobs: () => [], mayBeBelow: () => false, receiptsDir: join(mc, "receipts"), stateFile: join(tmp, "master-queue.json"), menus, resolvers,
    // As in main.ts: each stack thread redraws its own board in its own turn.
    onRows: () => { stackBoards = Promise.all(stacks.map(async (s) => { await nextTurn(); renderStackSubQueue({ stack: s.name, cards: readCards(itemsFile) ?? [], res: resolvers, dash: shared.dash }); })); },
  });
  const needs = new NeedsYouBoard({ ...shared, getChannel: async () => needsChannel, stateFile: join(tmp, "needs-you-state.json"), alertsOnly: true, paused: () => true, asksFile, chanInfo: menus.chanInfo });

  const holds: number[] = [];
  let last = performance.now();
  const beat = setInterval(() => { const t = performance.now(); holds.push(t - last - 5); last = t; }, 5);
  for (let round = 1; round <= 5; round++) {
    await Bun.sleep(1_500);
    holds.length = 0;
    lookups = 0;
    last = performance.now();
    const started = last;
    master.schedule(0);
    needs.schedule(0);
    await Bun.sleep(20);
    await needs.idle();
    await master.idle();
    await stackBoards;
    await Bun.sleep(20);
    const longest = holds.sort((a, b) => b - a).slice(0, 4).map((x) => x.toFixed(0)).join(", ");
    console.log(`redraw ${round}: longest holds ${longest} ms; ${(performance.now() - started - 40).toFixed(0)} ms in total; ${lookups} pane lookups`);
  }
  clearInterval(beat);
  rmSync(tmp, { recursive: true, force: true });
}

if (process.argv[2] === "--live") await live(Number(process.argv[3] ?? 420));
else await bench();
