/**
 * Pane scrollback, live job inspect, Boat stopper, and ❌ Stop button handlers.
 *
 * Extracted from `src/main.ts` with explicit dependency injection so every branch is unit-testable
 * without live Discord, Herdr, or Boat sandboxes.
 */
import { withoutWaitLine } from "../mirror/stackjobs.ts";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import {
  MessageFlags,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
  type ButtonInteraction,
  type StringSelectMenuInteraction,
} from "discord.js";
import { isMasterBoard, type McCard } from "../board/masterqueue-types.ts";
import { stripButtonById, withLine } from "../ask/buttonjanitor.ts";
import { isQueueBoardText } from "./board-helpers.ts";
import type { MirrorEntry } from "../mirror/mirror-types.ts";
import {
  boatWorkerPidForPane,
  cardIdFromLedger,
  parsePaneStopId,
  sandboxIdFromLedger,
  stopPane,
  type BoatStopper,
} from "../mirror/panestop.ts";
import { formatJobInspect, parseJobInspectId } from "../jobs/jobinspect.ts";
import { redact } from "../security/redact.ts";
import { loadFeed, type FeedEntry } from "../jobs/runfeed.ts";
import { redactTerminal, SB_PREFIX, SCROLLBACK_LINES, scrollbackMessages, type InjectTarget } from "../jobs/quickreply.ts";
import { redactKnownSecrets } from "../security/secrets.ts";
import { stopCardById, stopCardsForPane } from "../mirror/stopsync.ts";

export const SAFE_SANDBOX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export type HerdrRunner = (
  target: InjectTarget,
  args: string[],
) => Promise<{ code: number; out: string; err?: string }>;

export interface MirrorLookup {
  readonly entries: readonly MirrorEntry[];
  byChannel(channelId: string): MirrorEntry | undefined;
  byJob(job: string): MirrorEntry | undefined;
  markStopped(channelId: string, reason: string): void;
}

export interface BoatStopperDeps {
  mirror: MirrorLookup;
  mcDir: string;
  boatBin: string;
  readBoatLedgerText: () => string;
  execFileAsync: (
    bin: string,
    args: string[],
    opts: { timeout: number },
  ) => Promise<{ stdout?: string; stderr?: string }>;
  loadFeedFn?: (path: string) => { cards: Record<string, FeedEntry> };
  psOutput?: () => string;
  killPid?: (pid: number) => boolean;
}

export interface PaneInspectDeps {
  mirror: MirrorLookup;
  mcDir: string;
  itemsFile: string;
  noPings: { allowedMentions: { parse: never[]; repliedUser?: boolean } };
  quickReplyAllowed: (i: ButtonInteraction | StringSelectMenuInteraction) => boolean;
  herdrOn: HerdrRunner;
  boatStopper: BoatStopper;
  log: (msg: string) => void;
  readCards: (file: string) => McCard[] | null;
  loadFeedFn?: (path: string) => { cards: Record<string, FeedEntry> };
  /** A stack board dropdown was used: redraw it with new menu ids, so the same job can be picked again. */
  onMenuPicked?: (channelId: string) => void;
  stopPaneFn?: typeof stopPane;
  stopCardsForPaneFn?: typeof stopCardsForPane;
  stopCardByIdFn?: typeof stopCardById;
}

/** Read recent pane output; Boat wrapper panes have no Herdr agent so use `herdr pane read`. */
export async function readPaneLines(
  e: InjectTarget & { boat?: boolean },
  lines: number,
  herdrOn: HerdrRunner,
): Promise<{ code: number; out: string }> {
  if (e.boat) {
    return herdrOn(e, ["pane", "read", e.paneId, "--source", "recent-unwrapped", "--lines", String(lines)]);
  }
  const r = await herdrOn(e, ["agent", "read", e.paneId, "--source", "recent", "--lines", String(lines)]);
  if (r.code === 0) return r;
  return herdrOn(e, ["pane", "read", e.paneId, "--source", "recent-unwrapped", "--lines", String(lines)]);
}

