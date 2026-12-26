/**
 * "📨 Queued" state for owner responses (owner 2026-10-18).
 * Goal: the owner never double-submits. When the owner responds to a Needs-you / Open card, the bot marks the card
 * before the agent run starts, so the dashboard shows "📨 Queued: you responded <time>; working on it".
 *
 * A response matches a card (state waiting/open/blocked) when:
 * - a message id the owner responded to (menu pick, reply-to, a Discord message link in the owner's text) equals
 *   the message id in the card's `q` or `src` link, or
 * - the owner's own text names the card as `⚓ item:<id>` or as a dashboard `?item=<id>` link.
 * Bot-written text (the replied-to bot message, ask question text) is never scanned: its "Still waiting" links
 * and item tokens name cards the owner did not answer.
 * Active time gates (`until`) and undated gate cards (`gate` flag or `"Gate:"` title) are never matched.
 *
 * Order of the two fm writes: `fm field <id> queued <epoch ms>` first, then `fm set <id> partial "📨 Queued: …"`.
 * fm refuses fm-autoclear writes that move a card with `queued` back to waiting/open/blocked, so the field first
 * also covers an fm-autoclear run that read the card before this change. `fm set … partial` records `queuedFrom`.
 * Any later set to another state (running, done, a new question) removes both fields, so the badge ends there.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createActor } from "xstate";
import { FM_DIR } from "../config.ts";
import { isUndatedGate, untilHolds } from "./blockers.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { cardLifecycleMachine, computeNeedsYouGroup, type CardStatus, type NeedsYouGroup } from "../machines/card-lifecycle.machine.ts";
import { readReceipts } from "./masterqueue.ts";

const FILE = "src/queued.ts";
const run = promisify(execFile);
export const ITEMS_FILE = process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json");
export const FM_BIN = process.env.OMP_FM_BIN ?? join(homedir(), ".local/bin/fm");
/** `by` on the card (fm FM_BY): the owner's own response, received by the Discord bot. */
export const QUEUED_BY = "owner:discord";
/** `by` of markQueued's answer marks (card ux-answer-moves-card): lastWrite skips only these writes. */
export const ANSWER_BY = "owner:discord:answer";
const OWNER_STATES: Record<string, true> = { waiting: true, open: true, blocked: true };

export interface Card {
  id?: string;
  s?: string;
  t?: string;
  q?: string;
  src?: string;
  until?: string;
  window?: string;
  gate?: unknown;
  /** ms of the last owner answer (fm field queued). */
  queued?: number;
  /** ms of the card's last tracker write, not counting the bot's own answer marks (parseCards: lastWrite). */
  cts?: number;
  /** Card note (a "⏹️ Paused:" partial card is never moved by an answer). */
  n?: string;
  /** Owner action steps (cleared when leaving waiting/open/blocked on answer or cancel). */
  action?: string;
  /** Attached job pane/tag (cleared on cancel or explicit stale-job cleanup). */
  job?: string;
}
const PAUSED = /^\s*⏹️ Paused:/u;

/**
 * Card ux-answer-moves-card (owner 2026-11-12): an ask set the owner answered completely that names its tracker card
 * (/post body `card`). The card moves on that answer itself, even when its `q`/`src` link another message.
 */
export interface AnsweredSet {
  /** Ask set id (asks.json); markApplied records the move on it. */
  setId?: string;
  card: string;
  /** ms the set was answered. */
  at: number;
  /** Menu message ids of the set, by question order. */
  menuIds: string[];
  /** ms the bot already moved the card on this answer (each answer moves its card once). */
  applied?: number;
}

/** States an answer moves to queued (partial + `queued`). fm set --from: a card that moved meanwhile is not written. */
export const ANSWER_FROM = "blocked,waiting,open,partial";
/** States eligible for cancel cleanup (waiting/open/blocked, plus partial cards carrying a stale cancelled `q`). */
export const CANCEL_FROM = "waiting,open,blocked,partial";
export const CANCEL_NOTE = "🚫 question cancelled by owner";
/** fm exit code for a refused compare-and-set (kit/bin/fm MOVED). */
const FM_MOVED = 3;
const CANCEL_STATES: Record<string, true> = { waiting: true, open: true, blocked: true, partial: true };

export interface ResponseRefs {
  messageIds: string[];
  itemIds: string[];
}

const ID = "[A-Za-z0-9][A-Za-z0-9._-]*";
const MSG_IN_LINK = /discord(?:app)?\.com\/channels\/(?:\d+|@me)\/\d+\/(\d{5,25})/g;
const ITEM_TOKEN = new RegExp(`⚓\\s*item:\\s*\`?(${ID})`, "gu");
const ITEM_LINK = new RegExp(`/reports/(?:firstmate|chief)/?\\?(?:[^\\s<>)\\]#]*&)?item=(${ID})`, "g");

