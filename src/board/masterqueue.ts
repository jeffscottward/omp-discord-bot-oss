/**
 * 📋 Master queue (owner 2026-10-23, "where is my master queue report"): one live board in the FIRSTMATE
 * channel that lists EVERY job: bot runs in any channel (src/queue.ts) plus FIRSTMATE cards that carry a
 * `job` field (Herdr side sessions, units) and their worker receipts.
 *
 * Submodules (all re-exported here for backwards compatibility):
 * - `src/masterqueue-types.ts`: leaf types and pure card/Herdr helpers
 * - `src/masterqueue-store.ts`: cached items/receipts/bot-counts disk readers
 * - `src/masterqueue-render.ts`: pure row builders, pagination, layout, and message helpers
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cardIdOf, readUnblockIndex, traceTag } from "./unblocklinks.ts";
import { answeredMenuIds, loadOpenMenus, type BoardChannel, type BoardMsg, type MenuRow, type MenuSource } from "./needsyou.ts";
import { readAutogrindSkipped } from "./autogrind.ts";
import {
  blockerLines, DrainCheck, findBlockers, fmSpawnDryRun, ghGlRunFetch, GH_RUN, GL_PIPE, mainBlockers,
  OVERSEER_STALE_MS, readCaps, readCiCache, readCiWaits, readSpawnQueue,
  receiptRuns, RunStatus, writeBlockersFile, type BlockerFiles,
} from "./mainblocker.ts";
import { WORKING_EMOJI } from "../config.ts";
import { LAST_ROUTED_PREFIX, ROUTED_ROW_PREFIX } from "../channels/fmclean.ts";
import { crownOn } from "../ops/crownswitch.ts";
import { readRestartState, restartLine, restartStateFile } from "../jobs/restartline.ts";
import {
  blockedSummaryLine, blockersSummaryLine, checkSummaryLine, COLLAPSED_META,
  isMasterToggleId, MQ_BLOCKED_PREFIX, MQ_BLOCKERS_PREFIX, MQ_CHECK_PREFIX,
  MQ_NEEDS_PREFIX, MQ_PAUSED_PREFIX, MQ_QUEUED_PREFIX, MQ_RUN_PREFIX,
  needsSummaryLine, paginateRunningRows, parseMasterToggle, pausedSummaryLine,
  queuedButtons, queuedSummaryLine, runningButtons, runningSummaryLine,
  sectionButtons, TOGGLE_SECTIONS,
  type MasterButtonDef, type MasterToggle, type MasterToggleMeta,
  type ToggleAction, type ToggleSection,
} from "./runningcollapse.ts";
import {
  asItems, cardItemUrl, isMasterBoard, KEEP_FINISHED_MS, MASTER_HEAD,
  type DoneJob, type FmCard, type LiveJob, type Receipt, type Resolvers, type Row,
} from "./masterqueue-types.ts";
import { botCounts, downUnits, readCards, readReceipts } from "./masterqueue-store.ts";
import {
  AGE_REPOST_MS, ageless, botRows, buttonsPage, cardRows, dropMessagesChecked,
  FLAGS, healedJobs, leftLine, moveDelay, needsRows, pageButtons,
  renderMasterView, SNAPSHOT_TTL_MS, withTraces,
  type MasterRenderResult,
} from "./masterqueue-render.ts";

export {
  blockedSummaryLine, blockersSummaryLine, checkSummaryLine, COLLAPSED_META,
  isMasterToggleId, MQ_BLOCKED_PREFIX, MQ_BLOCKERS_PREFIX, MQ_CHECK_PREFIX,
  MQ_NEEDS_PREFIX, MQ_PAUSED_PREFIX, MQ_QUEUED_PREFIX, MQ_RUN_PREFIX,
  needsSummaryLine, paginateRunningRows, parseMasterToggle, pausedSummaryLine,
  queuedButtons, queuedSummaryLine, runningButtons, runningSummaryLine,
  sectionButtons, TOGGLE_SECTIONS,
  type MasterButtonDef, type MasterToggle, type MasterToggleMeta,
  type ToggleAction, type ToggleSection,
};
export * from "./masterqueue-types.ts";
export * from "./masterqueue-store.ts";
export * from "./masterqueue-render.ts";

export type MasterOpts = {
  getChannel: () => Promise<BoardChannel | null>;
  /** Board notice line below the head ("" = none); owner alert pause. */
  notice?: () => string;
  /** Daily summary line below 🏁 Finished ("" = none); card fm-autogrind "🤖 auto-started N". */
  summary?: () => string;
  botId: () => string | undefined;
  /** Button rows on the page that ends Running (Running/Queued Show all / Hide toggles, ⏸️ Pause / ▶️ Resume,
   *  🤖 Autogrind); other pages get none. */
  components?: (meta?: MasterToggleMeta, section?: ToggleSection | null, includeControls?: boolean) => unknown[];
  /** Stack emoji for the collapsed Running and Queued summary lines. */
  stackEmoji?: (stack: string) => string | undefined;
  /** Live bot jobs (running + queued), every channel. */
  jobs: () => LiveJob[];
  /** Messages that may sit below this board without a reprint (the ⏳ Queue box, 🔔 alerts). */
  mayBeBelow: (m: { content: string; author: { id: string } }) => boolean;
  itemsFile: string;
  /** restart-pending state file (test hook; default ~/.local/state/omp-discord/restart-pending.json). */
  restartStateFile?: string;
  /** autogrind.json status file (test hook; default ~/.local/state/fm-spawn/autogrind.json). */
  autogrindFile?: string;
  receiptsDir: string;
  stateFile: string;
  dash: string;
  log: (s: string) => void;
  resolvers?: Resolvers;
  /** Discord guild: 🚧 Blockers rows link the blocking job's channel (card mq-blockers-rows). */
  guildId?: string;
  /** Open question menus (same source as the 🔔 Needs-you board), card mq-needs-menus. */
  menus?: MenuSource;
  now?: () => number;
  /** 🚧 Main blocker sources (card mq-main-blocker); without it the board shows no blocker line. */
  blockers?: BlockerFiles;
  /** Card stack-thread-follow: called with the board rows on each refresh (owner joins/leaves stack threads). */
  onRows?: (rows: Row[], now: number) => void;
};