/** Boat stop seam for `src/panestop.ts`: resolves worker PID + sandbox id from mirror, ps, runfeed, and ledger. */
export function createBoatStopper(deps: BoatStopperDeps): BoatStopper {
  const loadFeedImpl = deps.loadFeedFn ?? loadFeed;
  const psOutput =
    deps.psOutput ??
    (() => {
      const ps = spawnSync("ps", ["-eo", "pid,args"], { encoding: "utf8", timeout: 5_000 });
      return ps.status === 0 ? ps.stdout : "";
    });
  const killPid =
    deps.killPid ??
    ((pid: number) => {
      try {
        process.kill(pid, "SIGTERM");
        return true;
      } catch {
        return false;
      }
    });

  return {
    resolve: (ref) => {
      const refLow = ref.paneId.toLowerCase();
      const cardLow = ref.cardId?.toLowerCase();
      const entry = deps.mirror.entries.find(
        (x) =>
          !x.archived &&
          x.machine === "rig" &&
          (x.paneId === ref.paneId ||
            (ref.machine === "boat" &&
              refLow.length > 0 &&
              (x.tab.toLowerCase() === refLow ||
                x.name.toLowerCase().endsWith(`-${refLow}`) ||
                x.sandboxId === ref.paneId ||
                (cardLow && (x.tab.toLowerCase() === cardLow || x.name.toLowerCase().endsWith(`-${cardLow}`)))))),
      );
      const rawFeed = loadFeedImpl(join(deps.mcDir, "runfeed.json"))?.cards;
      const feed: Record<string, FeedEntry> = rawFeed && typeof rawFeed === "object" ? rawFeed : {};
      const feedMatch: [string, FeedEntry] | undefined =
        ref.machine === "rig"
          ? Object.entries(feed).find(([, f]) => Boolean(f && typeof f === "object" && f.pane === ref.paneId && f.event !== "Stop"))
          : ((ref.cardId && Object.hasOwn(feed, ref.cardId) && feed[ref.cardId] && typeof feed[ref.cardId] === "object"
              ? ([ref.cardId, feed[ref.cardId]!] as [string, FeedEntry])
              : undefined) ??
            (Object.hasOwn(feed, ref.paneId) && feed[ref.paneId] && typeof feed[ref.paneId] === "object"
              ? ([ref.paneId, feed[ref.paneId]!] as [string, FeedEntry])
              : undefined) ??
            Object.entries(feed).find(([, f]) => Boolean(f && typeof f === "object" && (f.pane === ref.paneId || f.sandbox === ref.paneId))));
      const feedCardId = feedMatch?.[0] ?? null;
      const feedEntry = feedMatch?.[1];
      const ledgerText = deps.readBoatLedgerText();
      const cardId = ref.cardId ?? feedCardId ?? cardIdFromLedger(ledgerText, ref.paneId) ?? (entry?.tab || null);

      const psOut = psOutput();
      const workerPid =
        boatWorkerPidForPane(psOut, ref.paneId) ??
        (entry?.paneId ? boatWorkerPidForPane(psOut, entry.paneId) : null) ??
        ((ref.machine === "boat" || entry?.boat) && cardId ? boatWorkerPidForPane(psOut, cardId) : null);

      if (ref.machine === "rig" && entry && !entry.boat && !workerPid) return null;

      const ledgerSandbox =
        sandboxIdFromLedger(ledgerText, ref.paneId) ??
        (ref.machine === "boat" && cardId ? sandboxIdFromLedger(ledgerText, cardId) : null);
      const sandboxCandidates = [
        entry?.sandboxId,
        feedEntry?.host === "boat" ? feedEntry.sandbox : null,
        ledgerSandbox,
        ref.machine === "boat" && /^bx_[A-Za-z0-9]+$/.test(ref.paneId) ? ref.paneId : null,
      ];
      const sandboxId =
        sandboxCandidates.find((c): c is string => typeof c === "string" && SAFE_SANDBOX_RE.test(c) && !c.includes("..")) ?? null;

      const isBoat = Boolean(ref.machine === "boat" || entry?.boat || workerPid || feedEntry?.host === "boat" || ledgerSandbox);
      if (!isBoat) return null;
      return { isBoat: true, sandboxId, workerPid, cardId };
    },
    signalWorker: killPid,
    stopSandbox: async (sandboxId) => {
      if (!SAFE_SANDBOX_RE.test(sandboxId) || sandboxId.includes("..")) {
        return { ok: false, notFound: false, out: "invalid sandbox id" };
      }
      try {
        const r = await deps.execFileAsync(deps.boatBin, ["stop", sandboxId], { timeout: 30_000 });
        return { ok: true, out: String(r.stdout ?? "") };
      } catch (e) {
        const err = e as Error & { stdout?: string; stderr?: string };
        const out = `${err.stdout ?? ""} ${err.stderr ?? ""} ${err.message}`.trim();
        const notFound = /not found|already stopped|does not exist|no such sandbox|not running/i.test(out);
        return { ok: false, notFound, out };
      }
    },
  };
}