/** Message id at the end of a Discord message link; undefined for a channel link or any other URL. */
export function messageIdOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const m = /discord(?:app)?\.com\/channels\/(?:\d+|@me)\/\d+\/(\d{5,25})(?:[/?#]|$)/.exec(url);
  return m?.[1];
}

/** Message ids and card ids that one owner response refers to. `texts`: owner text and the replied-to bot text. */
export function responseRefs(messageIds: (string | null | undefined)[], texts: (string | null | undefined)[]): ResponseRefs {
  const ids = new Set(messageIds.filter((x): x is string => typeof x === "string" && /^\d{5,25}$/.test(x)));
  const items = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    for (const m of t.matchAll(MSG_IN_LINK)) ids.add(m[1]!);
    for (const re of [ITEM_TOKEN, ITEM_LINK]) for (const m of t.matchAll(re)) items.add(m[1]!.replace(/[._-]+$/, ""));
  }
  return { messageIds: [...ids], itemIds: [...items] };
}

/** Ids of the owner-facing cards the response refers to (no time gates, no other states). */
export function matchCards(items: Card[], refs: ResponseRefs, blockedAt: Map<string, number> = new Map()): string[] {
  if (!refs.messageIds.length && !refs.itemIds.length) return [];
  const msgs = new Set(refs.messageIds);
  const named = new Set(refs.itemIds);
  const out: string[] = [];
  for (const c of items) {
    if (!c.id || !(OWNER_STATES[c.s ?? ""] || c.s === "partial") || untilHolds(c.until) || isUndatedGate(c)) continue;
    const q = messageIdOf(c.q);
    // Card answered-menu-clears-block (owner 2026-11-05): a card a worker set partial with a blocked receipt keeps its
    // owner question in q; an answer to that exact menu also matches it. Only while the blocked receipt is newer than
    // the last owner answer (`queued`): a partial card in progress, or one already answered, is never re-queued.
    if (c.s === "partial") {
      if (q && msgs.has(q) && isBlocked(c, blockedAt)) out.push(c.id);
      continue;
    }
    const src = messageIdOf(c.src);
    if (named.has(c.id) || (q && msgs.has(q)) || (src && msgs.has(src))) out.push(c.id);
  }
  return out;
}

function isBlocked(c: Card, blockedAt: Map<string, number>): boolean {
  const at = blockedAt.get(c.id ?? "") ?? 0;
  return at > 0 && at > (c.queued ?? 0);
}

/** Options for matchAnsweredSets. */
export interface AnsweredMatchOptions {
  /** Menu message ids of open, unanswered ask questions: a card whose q links one of them still waits on that menu. */
  openMenus?: Set<string>;
  /** Repair: a card without `cts` (no known last write) is never moved on an old answer. */
  needCts?: boolean;
}

/**
 * Card ux-answer-moves-card (owner 2026-11-12): cards that answered ask sets name, with their newest answer. A card
 * moves when it waits on the owner (blocked/waiting/open, or partial with a blocked receipt the answer is newer than)
 * and the answer is newer than the card's last tracker write (`cts`) and last queue mark: a card a job moved or
 * re-asked after the answer keeps that newer state. Exception, once per answer (`applied`): a card whose q (or the
 * src a worker's blocked receipt --src wrote) links this very set's menu waits on exactly this answer, whenever its q,
 * state or receipt was written (the owner answered while the card was running, then the worker's receipt named the
 * menu). Time gates, gate cards, paused cards and cards whose q links another open menu are never moved.
 */