/** SuppressEmbeds (4) | SuppressNotifications (4096). */

type BoardSnapshotData = {
  allRows: Row[];
  notice: string;
  top: string[];
  summary: string;
  left: string;
};

type BoardSnapshot = BoardSnapshotData & {
  fetchedAt: number;
  renderAt: number;
};

type BoardPos = "unknown" | "strict_bottom" | "below_allowed";
type PosEpochs = { other: number; below: number };
type SyncResult =
  | { status: "ok"; wrote: boolean; droppedClean: boolean; droppedIds?: Set<string> }
  | { status: "abort" }
  | { status: "fallback"; mutated: boolean; orphans?: BoardMsg[] };

export class MasterQueueBoard {
  private boards: BoardMsg[] = [];
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private poll: NodeJS.Timeout | null = null;
  private lastText = "";
  private lastComps = "null";
  private lastEdit = 0;
  private force = false;
  /** Per page: what was last written to Discord (pageKey); empty after a restart, so the first edit rewrites all pages. */
  private pageKeys: string[] = [];
  /** First message of the current burst (ms), for MOVE_MAX_WAIT_MS; 0 = no burst open. */
  private burstSince = 0;
  private done: DoneJob[] = [];
  private readonly titles = new Map<number, Omit<LiveJob, "state" | "since">>();
  /** Card master-queue-instant-toggle-cache: last full-refresh board data for zero-I/O section toggles. */
  private snapshot: BoardSnapshot | null = null;
  private snapshotEpoch = 0;
  /** Verified channel-bottom status for skipping messages.fetch and safe incremental append/trim on toggles. */
  private boardPos: BoardPos = "unknown";
  private otherMsgEpoch = 0;
  private belowMsgEpoch = 0;
  private sending = false;
  /** Highest Discord snowflake sent/adopted by this board (detects delayed Gateway MessageCreate of wedged alerts). */
  private lastBoardSnowflake = 0n;
  private expanded: Record<ToggleSection, boolean> = {
    queued: false,
    paused: false,
    check: false,
    running: false,
    blocked: false,
    blockers: false,
    needs: true,
  };
  private lastMeta: MasterToggleMeta = { ...COLLAPSED_META };

  constructor(private o: MasterOpts) {
    try {
      if (existsSync(o.stateFile)) {
        const d = JSON.parse(readFileSync(o.stateFile, "utf8")) as { done?: DoneJob[] };
        this.done = Array.isArray(d.done) ? d.done : [];
      }
    } catch {}
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }
  private epochs(): PosEpochs {
    return { other: this.otherMsgEpoch, below: this.belowMsgEpoch };
  }
  private recordBoardSnowflakes(msgs: BoardMsg[]): void {
    for (const m of msgs) {
      if (/^\d{17,20}$/.test(m.id)) {
        const sf = BigInt(m.id);
        if (sf > this.lastBoardSnowflake) this.lastBoardSnowflake = sf;
      }
    }
  }
  private commitPos(start: PosEpochs, basePos: BoardPos): void {
    if (this.otherMsgEpoch !== start.other || basePos === "unknown") {
      this.boardPos = "unknown";
    } else if (basePos === "strict_bottom" && this.belowMsgEpoch === start.below) {
      this.boardPos = "strict_bottom";
    } else {
      this.boardPos = "below_allowed";
    }
  }
  /** Components for page i: that page's section toggle and/or global controls, [] on middle pages. */
  private comps(i: number, pageSections: (ToggleSection | null)[], controlsPage: number, meta: MasterToggleMeta): { components?: unknown[] } {
    if (!this.o.components) return {};
    const section = pageSections[i] ?? null;
    const includeControls = i === controlsPage;
    return { components: section || includeControls ? this.o.components(meta, section, includeControls) : [] };
  }