/** Orca #4: the pane's last 40 lines, private to the owner, redacted and code-fenced. */
export async function handleScrollback(i: ButtonInteraction, deps: PaneInspectDeps): Promise<void> {
  if (!deps.quickReplyAllowed(i)) {
    await i.reply({ content: "Only the owner can use this button.", flags: MessageFlags.Ephemeral });
    return;
  }
  const e = deps.mirror.byChannel(i.channelId);
  if (!e || i.customId !== `${SB_PREFIX}${e.channelId}`) {
    await i.reply({ content: "This channel no longer mirrors a pane.", flags: MessageFlags.Ephemeral });
    return;
  }
  if (e.archived) {
    await i.reply({ content: `The pane for **${e.tab}** is closed.`, flags: MessageFlags.Ephemeral });
    return;
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const r = await readPaneLines(e, SCROLLBACK_LINES, deps.herdrOn);
  if (r.code !== 0) {
    await i.editReply(`Could not read the pane for **${e.tab}** (${e.machine} may be offline).`);
    return;
  }
  const msgs = scrollbackMessages(`📜 **${e.tab}** · last ${SCROLLBACK_LINES} lines`, r.out, (s) =>
    redactKnownSecrets(redactTerminal(redact(s, { plain: true }).text)).text,
  );
  deps.log(`scrollback: ${e.machine}:${e.paneId} for the owner (${msgs.length} message(s))`);
  await i.editReply({ content: msgs[0]!, ...deps.noPings });
  for (const m of msgs.slice(1)) await i.followUp({ content: m, flags: MessageFlags.Ephemeral, ...deps.noPings });
}

/** Acknowledge a tap first (Discord allows 3 s), then redraw a used dropdown, also when Discord refused the acknowledgement. */
async function ackAndRedraw(i: ButtonInteraction | StringSelectMenuInteraction, deps: PaneInspectDeps): Promise<void> {
  try {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
  } finally {
    if (!i.isButton()) deps.onMenuPicked?.(i.channelId);
  }
}

/** 🔍 Inspect ephemeral detail view for a job channel or Stack Sub-Queue item (owner-only). */
export async function handleJobInspect(
  i: ButtonInteraction | StringSelectMenuInteraction,
  customId: string,
  deps: PaneInspectDeps,
): Promise<void> {
  if (!deps.quickReplyAllowed(i)) {
    await i.reply({ content: "Only the owner can use this control.", flags: MessageFlags.Ephemeral });
    return;
  }
  const ref = parseJobInspectId(customId);
  if (!ref) {
    await i.reply({ content: "Unknown job target.", flags: MessageFlags.Ephemeral });
    return;
  }
  await ackAndRedraw(i, deps);
  const loadFeedImpl = deps.loadFeedFn ?? loadFeed;
  const feed = loadFeedImpl(join(deps.mcDir, "runfeed.json")).cards;
  const cards = deps.readCards(deps.itemsFile) ?? [];

  let entry = ref.kind === "channel" ? deps.mirror.byChannel(ref.id) : undefined;
  let card = ref.kind === "card" ? cards.find((c) => c.id === ref.id) : undefined;
  if (!entry && card?.job) {
    const first = String(Array.isArray(card.job) ? (card.job[0] ?? "") : card.job).trim();
    if (first) entry = deps.mirror.byJob(first);
  }
  if (!entry && ref.kind === "card") {
    entry = deps.mirror.entries.find(
      (x) => !x.archived && x.machine === "rig" && (x.tab === ref.id || x.name.endsWith(`-${ref.id}`)),
    );
  }
  if (!card && entry) {
    card = cards.find(
      (c) =>
        c.s !== "done" &&
        c.job &&
        (Array.isArray(c.job) ? c.job.map(String) : [String(c.job)]).some(
          (j) => j === entry!.paneId || j === entry!.tabId || j === entry!.tab,
        ),
    );
  }

  const feedEntry =
    (card?.id && Object.hasOwn(feed, card.id) ? feed[card.id] : undefined) ??
    (ref.kind === "card" && Object.hasOwn(feed, ref.id) ? feed[ref.id] : undefined) ??
    (entry ? Object.values(feed).find((f) => f.pane === entry!.paneId) : undefined);

  if (!entry && !feedEntry && !card) {
    await i.editReply("No live job data found for this target.");
    return;
  }

  let logExcerpt: string | null = null;
  if (entry && !entry.archived) {
    const r = await readPaneLines(entry, 15, deps.herdrOn).catch(() => ({ code: 1, out: "" }));
    if (r.code === 0 && r.out.trim()) logExcerpt = r.out;
  }

  const p = entry?.progress;
  const host = entry?.boat || feedEntry?.host === "boat" ? "boat" : (feedEntry?.host ?? entry?.machine ?? "rig");
  const text = formatJobInspect({
    title: entry?.tab ?? card?.t ?? card?.id ?? ref.id,
    cardId: card?.id ?? (ref.kind === "card" ? ref.id : null),
    paneId: entry?.paneId ?? feedEntry?.pane ?? null,
    channelId: entry?.channelId ?? null,
    host,
    sandboxId: entry?.sandboxId ?? feedEntry?.sandbox ?? null,
    state: p?.state ?? (feedEntry?.event === "Stop" ? "stopped" : "working"),
    startedAt: p?.startTs ?? feedEntry?.started ?? null,
    model: p?.model ?? entry?.boatModel ?? feedEntry?.model ?? null,
    thinking: p?.thinking ?? entry?.thinking ?? feedEntry?.thinking ?? null,
    stepsCount: p?.count ?? feedEntry?.tools ?? 0,
    lastTool: p?.lastTool
      ? { tool: p.lastTool.tool, intent: p.lastTool.intent, done: p.lastTool.done, ts: p.lastTool.ts }
      : feedEntry?.lastTool
        ? {
            tool: feedEntry.lastTool,
            intent: feedEntry.intent ?? undefined,
            done: feedEntry.lastToolDone,
            ts: feedEntry.lastToolTs ?? feedEntry.ts,
          }
        : null,
    recentSteps: p?.steps?.length ? p.steps : feedEntry?.recentSteps,
    subagents: p?.subagents?.length ? p.subagents : feedEntry?.subagents,
    filesWritten: feedEntry?.files,
    logExcerpt,
  });
  await i.editReply({ content: text, ...deps.noPings });
}

/** ❌ Stop on a terminal or Boat job: stop Boat sandbox/worker or send Esc to OMP pane, then sync cards. */
export async function handlePaneStop(
  i: ButtonInteraction | StringSelectMenuInteraction,
  deps: PaneInspectDeps,
  customId = i.customId,
): Promise<void> {
  if (!deps.quickReplyAllowed(i)) {
    await i.reply({ content: "Only the owner can use this button.", flags: MessageFlags.Ephemeral });
    return;
  }
  const ref = parsePaneStopId(customId);
  if (!ref) {
    await i.reply({ content: "Unknown pane.", flags: MessageFlags.Ephemeral });
    return;
  }
  await ackAndRedraw(i, deps);
  const stopPaneImpl = deps.stopPaneFn ?? stopPane;
  const stopCardsForPaneImpl = deps.stopCardsForPaneFn ?? stopCardsForPane;
  const stopCardByIdImpl = deps.stopCardByIdFn ?? stopCardById;

  const r = await stopPaneImpl(ref, deps.herdrOn, deps.log, deps.boatStopper);
  let stopped: string[] = [];
  if (ref.machine === "rig" && (r.ok || r.alreadyStopped || /is closed/.test(r.text))) {
    stopped = await stopCardsForPaneImpl(ref.paneId, "owner pressed Stop in Discord", deps.log, r.cardId ?? ref.cardId);
  } else if (ref.machine === "boat" && (r.ok || r.alreadyStopped)) {
    const cid = r.cardId ?? ref.cardId ?? ref.paneId;
    stopped = await stopCardByIdImpl(cid, "owner pressed Stop in Discord", deps.log);
  }
  const targetMachine = ref.machine === "boat" ? "rig" : ref.machine;
  const rCardLow = (r.cardId ?? ref.cardId)?.toLowerCase();
  const byCh = deps.mirror.byChannel(i.channelId);
  const byChMatches =
    byCh &&
    byCh.machine === targetMachine &&
    (byCh.paneId === ref.paneId || (rCardLow && (byCh.tab.toLowerCase() === rCardLow || byCh.name.toLowerCase().endsWith(`-${rCardLow}`))));
  const stoppedEntry =
    deps.mirror.entries.find(
      (x) =>
        !x.archived &&
        x.machine === targetMachine &&
        (x.paneId === ref.paneId || (rCardLow && (x.tab.toLowerCase() === rCardLow || x.name.toLowerCase().endsWith(`-${rCardLow}`)))),
    ) ?? (byChMatches ? byCh : undefined);
  if (stoppedEntry && (r.ok || r.alreadyStopped)) {
    deps.mirror.markStopped(stoppedEntry.channelId, "owner stopped");
  }
  if (stopped.length && i.channel && "send" in i.channel) {
    await i.channel
      .send({
        content: `⏹️ Stopped by owner: card${stopped.length > 1 ? "s" : ""} ${stopped.map((c) => `\`${c}\``).join(", ")} → partial, job unlinked.`,
        ...deps.noPings,
      })
      .catch((e: Error) => deps.log(`stop-sync post: ${e.message}`));
  }
  const canStripStop =
    typeof i.isButton === "function" &&
    i.isButton() &&
    (r.ok || r.alreadyStopped || /is closed|does not run OMP now/.test(r.text));
  if (canStripStop && i.message && typeof i.message.edit === "function") {
    const content = typeof i.message.content === "string" ? i.message.content : "";
    const rawRows = Array.isArray(i.message.components) ? i.message.components : [];
    const liveBoard = isMasterBoard(content) || isQueueBoardText(content);
    if (!liveBoard && rawRows.length) {
      const nextRows = stripButtonById(rawRows, customId);
      if (nextRows) {
        const line = r.ok ? "-# ⏹️ Stopped by owner." : "-# ✅ Ended: this job is no longer running.";
        const rows = nextRows as APIActionRowComponent<APIComponentInMessageActionRow>[];
        await i.message
          .edit({ content: withLine(withoutWaitLine(content), line), components: rows, ...deps.noPings })
          .catch((e: Error) => deps.log(`pane-stop button strip: ${e.message}`));
      }
    }
  }
  await i.editReply(r.text + (stopped.length ? `\nCards stopped: ${stopped.join(", ")}.` : ""));
}