export function matchAnsweredSets(items: Card[], sets: AnsweredSet[], blockedAt: Map<string, number> = new Map(), o: AnsweredMatchOptions = {}): Map<string, AnsweredSet> {
  const newest = new Map<string, AnsweredSet>();
  for (const s of sets) if (s.card && s.at > (newest.get(s.card)?.at ?? 0)) newest.set(s.card, s);
  const out = new Map<string, AnsweredSet>();
  for (const c of items) {
    const s = c.id ? newest.get(c.id) : undefined;
    if (!s || !c.id || untilHolds(c.until) || isUndatedGate(c)) continue;
    const qMid = messageIdOf(c.q);
    const ownQ = qMid !== undefined && s.menuIds.includes(qMid);
    if (qMid !== undefined && !ownQ && o.openMenus?.has(qMid)) continue;
    // A worker's blocked receipt --src reaches the card as src (fm-autoclear R11, needsyou receiptSrc): it counts only
    // on a receipt-blocked card without q (src is never cleared, so an older src must not stand for the question).
    const ownSrc = qMid === undefined && /🧾 Receipt blocked/.test(c.n ?? "") && s.menuIds.includes(messageIdOf(c.src) ?? "");
    const own = (ownQ || ownSrc) && !s.applied;
    if (o.needCts && !c.cts && !own) continue;
    const waits = OWNER_STATES[c.s ?? ""] || (c.s === "partial" && !PAUSED.test(c.n ?? "") && isBlocked(c, blockedAt) && (own || s.at > (blockedAt.get(c.id) ?? 0)));
    if (waits && s.at > (c.queued ?? 0) && (own || s.at > (c.cts ?? 0))) out.set(c.id, s);
  }
  return out;
}

/** Repair: the answered card sets whose card still waits (matchAnsweredSets), as refs and the card ids to write. */
export function answeredCardRefs(items: Card[], sets: AnsweredSet[], blockedAt: Map<string, number>, o: AnsweredMatchOptions = {}): { messageIds: string[]; cards: string[] } {
  const m = matchAnsweredSets(items, sets, blockedAt, { ...o, needCts: true });
  return { messageIds: [...new Set([...m.values()].flatMap((s) => s.menuIds))], cards: [...m.keys()] };
}

/** Card id -> tsMs of its newest receipt when that receipt is "blocked" (receipts/<file>.json). */
export function blockedReceipts(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const [id, r] of readReceipts(dir)) {
    const at = Number(r.tsMs);
    if (r.result === "blocked" && at > 0) out.set(id, at);
  }
  return out;
}

/** Rig-local HH:MM (the bot runs with the owner's time zone). */
export function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Owner 2026-10-25 (card answered-clears-needs): the card leaves Needs you at once, worded "answered; working". */
export const queuedNote = (ms: number) => `📨 answered ${hhmm(ms)}; working`;

export interface MarkOptions {
  now?: number;
  file?: string;
  fm?: string;
  log?: (s: string) => void;
  /** Expand menu ids to their answer text ids: only when the whole set is answered (a partial answer must not queue sibling cards). */
  expand?: boolean;
  /** The owner asked back (noreask-clarify): a card blocked on the menu keeps q and its ⛔ row. */
  askedBack?: boolean;
  /** receipts/ dir (blocked cards); default FM_DIR/receipts. */
  receipts?: string;
  /** Short answer text per menu message id; a matched card with that q gets "📨 answered: <answer>" and its q cleared. */
  answers?: Map<string, string>;
  /** Repair (card ux-answer-moves-card): write only these card ids, whatever else the refs match. */
  only?: Set<string>;
  /** When true, also clears stale `job` field if present on a non-running card. */
  clearStaleJob?: boolean;
  /** Optional TurboLogHub for structured telemetry. */
  hub?: TurboLogHub;
}

export interface ClearCancelledOptions {
  file?: string;
  fm?: string;
  note?: string;
  /** Clear stale `job` field on cancelled cards when present (default true). */
  clearJob?: boolean;
  log?: (s: string) => void;
  hub?: TurboLogHub;
}
/** Note for a card whose q menu was answered: the short answer, cut at 120 chars. */
export function answeredNote(ms: number, answer: string): string {
  const a = answer.replace(/\s+/g, " ").trim();
  return a ? `📨 answered ${hhmm(ms)}: ${a.length > 120 ? `${a.slice(0, 119)}…` : a}` : queuedNote(ms);
}
/**
 * Card explain-autogrind-isolation-bwrap (2026-11-26): an answer must not erase the card's description. The answer
 * line goes first (readers match the "📨 answered" prefix); the earlier note follows after BEFORE_SEP, without an
 * older answer line (a second answer replaces the first) and without state lines the answer ends (a blocked
 * receipt, "needs check"/"Stopped"/"Paused" tags): keeping those would make the card look idle or blocked again.
 */
export const BEFORE_SEP = " ⏪ before: ";
const STATE_TAG = /\s*\[[^\]]*(?:needs check|⏹️ Stopped|Paused|no receipt|Receipt blocked)[^\]]*\]/gi;
export function keepNote(answerLine: string, prev: string | undefined): string {
  let p = String(prev ?? "").trim();
  if (p.startsWith("📨 answered")) { const i = p.indexOf(BEFORE_SEP); p = i >= 0 ? p.slice(i + BEFORE_SEP.length).trim() : ""; }
  if (/^(?:🧾|🧹|⏹️)/u.test(p) || /^(?:needs check|job ended|Receipt blocked)/i.test(p)) p = "";
  p = p.replace(STATE_TAG, "").trim();
  return p ? answerLine + BEFORE_SEP + p : answerLine;
}