  start(): void {
    this.scheduleInternal(0);
    this.poll = setInterval(() => this.scheduleInternal(0), 60_000);
  }
  stop(): void {
    clearInterval(this.poll ?? undefined);
    clearTimeout(this.timer ?? undefined);
  }

  /** The queue changed (enqueue, start, cancel): remember titles/links for the finish row; refresh soon. */
  onQueueChange(): void {
    for (const j of this.o.jobs()) this.titles.set(j.id, { id: j.id, title: j.title, channelId: j.channelId, ...(j.link ? { link: j.link } : {}), ...(j.stack ? { stack: j.stack } : {}) });
    this.schedule(2000);
  }

  /** A bot job ended (src/queue.ts onFinished, after onDone; main.ts snapshots `info` at onSettled). Kept 12 h. `info`: current title/channel/link (wins over saved ones). */
  finished(id: number, state: DoneJob["state"], info: Partial<LiveJob> = {}): void {
    const t = this.titles.get(id);
    this.titles.delete(id);
    const title = info.title || t?.title || `job ${id}`;
    const channelId = info.channelId || t?.channelId || "";
    const link = info.link ?? t?.link;
    const stack = info.stack ?? t?.stack;
    const now = this.now();
    this.done = [{ id, title, channelId, ...(link ? { link } : {}), state, at: now, ...(stack ? { stack } : {}) }, ...this.done.filter((d) => d.id !== id && now - d.at < KEEP_FINISHED_MS)].slice(0, 200);
    try {
      mkdirSync(dirname(this.o.stateFile), { recursive: true });
      writeFileSync(`${this.o.stateFile}.tmp`, JSON.stringify({ done: this.done }));
      renameSync(`${this.o.stateFile}.tmp`, this.o.stateFile);
    } catch (e) {
      this.o.log(`master queue save: ${(e as Error).message}`);
    }
    this.schedule(1500);
  }

  /** A message landed in the channel: update bottom-position tracking and move the board back to the bottom (debounced). */
  onMessage(m: { id?: string; content: string; author: { id: string } }): void {
    if (m.author.id === this.o.botId() && isMasterBoard(m.content)) return;
    if (m.author.id === this.o.botId() && this.o.mayBeBelow(m)) {
      const wedgedBySnowflake =
        m.id !== undefined &&
        /^\d{17,20}$/.test(m.id) &&
        this.lastBoardSnowflake > 0n &&
        BigInt(m.id) < this.lastBoardSnowflake;
      if (this.sending || wedgedBySnowflake) {
        // A mayBeBelow alert arriving mid-multi-page send (or via delayed Gateway event with an older snowflake)
        // can wedge between pages; re-verify and heal.
        this.otherMsgEpoch++;
        this.boardPos = "unknown";
        const now = this.now();
        if (!this.burstSince) this.burstSince = now;
        this.scheduleInternal(moveDelay(this.burstSince, now), true);
        return;
      }
      this.belowMsgEpoch++;
      if (this.boardPos === "strict_bottom") this.boardPos = "below_allowed";
      return;
    }
    this.otherMsgEpoch++;
    this.boardPos = "unknown";
    const now = this.now();
    if (!this.burstSince) this.burstSince = now;
    this.scheduleInternal(moveDelay(this.burstSince, now), true);
  }

  /** External refresh request (Pause/Resume, Autogrind, tracker/menu changes, queue updates): invalidates snapshot. */
  schedule(delay: number, force = false): void {
    this.snapshotEpoch++;
    this.snapshot = null;
    this.scheduleInternal(delay, force);
  }

  /** Internal timer schedule (periodic poll, onMessage move debounce) that keeps the snapshot warm until refresh runs. */
  private scheduleInternal(delay: number, force = false): void {
    if (force) this.force = true;
    clearTimeout(this.timer ?? undefined);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.burstSince = 0;
      const f = this.force;
      this.force = false;
      this.chain = this.chain.then(() => this.refresh(f)).catch((e) => this.o.log(`master queue: ${(e as Error).message}`));
    }, delay);
  }
  idle(): Promise<void> {
    return this.chain;
  }
  /** Ids of the board's current messages (a click on an older board gets a "moved below" note). */
  boardIds(): Set<string> {
    return new Set(this.boards.map((m) => m.id));
  }
  /** Last rendered Running & Queued toggle metadata. */
  toggleMeta(): MasterToggleMeta {
    return { ...this.lastMeta };
  }
  /** Card master-queue-collapsible-sections: ▶️ Show all / ◀️ Hide for any section (serialized with refreshes). */
  toggleSection(section: ToggleSection, action: ToggleAction): Promise<MasterToggleMeta> {
    const run = this.chain.then(async () => {
      const want = action === "show";
      const current = this.expanded[section];
      if (current === want && this.lastText !== "") return { ...this.lastMeta };
      const target: Record<ToggleSection, boolean> = { ...this.expanded, [section]: want };
      await this.refresh(true, target, true);
      return { ...this.lastMeta };
    });
    this.chain = run.then(() => {}, (e) => this.o.log(`master queue: ${(e as Error).message}`));
    return run;
  }

  rows(menus: MenuRow[] = [], preloadedReceipts?: Map<string, Receipt>): Row[] {
    const now = this.now();
    const cards = readCards(this.o.itemsFile) ?? [];
    const receipts = preloadedReceipts ?? readReceipts(this.o.receiptsDir);
    const skipped = readAutogrindSkipped(this.o.autogrindFile);
    const nRows = needsRows(cards, now, this.o.dash, menus);
    const needsCardIds = new Set(nRows.map((r) => (r.key.startsWith("need:") ? r.key.slice(5) : cardIdOf(r.card))).filter((id): id is string => !!id));
    const rows = [...botRows(this.o.jobs(), this.done, now, this.o.resolvers, cards, this.o.dash), ...cardRows(cards, receipts, now, this.o.dash, this.o.resolvers, this.o.menus ? answeredMenuIds(this.o.menus.asksFile) : undefined, skipped, needsCardIds), ...nRows];
    return withTraces(rows, readUnblockIndex(this.unblockIndexFile(), now));
  }

  /** firstmate/unblock/index.json next to items.json (scripts/fm-unblock). */
  unblockIndexFile(): string {
    return join(dirname(this.o.itemsFile), "unblock", "index.json");
  }

  /** Open menus for the ✍️ Needs you section (empty without a menu source). */
  async openMenus(): Promise<MenuRow[]> {
    if (!this.o.menus) return [];
    const rows = await loadOpenMenus(this.o.menus, asItems(readCards(this.o.itemsFile) ?? [])).catch((e) => (this.o.log(`master queue menus: ${(e as Error).message}`), [] as MenuRow[]));
    // Card needsyou-stack-thread-menus: log the open-menu keys when they change, so a missing menu leaves evidence.
    const keys = rows.map((r) => r.key).join(",");
    if (keys !== this.lastMenuKeys) this.o.log(`master queue menus: ${rows.length} open [${keys}]`);
    this.lastMenuKeys = keys;
    return rows;
  }
  private lastMenuKeys = "";

  /** Live status of runs named in blocked receipts (card mq-main-blocker); created on first use. */
  private runs: RunStatus | null = null;
  /** fm-spawn's own verdict on its queue (why queued jobs wait); created on first use. */
  private drain: DrainCheck | null = null;

  /** 🔁 One "Restart queued" line while scripts/restart-when-idle.sh waits (card restart-flow-queue-line). */
  restartTop(now: number): string[] {
    try {
      const s = readRestartState(this.o.restartStateFile ?? restartStateFile());
      if (!s) return [];
      // Unreadable items file: keep the line (never hide a pending restart on a read error).
      const cards = s.fix ? readCards(this.o.itemsFile) : [];
      const line = restartLine(s, now, {
        cardDone: (id) => { if (!cards) return false; const c = cards.find((x) => x.id === id); return !c || c.s === "done"; },
        cardUrl: (id) => (this.o.dash ? cardItemUrl(id, this.o.dash) : undefined),
      });
      return line ? [line] : [];
    } catch (e) {
      this.o.log(`master queue restart line: ${(e as Error).message}`);
      return [];
    }
  }

  /** 🚧 Main blocker lines for the board head (card mq-main-blocker); also writes the dashboard copy. */
  blockerTop(now: number, preloadedReceipts?: Map<string, Receipt>): string[] {
    const f = this.o.blockers;
    if (!f) return [];
    try {
      const cards = readCards(this.o.itemsFile) ?? [];
      const receipts = preloadedReceipts ?? readReceipts(this.o.receiptsDir);
      // fm-overseer's cache (fresh entries) first, else our own lookup; a lookup that changes a status redraws.
      this.runs ??= new RunStatus(f.runFetch ?? ghGlRunFetch, () => this.now());
      const runs = this.runs;
      void runs.update(receiptRuns(cards, receipts, now)).then((n) => n && this.schedule(1000)).catch(() => {});
      this.drain ??= new DrainCheck(f.drainRun ?? fmSpawnDryRun, () => this.now());
      void this.drain.update().then((ch) => ch && this.schedule(1000)).catch(() => {});
      const cache = readCiCache(f.ciCacheFile);
      const runInfo = (k: string) => {
        const o = cache[k];
        const mine = runs.get(k);
        return o?.status && now - (o.at ?? 0) < OVERSEER_STALE_MS && (o.at ?? 0) >= (mine?.at ?? 0) ? o : mine;
      };
      const all = findBlockers({
        cards,
        receipts,
        now,
        dash: this.o.dash,
        ci: readCiWaits(f.overseerFile, f.ciCacheFile, now),
        spawnQueue: readSpawnQueue(f.spawnQueueFile),
        caps: readCaps(f.capsFile),
        jobs: this.o.jobs(),
        runInfo,
        ...(this.drain.get() ? { drain: this.drain.get() } : {}),
        ...(this.o.resolvers ? { res: this.o.resolvers } : {}),
      });
      const shown = mainBlockers(all, now);
      // A failed dashboard write must not hide the board line.
      if (f.outFile) try { writeBlockersFile(f.outFile, shown, now); } catch (e) { this.o.log(`master queue blockers file: ${(e as Error).message}`); }
      const g = this.o.guildId;
      const res = this.o.resolvers;
      // Link a card blocker to its job's channel (like Running rows' place); without one, the card link stays.
      const jobUrl = g && res?.job ? (c: FmCard) => {
        const job = String(Array.isArray(c.job) ? (c.job[0] ?? "") : (c.job ?? "")).trim();
        const ch = job ? res.job!(job)?.channelId : undefined;
        return ch ? `https://discord.com/channels/${g}/${ch}` : undefined;
      } : undefined;
      const traces = readUnblockIndex(this.unblockIndexFile(), now);
      return blockerLines(shown, now, { cards, dash: this.o.dash, ...(jobUrl ? { jobUrl } : {}), trace: (id: string) => traceTag(traces.get(id)) });
    } catch (e) {
      this.o.log(`master queue blockers: ${(e as Error).message}`);
      return [];
    }
  }

  async refresh(force = false, target?: Record<ToggleSection, boolean>, useSnapshot = false): Promise<void> {
    const ch = await this.o.getChannel();
    if (!ch) return;
    const now = this.now();
    const canUseSnapshot =
      useSnapshot &&
      this.snapshot !== null &&
      this.boards.length > 0 &&
      this.lastText !== "" &&
      now >= this.snapshot.fetchedAt &&
      now - this.snapshot.fetchedAt <= SNAPSHOT_TTL_MS;

    let data: BoardSnapshotData;
    let renderNow: number;
    const snapEpoch = this.snapshotEpoch;
    if (canUseSnapshot) {
      data = this.snapshot!;
      renderNow = this.snapshot!.renderAt;
    } else {
      const receipts = readReceipts(this.o.receiptsDir);
      const allRows = this.rows(await this.openMenus(), receipts);
      try { this.o.onRows?.(allRows, now); } catch (e) { this.o.log(`master queue onRows: ${(e as Error).message}`); }
      data = {
        allRows,
        notice: [this.o.notice?.() ?? "", ...this.restartTop(now)].filter(Boolean).join("\n"),
        top: this.blockerTop(now, receipts),
        summary: this.o.summary?.() ?? "",
        left: leftLine(readCards(this.o.itemsFile) ?? [], this.o.dash),
      };
      renderNow = now;
    }

    const want = target ?? this.expanded;
    const { pages, meta, pageSections, controlsPage } = renderMasterView(data.allRows, renderNow, this.o.dash, 1900, WORKING_EMOJI, data.notice, data.top, data.summary, data.left, {
      runningExpanded: want.running,
      queuedExpanded: want.queued,
      pausedExpanded: want.paused,
      checkExpanded: want.check,
      blockedExpanded: want.blocked,
      blockersExpanded: want.blockers,
      needsExpanded: want.needs,
      stackEmoji: this.o.stackEmoji,
    });
    const text = pages.join("\n");
    // Each page's buttons, read once: the value written is the value remembered, even if a button is tapped meanwhile.
    const pageComps = pages.map((_, i) => this.comps(i, pageSections, controlsPage, meta));
    // Lines 0-1 are the ━ rule and the head with the changing `updated <t:…:t>` stamp: compare the rows below them.
    const comps = JSON.stringify(pageComps);
    // Card fm-clean-channel: the "📨 Routed:" header and its rows never force a repost; they refresh with the next one.
    const rowsOf = (t: string) => t.split("\n").slice(2).filter((l) => !l.includes(`${MASTER_HEAD} · updated <t:`) && !l.startsWith(LAST_ROUTED_PREFIX) && !l.startsWith(ROUTED_ROW_PREFIX)).join("\n");
    const sameRows = rowsOf(text) === rowsOf(this.lastText) && comps === this.lastComps;
    // Only elapsed times changed ("1m" -> "6m"): no write before AGE_REPOST_MS, so running jobs do not churn the channel.
    const ageOnly = !sameRows && comps === this.lastComps && ageless(text) === ageless(this.lastText) && now - this.lastEdit < AGE_REPOST_MS;

    const commitState = (wrote: boolean) => {
      if (!canUseSnapshot) {
        if (wrote) this.lastEdit = now;
        if (this.snapshotEpoch === snapEpoch) {
          this.snapshot = {
            ...data,
            fetchedAt: now,
            renderAt: wrote ? now : (this.snapshot?.renderAt ?? (this.lastEdit || now)),
          };
        }
      }
      this.expanded = {
        running: meta.runningExpanded,
        queued: meta.queuedExpanded,
        paused: meta.pausedExpanded,
        check: meta.checkExpanded,
        blocked: meta.blockedExpanded,
        blockers: meta.blockersExpanded,
        needs: meta.needsCount > 0 ? meta.needsExpanded : true,
      };
      this.lastMeta = meta;
      this.lastText = text;
      this.lastComps = comps;
    };

    const fetchChannelState = async () => {
      const fetchEpochs = this.epochs();
      const fetchLimit = this.boards.length ? Math.min(100, Math.max(40, this.boards.length + 20)) : 100;
      const fetched = await ch.messages.fetch({ limit: fetchLimit }).catch(() => null);
      const recent = fetched ? [...fetched.values()] : []; // newest first
      const me = this.o.botId();
      const mine = recent.filter((m) => m.author.id === me && isMasterBoard(m.content));
      if (!this.boards.length) {
        this.boards = [...mine].reverse(); // oldest first = page order
        this.recordBoardSnowflakes(this.boards);
      }
      const ids = new Set(this.boards.map((m) => m.id));
      const firstAt = this.boards.length ? recent.findIndex((m) => m.id === this.boards[0]!.id) : -1;
      const lastAt = this.boards.length ? recent.findIndex((m) => m.id === this.boards[this.boards.length - 1]!.id) : -1;
      // "Last": board pages sit contiguously with no interleaved messages; only mayBeBelow (⏳ Queue box, 🔔 alerts) sit below the last page.
      const contiguous = firstAt >= 0 && lastAt >= 0 && firstAt >= lastAt && recent.slice(lastAt, firstAt + 1).every((m) => ids.has(m.id));
      const isLast = contiguous && recent.slice(0, lastAt).every((m) => m.author.id === me && this.o.mayBeBelow(m));
      const seen = new Set(recent.map((m) => m.id));
      const allPresent = this.boards.length > 0 && this.boards.every((m) => seen.has(m.id));
      return { fetchEpochs, mine, isLast, allPresent, lastAt };
    };

    const fallbackRepost = async (mutated: boolean, mine: BoardMsg[]): Promise<BoardMsg[] | null> => {
      const postEpochs = this.epochs();
      const fresh = await this.post(ch, pages, pageComps);
      if (!fresh) {
        if (mutated) {
          this.lastText = "";
          this.lastComps = "null";
          this.pageKeys = [];
        }
        this.boardPos = "unknown";
        return null;
      }
      const old = this.boards;
      this.boards = fresh;
      this.commitPos(postEpochs, "strict_bottom");
      const keep = new Set(this.boards.map((m) => m.id));
      const stale = new Map<string, BoardMsg>();
      for (const m of [...old, ...mine]) if (!keep.has(m.id)) stale.set(m.id, m);
      const staleDrop = await dropMessagesChecked(ch, [...stale.values()], now, (s) => this.o.log(`master queue ${s}`));
      if (!staleDrop.allDeleted) this.boardPos = "unknown";
      return fresh;
    };

    // Fast path for snapshot toggles when channel-bottom position is already verified: skip messages.fetch().
    const canSkipFetch =
      canUseSnapshot &&
      (this.boardPos === "strict_bottom" || (this.boardPos === "below_allowed" && pages.length <= this.boards.length));

    if (canSkipFetch) {
      const opEpochs = this.epochs();
      const basePos = this.boardPos;
      const res = await this.syncIncremental(ch, pages, pageComps, now, basePos === "strict_bottom", false);
      if (res.status === "abort") return;
      if (res.status === "ok") {
        if (!res.droppedClean) this.boardPos = "unknown";
        else this.commitPos(opEpochs, basePos);
        commitState(res.wrote);
        return;
      }
      // Edit failed (e.g. page deleted by hand): fetch channel state first so stale pages are cleaned up, then repost.
      const { mine } = await fetchChannelState();
      const fresh = await fallbackRepost(res.mutated, [...mine, ...(res.orphans ?? [])]);
      if (!fresh) return;
      commitState(true);
      return;
    }

    const { fetchEpochs, mine, isLast, allPresent, lastAt } = await fetchChannelState();
    const isContiguousAtBottom = isLast && allPresent;
    const atBottomSameCount = isContiguousAtBottom && this.boards.length === pages.length;
    const fetchedPos: BoardPos = isContiguousAtBottom ? (lastAt === 0 ? "strict_bottom" : "below_allowed") : "unknown";

    let old: BoardMsg[] = [];
    let wrote = false;
    let droppedIds: Set<string> | undefined;
    if (atBottomSameCount && (sameRows || ageOnly) && !force) {
      // unchanged and still at the bottom: nothing to do
      this.commitPos(fetchEpochs, fetchedPos);
    } else if (isContiguousAtBottom) {
      // Only append incrementally if nothing sat below the board at fetch time AND no message arrived mid-fetch.
      const canAppend = lastAt === 0 && this.otherMsgEpoch === fetchEpochs.other && this.belowMsgEpoch === fetchEpochs.below;
      const res = await this.syncIncremental(ch, pages, pageComps, now, canAppend, !canUseSnapshot);
      if (res.status === "abort") return;
      if (res.status === "ok") {
        wrote = res.wrote;
        droppedIds = res.droppedIds;
        if (!res.droppedClean) this.boardPos = "unknown";
        else this.commitPos(fetchEpochs, fetchedPos);
      } else {
        const fresh = await fallbackRepost(res.mutated, [...mine, ...(res.orphans ?? [])]);
        if (!fresh) return;
        commitState(true);
        return;
      }
    } else {
      const postEpochs = this.epochs();
      const fresh = await this.post(ch, pages, pageComps);
      if (!fresh) {
        this.boardPos = "unknown";
        return;
      }
      old = this.boards;
      this.boards = fresh;
      wrote = true;
      this.commitPos(postEpochs, "strict_bottom");
    }

    commitState(wrote);
    const keep = new Set(this.boards.map((m) => m.id));
    const stale = new Map<string, BoardMsg>();
    for (const m of [...old, ...mine]) if (!keep.has(m.id) && !droppedIds?.has(m.id)) stale.set(m.id, m);
    if (stale.size) {
      const staleDrop = await dropMessagesChecked(ch, [...stale.values()], now, (s) => this.o.log(`master queue ${s}`));
      if (!staleDrop.allDeleted) this.boardPos = "unknown";
    }
  }

  /** Page text without its `updated <t:…:t>` stamps plus that page's buttons: an edit is due when this changes. */
  private pageKey(page: string, comps: { components?: unknown[] }): string {
    return `${page.replace(/ · updated <t:\d+:t>/g, "")}\u0000${JSON.stringify(comps.components ?? null)}`;
  }

  /**
   * Incrementally synchronizes the live board pages when the board is contiguous at the bottom:
   * - M === N: edits only changed pages.
   * - M > N (requires canAppend, i.e. strict_bottom with no mayBeBelow below): sends trailing pages N..M-1 first
   *   (aborting cleanly on send failure without mutating existing pages), then edits changed pages 0..N-1.
   * - M < N: edits changed pages 0..M-1 first, then drops trailing pages M..N-1.
   * When syncUpdatedStamp is true (non-snapshot refresh) and any page changes or page count changes, also marks
   * surviving pages carrying ` · updated <t:` so head and foot timestamps stay identical.
   */
  private async syncIncremental(
    ch: BoardChannel,
    pages: string[],
    pageComps: { components?: unknown[] }[],
    now: number,
    canAppend: boolean,
    syncUpdatedStamp: boolean,
  ): Promise<SyncResult> {
    const N = this.boards.length;
    const M = pages.length;
    if (M > N && !canAppend) return { status: "fallback", mutated: false };
    const keys = pages.map((p, i) => this.pageKey(p, pageComps[i]!));

    const editExisting = async (count: number, forceStamp: boolean): Promise<{ ok: boolean; edited: number; mutated: boolean }> => {
      const due = Array.from({ length: count }, (_, i) => this.pageKeys[i] !== keys[i]);
      if (syncUpdatedStamp && (forceStamp || due.some(Boolean))) {
        for (let i = 0; i < count; i++) {
          if (pages[i]!.includes(" · updated <t:")) due[i] = true;
        }
      }
      let edited = 0;
      let mutated = false;
      for (let i = 0; i < count; i++) {
        if (!due[i]) continue;
        const ok = await this.boards[i]!.edit({ content: pages[i]!, allowedMentions: { parse: [] }, ...pageComps[i] })
          .then(() => true, (e) => (this.o.log(`master queue edit: ${(e as Error).message}`), false));
        if (!ok) return { ok: false, edited, mutated };
        this.pageKeys[i] = keys[i]!;
        edited++;
        mutated = true;
      }
      return { ok: true, edited, mutated };
    };

    if (M === N) {
      const r = await editExisting(M, false);
      if (!r.ok) {
        this.boardPos = "unknown";
        return { status: "fallback", mutated: r.mutated };
      }
      return { status: "ok", wrote: r.edited > 0, droppedClean: true };
    }

    if (M > N) {
      const added: BoardMsg[] = [];
      this.sending = true;
      try {
        for (let i = N; i < M; i++) {
          const m = await ch.send({ content: pages[i]!, flags: FLAGS, allowedMentions: { parse: [] }, ...pageComps[i] })
            .catch((e) => (this.o.log(`master queue append: ${(e as Error).message}`), null));
          if (!m) break;
          this.recordBoardSnowflakes([m]);
          added.push(m);
        }
      } finally {
        this.sending = false;
      }
      if (added.length !== M - N) {
        if (added.length) {
          const dropRes = await dropMessagesChecked(ch, added, now, (s) => this.o.log(`master queue ${s}`));
          if (!dropRes.allDeleted) this.boardPos = "unknown";
        }
        return { status: "abort" };
      }
      const r = await editExisting(N, true);
      if (!r.ok) {
        const dropRes = await dropMessagesChecked(ch, added, now, (s) => this.o.log(`master queue ${s}`));
        this.boardPos = "unknown";
        return { status: "fallback", mutated: r.mutated, orphans: dropRes.remaining };
      }
      this.boards = [...this.boards, ...added];
      this.pageKeys = keys;
      return { status: "ok", wrote: true, droppedClean: true };
    }

    // M < N: edit surviving pages first, then remove excess trailing pages.
    const r = await editExisting(M, true);
    if (!r.ok) {
      this.boardPos = "unknown";
      return { status: "fallback", mutated: r.mutated };
    }
    const excess = this.boards.slice(M);
    const dropRes = await dropMessagesChecked(ch, excess, now, (s) => this.o.log(`master queue ${s}`));
    this.boards = this.boards.slice(0, M);
    this.pageKeys = keys;
    return { status: "ok", wrote: true, droppedClean: dropRes.allDeleted, droppedIds: dropRes.deletedIds };
  }

  /** Posts every page as a fresh silent message; null (and the partial pages removed) when a post fails. */
  private async post(ch: BoardChannel, pages: string[], pageComps: { components?: unknown[] }[]): Promise<BoardMsg[] | null> {
    const fresh: BoardMsg[] = [];
    this.sending = true;
    try {
      for (const [i, pg] of pages.entries()) {
        const m = await ch.send({ content: pg, flags: FLAGS, allowedMentions: { parse: [] }, ...pageComps[i] }).catch((e) => (this.o.log(`master queue post: ${(e as Error).message}`), null));
        if (!m) break;
        this.recordBoardSnowflakes([m]);
        fresh.push(m);
      }
    } finally {
      this.sending = false;
    }
    if (fresh.length !== pages.length) {
      await dropMessagesChecked(ch, fresh, this.now(), (s) => this.o.log(`master queue ${s}`));
      return null;
    }
    this.pageKeys = pages.map((p, i) => this.pageKey(p, pageComps[i]!));
    return fresh;
  }

}