/** Owner 2026-10-31 (card needs-you-route-answered): extra message ids for a response (menu ids -> answer text ids). */
let refExpander: (ids: string[]) => string[] = () => [];
export function setRefExpander(fn: (ids: string[]) => string[]): void {
  refExpander = fn;
}
/** Card answered-menu-clears-block: default answer texts (asks.json) for calls that pass no `answers`. */
let answerSource: () => Map<string, string> = () => new Map();
export function setAnswerSource(fn: () => Map<string, string>): void {
  answerSource = fn;
}
/** Card ux-answer-moves-card: answered ask sets with a card that own any of these menu message ids (asks.json). */
let cardSource: (menuIds: string[]) => AnsweredSet[] = () => [];
export function setCardSource(fn: (menuIds: string[]) => AnsweredSet[]): void {
  cardSource = fn;
}
/** Card ux-answer-moves-card: records that an answered set moved its card (AskStore.markApplied). */
let appliedSink: (setId: string, at: number) => void = () => {};
export function setAppliedSink(fn: (setId: string, at: number) => void): void {
  appliedSink = fn;
}
/** Card ux-answer-moves-card: menu message ids of open, unanswered questions (needsyou.ts openMenuMsgIds). */
let openMenuSource: () => Set<string> = () => new Set();
export function setOpenMenuSource(fn: () => Set<string>): void {
  openMenuSource = fn;
}

/**
 * Mark every matching card as queued. Never throws; returns the ids marked. Calls run one at a time (card
 * ux-answer-moves-card: a button pick makes two calls at once; the second must read the first one's writes).
 */
let markChain: Promise<unknown> = Promise.resolve();
export function markQueued(refs: ResponseRefs, o: MarkOptions = {}): Promise<string[]> {
  const p = markChain.then(() => markQueuedNow(refs, o));
  markChain = p.catch(() => {});
  return p;
}

/**
 * Canonical cleanup for cards whose `q` points at a cancelled menu.
 * Serialized with `markQueued`, validates via `cardLifecycleMachine` (`CANCEL_MENU`), uses `--from` CAS,
 * clears stale `q`, `action`, `queued`, and `job` cleanly, and logs every non-zero `fm` CLI exit via `turboWarn`/`turboError`.
 */
export function clearCancelledCards(menuIds: string[], o: ClearCancelledOptions = {}): Promise<string[]> {
  const p = markChain.then(() => clearCancelledCardsNow(menuIds, o));
  markChain = p.catch(() => {});
  return p;
}

function fmExitCode(e: unknown): number | undefined {
  if (e && typeof e === "object" && "code" in e && typeof e.code === "number") return e.code;
  return undefined;
}

function asCardStatus(s: string | undefined): CardStatus {
  if (s === "backlog" || s === "planned" || s === "running" || s === "waiting" || s === "open" || s === "blocked" || s === "partial" || s === "done") {
    return s;
  }
  return "backlog";
}

function stepCardLifecycle(
  cardId: string,
  fromStatus: CardStatus,
  event: { type: "ANSWER_MENU"; jobPaneLive?: boolean } | { type: "CANCEL_MENU" },
  hasOpenMenu: boolean,
  hasAction: boolean,
  hub: TurboLogHub,
  fn: string,
  line: number,
): { nextStatus: CardStatus; needsYouBefore: NeedsYouGroup; needsYouAfter: NeedsYouGroup } {
  const needsYouBefore = computeNeedsYouGroup({
    status: fromStatus,
    hasOpenMenu,
    hasAction,
    queuedBadge: false,
    blockedByCount: fromStatus === "blocked" ? 1 : 0,
  });
  const actor = createActor(cardLifecycleMachine, {
    id: `card:${cardId}`,
    input: { cardId, hasOpenMenu, hasAction, jobPaneLive: false },
  });
  actor.start();
  // Drive the actor into the card's current state so CANCEL_MENU / ANSWER_MENU transitions are checked against the canonical chart.
  if (fromStatus === "planned") actor.send({ type: "PLAN" });
  else if (fromStatus === "waiting") {
    actor.send({ type: "PLAN" });
    actor.send({ type: "WAIT_ON_OWNER", hasOpenMenu, hasAction });
  } else if (fromStatus === "open") {
    actor.send({ type: "PLAN" });
    actor.send({ type: "OPEN_QUESTION", hasOpenMenu, hasAction });
  } else if (fromStatus === "blocked") actor.send({ type: "BLOCK", blockedByCount: 1, hasOpenMenu, hasAction });
  else if (fromStatus === "partial") {
    actor.send({ type: "START_WORK" });
    actor.send({ type: "MARK_PARTIAL", hasAction });
  }
  actor.send(event);
  const snap = actor.getSnapshot();
  actor.stop();
  const nextStatus = snap.context.status;
  const needsYouAfter = snap.context.needsYouGroup;
  turboState(
    {
      file: FILE,
      line,
      fn,
      machineId: "cardLifecycle",
      actorId: `card:${cardId}`,
      cardId,
      prevState: fromStatus,
      nextState: nextStatus,
      eventType: event.type,
      stateContext: { needsYouBefore, needsYouAfter, hasOpenMenu: snap.context.hasOpenMenu, hasAction: snap.context.hasAction },
    },
    hub,
  );
  return { nextStatus, needsYouBefore, needsYouAfter };
}