/**
 * Owner 2026-10-24 (card mq-live-tab): the 📋 Master queue covers the FIRSTMATE channel, so the bridge posts
 * no per-message ⏳ Queue box there. Every other channel keeps it. `/queue` still prints one on request.
 */

export const MASTER_QUEUE_CHANNEL_NAME = "📋-master-queue";

export interface MasterQueueChannelDeps {
  getChannelId: () => string;
  createChannel: () => Promise<string>;
  saveChannelId: (id: string) => void;
  log: (s: string) => void;
}

/**
 * Card dedicated-master-queue-channel (owner 2026-12-06): resolve or create 📋-master-queue once per process
 * (never in a retry loop) and persist `masterQueueChannelId` in config.json.
 */
export class MasterQueueChannelResolver {
  private createTried = false;
  private inflight: Promise<string> | null = null;
  constructor(private d: MasterQueueChannelDeps) {}

  async resolve(): Promise<string> {
    const existing = this.d.getChannelId();
    if (existing) return existing;
    if (this.inflight) return this.inflight;
    if (this.createTried) return "";
    this.createTried = true;
    this.inflight = (async () => {
      try {
        const id = await this.d.createChannel();
        this.d.saveChannelId(id);
        this.d.log(`master queue channel: created ${MASTER_QUEUE_CHANNEL_NAME} (${id})`);
        return id;
      } catch (e) {
        this.d.log(`master queue channel: create failed: ${(e as Error).message}`);
        return "";
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}

/** Save top-level `masterQueueChannelId` in config.json (backup first, 0600, tmp + rename). */
export function saveMasterQueueChannelId(file: string, id: string): void {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  cfg.masterQueueChannelId = id;
  writeFileSync(`${file}.before-master-queue-${Date.now()}`, readFileSync(file), { mode: 0o600 });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