async function clearCancelledCardsNow(menuIds: string[], o: ClearCancelledOptions): Promise<string[]> {
  const log = o.log ?? (() => {});
  const hub = o.hub ?? turboHub;
  const ids = new Set(menuIds.filter(Boolean));
  if (!ids.size) return [];
  let items: Card[];
  try {
    items = parseCards(readFileSync(o.file ?? ITEMS_FILE, "utf8"));
  } catch (e) {
    const msg = errText(e);
    turboError({ file: FILE, line: 342, fn: "clearCancelledCardsNow", label: "queued-cancel-read-failed" }, "error", e, msg, hub);
    log(`ask cancel: cannot read the tracker: ${msg}`);
    return [];
  }
  const { FM_AUTO: _auto, ...base } = process.env;
  const env = { ...base, FM_BY: QUEUED_BY };
  const fm = o.fm ?? FM_BIN;
  const cancelNote = o.note ?? CANCEL_NOTE;
  const clearJob = o.clearJob ?? true;
  const cleared: string[] = [];

  for (const card of items) {
    const q = messageIdOf(card.q);
    if (!card.id || !q || !ids.has(q) || !CANCEL_STATES[card.s ?? ""]) continue;
    const cardId = card.id;
    const fromStatus = asCardStatus(card.s);
    // 1. Move to partial with CAS --from (fm refuses removing q/action while still waiting/open).
    try {
      await run(fm, ["set", cardId, "partial", cancelNote, "--from", CANCEL_FROM], { env, timeout: 10_000 });
    } catch (e) {
      const code = fmExitCode(e);
      const detail = errText(e).slice(0, 200);
      if (code === FM_MOVED) {
        turboWarn(
          { file: FILE, line: 367, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-cas-moved" },
          "casMoved",
          { cardId, fromStatus, exitCode: code, detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} moved, not updated: ${detail}`);
      } else {
        turboError(
          { file: FILE, line: 376, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-fm-failed" },
          "fmError",
          { cardId, step: "set-partial", exitCode: code, detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} set failed: ${detail}`);
      }
      continue;
    }

    const stepErrors: string[] = [];
    // 2. Always remove stale q link pointing at the cancelled menu.
    try {
      await run(fm, ["q", cardId, "-"], { env, timeout: 10_000 });
    } catch (e) {
      const detail = errText(e).slice(0, 200);
      stepErrors.push(`q: ${detail}`);
      turboError(
        { file: FILE, line: 396, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-q-failed" },
        "fmError",
        { cardId, step: "clear-q", exitCode: fmExitCode(e), detail },
        undefined,
        hub,
      );
      log(`ask cancel: card ${cardId} q clear failed: ${detail}`);
    }
    // 3. Remove stale owner action so card never stays stuck in Needs You.
    if (card.action?.trim()) {
      try {
        await run(fm, ["action", cardId, "-", "--from", "partial"], { env, timeout: 10_000 });
      } catch (e) {
        const detail = errText(e).slice(0, 200);
        stepErrors.push(`action: ${detail}`);
        turboWarn(
          { file: FILE, line: 412, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-action-failed" },
          "fmWarn",
          { cardId, step: "clear-action", exitCode: fmExitCode(e), detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} action clear failed: ${detail}`);
      }
    }
    // 4. Remove stale queued badge if present (CANCEL_MENU clears queuedBadge).
    if (card.queued) {
      try {
        await run(fm, ["field", cardId, "queued", "-"], { env, timeout: 10_000 });
      } catch (e) {
        const detail = errText(e).slice(0, 200);
        stepErrors.push(`queued: ${detail}`);
        turboWarn(
          { file: FILE, line: 429, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-queued-failed" },
          "fmWarn",
          { cardId, step: "clear-queued", exitCode: fmExitCode(e), detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} queued clear failed: ${detail}`);
      }
    }
    // 5. Remove stale job field when present on a cancelled non-running card.
    if (clearJob && card.job?.trim()) {
      try {
        await run(fm, ["field", cardId, "job", "-"], { env, timeout: 10_000 });
      } catch (e) {
        const detail = errText(e).slice(0, 200);
        stepErrors.push(`job: ${detail}`);
        turboWarn(
          { file: FILE, line: 446, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-job-failed" },
          "fmWarn",
          { cardId, step: "clear-job", exitCode: fmExitCode(e), detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} job clear failed: ${detail}`);
      }
    }

    stepCardLifecycle(cardId, fromStatus, { type: "CANCEL_MENU" }, true, Boolean(card.action?.trim()), hub, "clearCancelledCardsNow", 458);
    turboLog(
      { file: FILE, line: 460, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-cleared" },
      "cardCancelled",
      {
        cardId,
        fromStatus,
        clearedQ: true,
        clearedAction: Boolean(card.action?.trim()),
        clearedQueued: Boolean(card.queued),
        clearedJob: Boolean(clearJob && card.job?.trim()),
        stepErrors,
      },
      `cleared cancelled card ${cardId}`,
      hub,
    );
    log(`ask cancel: card ${cardId} → partial (q removed)`);
    cleared.push(cardId);
  }
  return cleared;
}

async function markQueuedNow(refs: ResponseRefs, o: MarkOptions): Promise<string[]> {
  const log = o.log ?? (() => {});
  const hub = o.hub ?? turboHub;
  if (!refs.messageIds.length && !refs.itemIds.length) return [];
  if (o.expand) try {
    refs = { ...refs, messageIds: [...new Set([...refs.messageIds, ...refExpander(refs.messageIds)])] };
  } catch (e) {
    turboWarn({ file: FILE, line: 486, fn: "markQueuedNow", label: "queued-expand-failed" }, "error", e, undefined, hub);
    log(`queued: expand failed: ${errText(e)}`);
  }
  let items: Card[];
  try {
    items = parseCards(readFileSync(o.file ?? ITEMS_FILE, "utf8"));
  } catch (e) {
    turboError({ file: FILE, line: 493, fn: "markQueuedNow", label: "queued-read-failed" }, "error", e, undefined, hub);
    log(`queued: cannot read the tracker: ${errText(e)}`);
    return [];
  }
  const blockedAt = o.askedBack ? new Map<string, number>() : blockedReceipts(o.receipts ?? join(FM_DIR, "receipts"));
  // Card ux-answer-moves-card: the answered set's own card moves too (asked back = no answer, no set).
  let sets: AnsweredSet[] = [];
  if (!o.askedBack) try { sets = cardSource(refs.messageIds); } catch (e) { turboWarn({ file: FILE, line: 500, fn: "markQueuedNow", label: "queued-card-source-failed" }, "error", e, undefined, hub); log(`queued: card source failed: ${errText(e)}`); }
  let openMenus = new Set<string>();
  if (sets.length) try { openMenus = openMenuSource(); } catch (e) { turboWarn({ file: FILE, line: 502, fn: "markQueuedNow", label: "queued-open-menus-failed" }, "error", e, undefined, hub); log(`queued: open menus failed: ${errText(e)}`); }
  const bySet = matchAnsweredSets(items, sets, blockedAt, { openMenus });
  const ids = [...new Set([...matchCards(items, refs, blockedAt), ...bySet.keys()])].filter((id) => !o.only || o.only.has(id));
  if (!ids.length) return [];
  let answers = o.answers;
  if (!answers) try { answers = answerSource(); } catch { answers = new Map(); }
  const now = o.now ?? Date.now();
  // An owner response is not an fm-autoclear change, so FM_AUTO is dropped.
  const { FM_AUTO: _auto, ...base } = process.env;
  const env = { ...base, FM_BY: ANSWER_BY };
  const fm = o.fm ?? FM_BIN;
  const done: string[] = [];
  const byId = new Map(items.map((c) => [c.id, c]));
  for (const id of ids) {
    const c = byId.get(id);
    const set = bySet.get(id);
    const qMid = messageIdOf(c?.q);
    // q goes whenever it links the answered menu: a partial card's own menu (refs), a menu of the answered set,
    // or a waiting/open/blocked card whose q menu has an explicit recorded answer.
    const answered =
      qMid !== undefined &&
      ((c?.s === "partial" && refs.messageIds.includes(qMid)) ||
        !!set?.menuIds.includes(qMid) ||
        (refs.messageIds.includes(qMid) && answers.has(qMid)));
    const setText = set ? set.menuIds.map((m) => answers.get(m) ?? "").filter(Boolean).join("; ") : "";
    const note = keepNote(answered && answers.has(qMid!) ? answeredNote(now, answers.get(qMid!)!) : setText ? answeredNote(now, setText) : queuedNote(now), c?.n);
    try {
      await run(fm, ["field", id, "queued", String(now)], { env, timeout: 10_000 });
    } catch (e) {
      const detail = errText(e).slice(0, 200);
      turboError(
        { file: FILE, line: 533, fn: "markQueuedNow", cardId: id, label: "queued-fm-field-failed" },
        "fmError",
        { cardId: id, step: "field-queued", exitCode: fmExitCode(e), detail },
        undefined,
        hub,
      );
      log(`queued: fm failed for ${id}: ${detail}`);
      continue;
    }
    try {
      // Compare-and-set (card sma-fm-set-cas): a card a job moved since the read (running, done, ...) is not written.
      await run(fm, ["set", id, "partial", note, "--from", ANSWER_FROM], { env, timeout: 10_000 });
    } catch (e) {
      const code = fmExitCode(e);
      const moved = code === FM_MOVED;
      const detail = errText(e).slice(0, 200);
      if (moved) {
        turboWarn(
          { file: FILE, line: 551, fn: "markQueuedNow", cardId: id, label: "queued-fm-cas-moved" },
          "casMoved",
          { cardId: id, exitCode: code, detail },
          undefined,
          hub,
        );
      } else {
        turboError(
          { file: FILE, line: 559, fn: "markQueuedNow", cardId: id, label: "queued-fm-set-failed" },
          "fmError",
          { cardId: id, step: "set-partial", exitCode: code, detail },
          undefined,
          hub,
        );
      }
      log(`queued: ${moved ? "card moved, not marked" : "fm failed"} for ${id}: ${detail}`);
      // The queued mark belongs to the state change it was written for: undo it when the set was not written (a moved
      // card's new state has no queued mark; else the card keeps its earlier mark, if any).
      const back = !moved && c?.queued ? String(c.queued) : "-";
      await run(fm, ["field", id, "queued", back], { env, timeout: 10_000 }).catch((x) => {
        const undoDetail = errText(x).slice(0, 200);
        turboError(
          { file: FILE, line: 574, fn: "markQueuedNow", cardId: id, label: "queued-fm-undo-failed" },
          "fmError",
          { cardId: id, step: "undo-queued", exitCode: fmExitCode(x), detail: undoDetail },
          undefined,
          hub,
        );
        log(`queued: undo failed for ${id}: ${undoDetail}`);
      });
      continue;
    }
    // The answered menu is no longer an open question: q goes, so no board links it (src keeps the history).
    if (answered) {
      await run(fm, ["q", id, "-"], { env, timeout: 10_000 }).catch((e) => {
        const detail = errText(e).slice(0, 200);
        turboError(
          { file: FILE, line: 589, fn: "markQueuedNow", cardId: id, label: "queued-fm-clear-q-failed" },
          "fmError",
          { cardId: id, step: "clear-q", exitCode: fmExitCode(e), detail },
          undefined,
          hub,
        );
        log(`queued: q not removed for ${id}: ${detail}`);
      });
    }
    // Clear stale owner action once the card has moved off waiting/open/blocked so it never lingers in Needs You.
    if (c?.action?.trim()) {
      await run(fm, ["action", id, "-", "--from", "partial"], { env, timeout: 10_000 }).catch((e) => {
        const detail = errText(e).slice(0, 200);
        turboWarn(
          { file: FILE, line: 604, fn: "markQueuedNow", cardId: id, label: "queued-fm-clear-action-failed" },
          "fmWarn",
          { cardId: id, step: "clear-action", exitCode: fmExitCode(e), detail },
          undefined,
          hub,
        );
        log(`queued: action not removed for ${id}: ${detail}`);
      });
    }
    // Optionally clear stale job tag when requested on a non-running card.
    if (o.clearStaleJob && c?.job?.trim()) {
      await run(fm, ["field", id, "job", "-"], { env, timeout: 10_000 }).catch((e) => {
        const detail = errText(e).slice(0, 200);
        turboWarn(
          { file: FILE, line: 618, fn: "markQueuedNow", cardId: id, label: "queued-fm-clear-job-failed" },
          "fmWarn",
          { cardId: id, step: "clear-job", exitCode: fmExitCode(e), detail },
          undefined,
          hub,
        );
        log(`queued: job not removed for ${id}: ${detail}`);
      });
    }
    stepCardLifecycle(id, asCardStatus(c?.s), { type: "ANSWER_MENU", jobPaneLive: false }, Boolean(qMid), Boolean(c?.action?.trim()), hub, "markQueuedNow", 627);
    turboLog(
      { file: FILE, line: 629, fn: "markQueuedNow", cardId: id, label: "queued-card-marked" },
      "cardMarkedQueued",
      { cardId: id, fromStatus: c?.s, clearedQ: answered, clearedAction: Boolean(c?.action?.trim()), clearedJob: Boolean(o.clearStaleJob && c?.job?.trim()) },
      undefined,
      hub,
    );
    // Each answer moves its card once: a later re-block on the same menu is the worker's new state.
    if (set?.setId) try { appliedSink(set.setId, now); } catch (e) { turboWarn({ file: FILE, line: 636, fn: "markQueuedNow", cardId: id, label: "queued-applied-sink-failed" }, "error", e, undefined, hub); log(`queued: applied mark failed for ${id}: ${errText(e)}`); }
    done.push(id);
  }
  if (done.length) log(`queued: owner responded; marked ${done.join(", ")}`);
  return done;
}

/** Cards from items.json text; entries that are not objects are skipped, string fields only. */
export function parseCards(text: string): Card[] {
  const raw: unknown = JSON.parse(text);
  const list: unknown[] = raw && typeof raw === "object" && "items" in raw && Array.isArray(raw.items) ? raw.items : [];
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  return list.flatMap((x) => {
    if (!x || typeof x !== "object") return [];
    const action = "action" in x && typeof x.action === "string" && x.action.trim() ? x.action : undefined;
    const job = "job" in x && typeof x.job === "string" && x.job.trim() ? x.job : undefined;
    return [
      {
        id: "id" in x ? str(x.id) : undefined,
        s: "s" in x ? str(x.s) : undefined,
        q: "q" in x ? str(x.q) : undefined,
        src: "src" in x ? str(x.src) : undefined,
        until: "until" in x ? str(x.until) : undefined,
        ...("queued" in x && Number(x.queued) > 0 ? { queued: Number(x.queued) } : {}),
        ...lastWrite(x),
        ...("t" in x && typeof x.t === "string" ? { t: x.t } : {}),
        ...("window" in x && typeof x.window === "string" && x.window.trim() ? { window: x.window } : {}),
        ...("gate" in x && x.gate !== undefined ? { gate: x.gate } : {}),
        ...("n" in x && typeof x.n === "string" ? { n: x.n } : {}),
        ...(action !== undefined ? { action } : {}),
        ...(job !== undefined ? { job } : {}),
      },
    ];
  });
}
/**
 * Card ux-answer-moves-card: ms of the card's newest write that is not one of the bot's own answer marks
 * (ANSWER_BY; fm `hist` keeps the last 5 writers), else `cts`. A queued mark whose CAS set then failed must not hide
 * the answer from the repair; a successful mark is covered by `queued`.
 */
function lastWrite(x: object): { cts?: number } {
  const cts = "cts" in x && Number(x.cts) > 0 ? { cts: Number(x.cts) } : {};
  const hist: unknown[] = "hist" in x && Array.isArray(x.hist) ? x.hist : [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i];
    if (!h || typeof h !== "object" || ("by" in h && h.by === ANSWER_BY)) continue;
    const at = "cts" in h ? Number(h.cts) : 0;
    if (at > 0) return { cts: at };
  }
  return cts;
}

/** stderr of a failed execFile (fm prints its refusal there), else the error message. */
function errText(e: unknown): string {
  if (e && typeof e === "object" && "stderr" in e && typeof e.stderr === "string" && e.stderr.trim()) return e.stderr.trim();
  return e instanceof Error ? e.message : String(e);
}

/**
 * Card answered-menu-clears-block (owner 2026-11-05): menu message ids of partial cards whose q menu is already
 * answered (the one-time repair at bot start; markQueued then applies the answer like a live one).
 */
export function answeredBlockedRefs(items: Card[], answers: Map<string, string>, blockedAt: Map<string, number>): string[] {
  const out: string[] = [];
  for (const c of items) {
    const q = messageIdOf(c.q);
    if (c.id && c.s === "partial" && q && answers.has(q) && isBlocked(c, blockedAt)) out.push(q);
  }
  return out;
}
