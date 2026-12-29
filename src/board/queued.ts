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
 * Order of the two mc writes: `mc field <id> queued <epoch ms>` first, then `mc set <id> partial "📨 Queued: …"`.
 * mc refuses mc-autoclear writes that move a card with `queued` back to waiting/open/blocked, so the field first
 * also covers an mc-autoclear run that read the card before this change. `mc set … partial` records `queuedFrom`.
 * Any later set to another state (running, done, a new question) removes both fields, so the badge ends there.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createActor } from "xstate";
import { MC_DIR } from "../config.ts";
import { isCardGateQuestion, leadCardId } from "../ask/card-gate.ts";
import { isUndatedGate, untilHolds } from "./blockers.ts";
import { readAskSets } from "./needsyou.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { cardLifecycleMachine, computeNeedsYouGroup, type CardStatus, type NeedsYouGroup } from "../machines/card-lifecycle.machine.ts";
import { readReceipts } from "./masterqueue.ts";

const FILE = "src/queued.ts";
const run = promisify(execFile);
export const ITEMS_FILE = process.env.OMP_MC_ITEMS ?? join(MC_DIR, "items.json");
export const MC_BIN = process.env.OMP_MC_BIN ?? join(homedir(), ".local/bin/mc");
/** `by` on the card (mc MC_BY): the owner's own response, received by the Discord bot. */
export const QUEUED_BY = "owner:discord";
/** `by` of markQueued's answer marks (card ux-answer-moves-card): lastWrite skips only these writes. */
export const ANSWER_BY = "owner:discord:answer";
/** `by` of a question link moved from a folded duplicate to the kept menu (foldrelink.ts): no news, so lastWrite skips it. */
export const RELINK_BY = "bot:fold-relink";
export const OWNER_STATES: Record<string, true> = { waiting: true, open: true, blocked: true };

export interface Card {
  id?: string;
  s?: string;
  t?: string;
  q?: string;
  src?: string;
  until?: string;
  window?: string;
  gate?: unknown;
  /** ms of the last owner answer (mc field queued). */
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
  /** Menu message ids of the duplicates closed in favor of this set: the card's `q` may still link one of them. */
  folded?: string[];
  /** Another open question still waits for the card: this answer does not move it yet. */
  held?: boolean;
  /** ms the bot already moved the card on this answer (each answer moves its card once). */
  applied?: number;
}

const ownsMenu = (s: AnsweredSet, mid: string | undefined): boolean => mid !== undefined && (s.menuIds.includes(mid) || !!s.folded?.includes(mid));

/** States an answer moves to queued (partial + `queued`). mc set --from: a card that moved meanwhile is not written. */
export const ANSWER_FROM = "blocked,waiting,open,partial";
/** States eligible for cancel cleanup (waiting/open/blocked, plus partial cards carrying a stale cancelled `q`). */
export const CANCEL_FROM = "waiting,open,blocked,partial";
export const CANCEL_NOTE = "🚫 question cancelled by owner";
/** mc exit code for a refused compare-and-set (kit/bin/mc MOVED). */
const MC_MOVED = 3;
/** mc gate-answer: the card note is not the one that the owner-gate menu showed (kit/bin/mc STALE_ANSWER). */
const MC_STALE_ANSWER = 5;
const CANCEL_STATES: Record<string, true> = { waiting: true, open: true, blocked: true, partial: true };

export interface ResponseRefs {
  messageIds: string[];
  /** Card ask-folded-card-moves-on-answer: menus closed in favor of the answered one. Only a card's `q` matches them. */
  folded?: string[];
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
  const asked = new Set([...refs.messageIds, ...(refs.folded ?? [])]);
  const named = new Set(refs.itemIds);
  const out: string[] = [];
  for (const c of items) {
    if (!c.id || !(OWNER_STATES[c.s ?? ""] || c.s === "partial") || untilHolds(c.until) || isUndatedGate(c)) continue;
    const q = messageIdOf(c.q);
    // Card answered-menu-clears-block (owner 2026-11-05): a card a worker set partial with a blocked receipt keeps its
    // owner question in q; an answer to that exact menu also matches it. Only while the blocked receipt is newer than
    // the last owner answer (`queued`): a partial card in progress, or one already answered, is never re-queued.
    if (c.s === "partial") {
      if (q && asked.has(q) && isBlocked(c, blockedAt)) out.push(c.id);
      continue;
    }
    const src = messageIdOf(c.src);
    if (named.has(c.id) || (q && asked.has(q)) || (src && msgs.has(src))) out.push(c.id);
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
  const free = sets.filter((s) => s.card && !s.held);
  for (const s of free) if (s.at > (newest.get(s.card)?.at ?? 0)) newest.set(s.card, s);
  const out = new Map<string, AnsweredSet>();
  for (const c of items) {
    // The answer the card links wins over a newer answer of another menu that names the card (each has its own row). An
    // src link (see ownSrc) is never cleared, so it does not count once a newer answer moved the card.
    const bySrc = c.q === undefined && /🧾 Receipt blocked/.test(c.n ?? "");
    const links = (x: AnsweredSet) => ownsMenu(x, messageIdOf(c.q)) || (bySrc && ownsMenu(x, messageIdOf(c.src)) && !sets.some((y) => y.card === c.id && y.applied && y.at > x.at));
    const s = c.id ? (free.filter((x) => x.card === c.id && !x.applied && x.at > (c.queued ?? 0) && links(x)).sort((a, b) => b.at - a.at)[0] ?? newest.get(c.id)) : undefined;
    if (!s || !c.id || untilHolds(c.until) || isUndatedGate(c)) continue;
    const qMid = messageIdOf(c.q);
    const ownQ = ownsMenu(s, qMid);
    if (qMid !== undefined && !ownQ && o.openMenus?.has(qMid)) continue;
    // A worker's blocked receipt --src reaches the card as src (mc-autoclear R11, needsyou receiptSrc): it counts only
    // on a receipt-blocked card without q (src is never cleared, so an older src must not stand for the question).
    const ownSrc = qMid === undefined && /🧾 Receipt blocked/.test(c.n ?? "") && ownsMenu(s, messageIdOf(c.src));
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
  return { messageIds: [...new Set([...m.values()].flatMap((s) => [...s.menuIds, ...(s.folded ?? [])]))], cards: [...m.keys()] };
}

/**
 * Repair: cards that wait with a question link to a folded duplicate whose kept menu is answered, when no open question
 * waits for them (any more). Only cards without a row of their own (`sets`), for a duplicate that named no card. Each
 * answer moves a card once: when a worker writes the dead link again, that is the card's new state.
 */
export function foldedLinkRefs(items: Card[], sets: AnsweredSet[], fold: FoldState, blockedAt: Map<string, number>): { messageIds: string[]; cards: string[] } {
  const linked = items.filter((c) => {
    const mid = messageIdOf(c.q);
    const a = fold.answers.get(mid ?? "");
    if (c.s === "partial" && PAUSED.test(c.n ?? "")) return false;
    return c.id && a && a.at > Math.max(c.queued ?? 0, a.applied[c.id] ?? 0) && !fold.stillAsked.has(c.id) && !sets.some((s) => s.card === c.id && ownsMenu(s, mid));
  });
  const messageIds = [...new Set(linked.map((c) => messageIdOf(c.q)!))];
  return { messageIds, cards: matchCards(linked, { messageIds, itemIds: [] }, blockedAt) };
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
  mc?: string;
  log?: (s: string) => void;
  /** Expand menu ids to their answer text ids: only when the whole set is answered (a partial answer must not queue sibling cards). */
  expand?: boolean;
  /** The owner asked back (noreask-clarify): a card blocked on the menu keeps q and its ⛔ row. */
  askedBack?: boolean;
  /** Card gate-note-changed-after-menu: the owner's reply asks back or puts the question off (leavesOpen), so an unanswered owner-gate menu is not compared. */
  noAnswer?: boolean;
  /** receipts/ dir (blocked cards); default MC_DIR/receipts. */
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
  mc?: string;
  note?: string;
  /** Clear stale `job` field on cancelled cards when present (default true). */
  clearJob?: boolean;
  /** Card ask-folded-card-moves-on-answer: a card that still waits for another question stays as it is. */
  keep?: (card: string, menuId: string) => boolean;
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
let appliedSink: (setId: string, at: number, card: string) => void = () => {};
export function setAppliedSink(fn: (setId: string, at: number, card: string) => void): void {
  appliedSink = fn;
}
/** Card ask-folded-card-moves-on-answer: state of the duplicates that were closed in favor of a kept menu (AskStore). */
export interface FoldState {
  /** Cards an open question waits for. */
  stillAsked: Set<string>;
  /** Folded menu message id -> the answer of its kept set, and the cards that answer already moved (ms). */
  answers: Map<string, { setId: string; at: number; applied: Record<string, number> }>;
  /** Folded menu message ids whose kept set no longer waits for the owner (answered, cancelled or closed). */
  dead: Set<string>;
  /** Card ask-fold-relinks-cards: the bot changed the question link of `card` from `from` to message `to` of the kept menu. */
  relinked: { card: string; from: string; to: string }[];
  /** The card moved: its relinks are history. */
  moved: (card: string) => void;
}
export const noFolds = (): FoldState => ({ stillAsked: new Set(), answers: new Map(), dead: new Set(), relinked: [], moved: () => {} });
/**
 * The cards with the duplicate they linked before the bot linked the kept menu. That link is what a job asked: a half
 * answer or an ask-back on the kept menu moves no such card, and an answer on the duplicate itself still does.
 */
export function originalLinks(items: Card[], fold: FoldState): Card[] {
  if (!fold.relinked.length) return items;
  return items.map((c) => {
    const mid = messageIdOf(c.q);
    const r = mid && fold.relinked.find((x) => x.card === c.id && x.to === mid);
    return r ? { ...c, q: r.from } : c;
  });
}
let foldSource: () => FoldState = noFolds;
export function setFoldSource(fn: () => FoldState): void {
  foldSource = fn;
}
/** Card gate-note-changed-after-menu: message id -> card of the owner-gate menus of mc-autoclear R20 (one question that names its card). */
export function gateMenus(file: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const s of [...readAskSets(file), ...readAskSets(file, true)]) {
    const q = s.questions[0]?.question ?? "";
    const card = leadCardId(q);
    if (s.questions.length !== 1 || !card || !isCardGateQuestion(q)) continue;
    for (const id of [...Object.values(s.messageIds ?? {}), ...((s as { partIds?: string[] }).partIds ?? [])]) out.set(id, card);
  }
  return out;
}
let gateMenuSource: () => Map<string, string> = () => new Map();
export function setGateMenuSource(fn: () => Map<string, string>): void {
  gateMenuSource = fn;
}
/** Menu message id -> card whose note changed after that menu, so the owner's answer on it was not used. Kept for the agent turn. */
const staleAnswers = new Map<string, string>();
/** Text for the agent turn of an answer on these menus: the cards it does not count for. "" when it counts. Call it after markQueued. */
export function staleAnswerNotice(menuIds: (string | null | undefined)[]): string {
  const cards = [...new Set(menuIds.flatMap((m) => (m && staleAnswers.get(m)) || []))];
  return cards.map((id) => `\n\n⚠️ The note of card ${id} changed after this menu was posted, so the owner's answer does not count for it. Do not start, approve or release the card on this answer. ` +
    "The bot asks again when the new note still names an owner gate. When the owner typed an instruction, compare it with the note as it is now before you follow it.").join("");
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
  return inMarkChain(() => markQueuedNow(refs, o));
}
/** Run after every tracker write of this module that was asked for earlier. */
export function inMarkChain<T>(fn: () => Promise<T>): Promise<T> {
  const p = markChain.then(fn);
  markChain = p.catch(() => {});
  return p;
}

/**
 * Canonical cleanup for cards whose `q` points at a cancelled menu.
 * Serialized with `markQueued`, validates via `cardLifecycleMachine` (`CANCEL_MENU`), uses `--from` CAS,
 * clears stale `q`, `action`, `queued`, and `job` cleanly, and logs every non-zero `mc` CLI exit via `turboWarn`/`turboError`.
 */
export function clearCancelledCards(menuIds: string[], o: ClearCancelledOptions = {}): Promise<string[]> {
  return inMarkChain(() => clearCancelledCardsNow(menuIds, o));
}

function mcExitCode(e: unknown): number | undefined {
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
  let fold = noFolds();
  try { fold = foldSource(); items = originalLinks(items, fold); } catch (e) { log(`ask cancel: fold source failed: ${errText(e)}`); }
  const { MC_AUTO: _auto, ...base } = process.env;
  const env = { ...base, MC_BY: QUEUED_BY };
  const mc = o.mc ?? MC_BIN;
  const cancelNote = o.note ?? CANCEL_NOTE;
  const clearJob = o.clearJob ?? true;
  const cleared: string[] = [];

  for (const card of items) {
    const q = messageIdOf(card.q);
    if (!card.id || !q || !ids.has(q) || !CANCEL_STATES[card.s ?? ""] || o.keep?.(card.id, q)) continue;
    const cardId = card.id;
    const fromStatus = asCardStatus(card.s);
    // 1. Move to partial with CAS --from (mc refuses removing q/action while still waiting/open).
    try {
      await run(mc, ["set", cardId, "partial", cancelNote, "--from", CANCEL_FROM], { env, timeout: 10_000 });
    } catch (e) {
      const code = mcExitCode(e);
      const detail = errText(e).slice(0, 200);
      if (code === MC_MOVED) {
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
          { file: FILE, line: 376, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-mc-failed" },
          "mcError",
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
      await run(mc, ["q", cardId, "-"], { env, timeout: 10_000 });
    } catch (e) {
      const detail = errText(e).slice(0, 200);
      stepErrors.push(`q: ${detail}`);
      turboError(
        { file: FILE, line: 396, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-q-failed" },
        "mcError",
        { cardId, step: "clear-q", exitCode: mcExitCode(e), detail },
        undefined,
        hub,
      );
      log(`ask cancel: card ${cardId} q clear failed: ${detail}`);
    }
    // 3. Remove stale owner action so card never stays stuck in Needs You.
    if (card.action?.trim()) {
      try {
        await run(mc, ["action", cardId, "-", "--from", "partial"], { env, timeout: 10_000 });
      } catch (e) {
        const detail = errText(e).slice(0, 200);
        stepErrors.push(`action: ${detail}`);
        turboWarn(
          { file: FILE, line: 412, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-action-failed" },
          "mcWarn",
          { cardId, step: "clear-action", exitCode: mcExitCode(e), detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} action clear failed: ${detail}`);
      }
    }
    // 4. Remove stale queued badge if present (CANCEL_MENU clears queuedBadge).
    if (card.queued) {
      try {
        await run(mc, ["field", cardId, "queued", "-"], { env, timeout: 10_000 });
      } catch (e) {
        const detail = errText(e).slice(0, 200);
        stepErrors.push(`queued: ${detail}`);
        turboWarn(
          { file: FILE, line: 429, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-queued-failed" },
          "mcWarn",
          { cardId, step: "clear-queued", exitCode: mcExitCode(e), detail },
          undefined,
          hub,
        );
        log(`ask cancel: card ${cardId} queued clear failed: ${detail}`);
      }
    }
    // 5. Remove stale job field when present on a cancelled non-running card.
    if (clearJob && card.job?.trim()) {
      try {
        await run(mc, ["field", cardId, "job", "-"], { env, timeout: 10_000 });
      } catch (e) {
        const detail = errText(e).slice(0, 200);
        stepErrors.push(`job: ${detail}`);
        turboWarn(
          { file: FILE, line: 446, fn: "clearCancelledCardsNow", cardId, label: "queued-cancel-clear-job-failed" },
          "mcWarn",
          { cardId, step: "clear-job", exitCode: mcExitCode(e), detail },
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
    fold.moved(cardId);
    cleared.push(cardId);
  }
  return cleared;
}

/**
 * Card gate-note-changed-after-menu: the cards whose owner-gate menu is one of these messages and showed another note than the
 * card has now. The answer does not count for them. mc compares under its lock, takes the link and the step off the card and keeps
 * the note, so R20 asks again. In any state but running and done: there the note is the job's own progress.
 * One menu decides per card: the kept one before the duplicates that were closed in favor of it (`fold.dead`), because a
 * duplicate can show an older note than the menu that the owner answered.
 */
async function staleGateAnswers(items: Card[], messageIds: string[], answers: Map<string, string>, fold: FoldState, o: MarkOptions, log: (s: string) => void, hub: TurboLogHub): Promise<Set<string>> {
  const stale = new Set<string>();
  let menus = new Map<string, string>();
  try { menus = gateMenuSource(); } catch (e) { turboWarn({ file: FILE, line: 550, fn: "staleGateAnswers", label: "queued-gate-menus-failed" }, "error", e, undefined, hub); log(`queued: owner-gate menus not read, notes not compared: ${errText(e)}`); }
  const { MC_AUTO: _auto, ...base } = process.env;
  // Not ANSWER_BY: lastWrite skips those writes, and the repair would then use the refused answer after all.
  const compare = (id: string, mid: string) => run(o.mc ?? MC_BIN, ["gate-answer", id, mid, answers.get(mid) ?? ""], { env: { ...base, MC_BY: "bot:note-changed" }, timeout: 10_000 });
  const compared = new Set<string>();
  for (const mid of [...messageIds.filter((m) => !fold.dead.has(m)), ...messageIds.filter((m) => fold.dead.has(m))]) {
    const id = menus.get(mid);
    const c = id ? items.find((x) => x.id === id) : undefined;
    if (o.noAnswer && !answers.has(mid)) continue; // the menu stays open for his answer
    // No q: the card went on after an earlier answer, and this is a word about it (a reply to the old menu).
    if (!id || !c?.q || compared.has(id) || c.s === "running" || c.s === "done" || (o.only && !o.only.has(id))) continue;
    compared.add(id);
    try {
      await compare(id, mid);
    } catch (e) {
      const code = mcExitCode(e);
      if (code === MC_STALE_ANSWER) {
        stale.add(id);
        // mc takes only the link to the menu it compared: a card that still links a duplicate gives that link up too.
        const linked = messageIdOf(c.q);
        if (linked && linked !== mid && fold.dead.has(linked)) await compare(id, linked).catch((x) => { if (mcExitCode(x) !== MC_STALE_ANSWER) log(`queued: link of ${id} to a closed duplicate not removed: ${errText(x).slice(0, 200)}`); });
        fold.moved(id);
        for (const m of messageIds) if (!menus.has(m) || menus.get(m) === id) staleAnswers.set(m, id);
        turboLog({ file: FILE, line: 563, fn: "staleGateAnswers", cardId: id, label: "queued-note-changed" }, "answerNotCounted", { cardId: id, fromStatus: c.s }, undefined, hub);
        log(`queued: the note of ${id} changed after its menu; the answer does not count, mc-autoclear asks again`);
        continue;
      }
      const detail = errText(e).slice(0, 200);
      turboWarn({ file: FILE, line: 568, fn: "staleGateAnswers", cardId: id, label: "queued-gate-answer-failed" }, "mcWarn", { cardId: id, step: "gate-answer", exitCode: code, detail }, undefined, hub);
      log(`queued: note of ${id} not compared with its menu, the answer is used: ${detail}`);
    }
  }
  return stale;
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
  let fold = noFolds();
  try { fold = foldSource(); } catch (e) { turboWarn({ file: FILE, line: 570, fn: "markQueuedNow", label: "queued-fold-source-failed" }, "error", e, undefined, hub); log(`queued: fold source failed: ${errText(e)}`); }
  items = originalLinks(items, fold);
  const blockedAt = o.askedBack ? new Map<string, number>() : blockedReceipts(o.receipts ?? join(MC_DIR, "receipts"));
  // Card ux-answer-moves-card: the answered set's own card moves too (asked back = no answer, no set).
  let sets: AnsweredSet[] = [];
  if (!o.askedBack) try { sets = cardSource(refs.messageIds); } catch (e) { turboWarn({ file: FILE, line: 500, fn: "markQueuedNow", label: "queued-card-source-failed" }, "error", e, undefined, hub); log(`queued: card source failed: ${errText(e)}`); }
  let openMenus = new Set<string>();
  if (sets.length) try { openMenus = openMenuSource(); } catch (e) { turboWarn({ file: FILE, line: 502, fn: "markQueuedNow", label: "queued-open-menus-failed" }, "error", e, undefined, hub); log(`queued: open menus failed: ${errText(e)}`); }
  const bySet = matchAnsweredSets(items, sets, blockedAt, { openMenus });
  const byId = new Map(items.map((c) => [c.id, c]));
  // Card ask-folded-card-moves-on-answer: a card that another open question waits for does not move through its link to a
  // folded duplicate either, also when the duplicate named no card.
  const held = (id: string) => !refs.itemIds.includes(id) && fold.stillAsked.has(id) && fold.answers.has(messageIdOf(byId.get(id)?.q) ?? "");
  let answers = o.answers;
  if (!answers) try { answers = answerSource(); } catch { answers = new Map(); }
  const stale = o.askedBack ? new Set<string>() : await staleGateAnswers(items, refs.messageIds, answers, fold, o, log, hub);
  const ids = [...new Set([...matchCards(items, refs, blockedAt).filter((id) => !held(id)), ...bySet.keys()])].filter((id) => !stale.has(id) && (!o.only || o.only.has(id)));
  if (!ids.length) return [];
  const now = o.now ?? Date.now();
  // An owner response is not an mc-autoclear change, so MC_AUTO is dropped.
  const { MC_AUTO: _auto, ...base } = process.env;
  const env = { ...base, MC_BY: ANSWER_BY };
  const mc = o.mc ?? MC_BIN;
  const done: string[] = [];
  const asked = new Set([...refs.messageIds, ...(refs.folded ?? [])]);
  for (const id of ids) {
    const c = byId.get(id);
    const set = bySet.get(id);
    const qMid = messageIdOf(c?.q);
    // q goes whenever it links the answered menu: a partial card's own menu (refs), a menu of the answered set,
    // or a waiting/open/blocked card whose q menu has an explicit recorded answer.
    const answered =
      qMid !== undefined &&
      ((c?.s === "partial" && asked.has(qMid)) ||
        (!!set && ownsMenu(set, qMid)) ||
        (asked.has(qMid) && answers.has(qMid)));
    const setText = set ? set.menuIds.map((m) => answers.get(m) ?? "").filter(Boolean).join("; ") : "";
    // A card that was held until this answer: its q can still link a duplicate whose kept menu is done.
    const deadLink = !answered && !!set && qMid !== undefined && fold.dead.has(qMid);
    const note = keepNote(answered && answers.has(qMid!) ? answeredNote(now, answers.get(qMid!)!) : setText ? answeredNote(now, setText) : queuedNote(now), c?.n);
    try {
      await run(mc, ["field", id, "queued", String(now)], { env, timeout: 10_000 });
    } catch (e) {
      const detail = errText(e).slice(0, 200);
      turboError(
        { file: FILE, line: 533, fn: "markQueuedNow", cardId: id, label: "queued-mc-field-failed" },
        "mcError",
        { cardId: id, step: "field-queued", exitCode: mcExitCode(e), detail },
        undefined,
        hub,
      );
      log(`queued: mc failed for ${id}: ${detail}`);
      continue;
    }
    try {
      // Compare-and-set (card sma-fm-set-cas): a card a job moved since the read (running, done, ...) is not written.
      await run(mc, ["set", id, "partial", note, "--from", ANSWER_FROM], { env, timeout: 10_000 });
    } catch (e) {
      const code = mcExitCode(e);
      const moved = code === MC_MOVED;
      const detail = errText(e).slice(0, 200);
      if (moved) {
        turboWarn(
          { file: FILE, line: 551, fn: "markQueuedNow", cardId: id, label: "queued-mc-cas-moved" },
          "casMoved",
          { cardId: id, exitCode: code, detail },
          undefined,
          hub,
        );
      } else {
        turboError(
          { file: FILE, line: 559, fn: "markQueuedNow", cardId: id, label: "queued-mc-set-failed" },
          "mcError",
          { cardId: id, step: "set-partial", exitCode: code, detail },
          undefined,
          hub,
        );
      }
      log(`queued: ${moved ? "card moved, not marked" : "mc failed"} for ${id}: ${detail}`);
      // The queued mark belongs to the state change it was written for: undo it when the set was not written (a moved
      // card's new state has no queued mark; else the card keeps its earlier mark, if any).
      const back = !moved && c?.queued ? String(c.queued) : "-";
      await run(mc, ["field", id, "queued", back], { env, timeout: 10_000 }).catch((x) => {
        const undoDetail = errText(x).slice(0, 200);
        turboError(
          { file: FILE, line: 574, fn: "markQueuedNow", cardId: id, label: "queued-mc-undo-failed" },
          "mcError",
          { cardId: id, step: "undo-queued", exitCode: mcExitCode(x), detail: undoDetail },
          undefined,
          hub,
        );
        log(`queued: undo failed for ${id}: ${undoDetail}`);
      });
      continue;
    }
    // The answered menu is no longer an open question: q goes, so no board links it (src keeps the history).
    if (answered || deadLink) {
      await run(mc, ["q", id, "-"], { env, timeout: 10_000 }).catch((e) => {
        const detail = errText(e).slice(0, 200);
        turboError(
          { file: FILE, line: 589, fn: "markQueuedNow", cardId: id, label: "queued-mc-clear-q-failed" },
          "mcError",
          { cardId: id, step: "clear-q", exitCode: mcExitCode(e), detail },
          undefined,
          hub,
        );
        log(`queued: q not removed for ${id}: ${detail}`);
      });
    }
    // Clear stale owner action once the card has moved off waiting/open/blocked so it never lingers in Needs You.
    if (c?.action?.trim()) {
      await run(mc, ["action", id, "-", "--from", "partial"], { env, timeout: 10_000 }).catch((e) => {
        const detail = errText(e).slice(0, 200);
        turboWarn(
          { file: FILE, line: 604, fn: "markQueuedNow", cardId: id, label: "queued-mc-clear-action-failed" },
          "mcWarn",
          { cardId: id, step: "clear-action", exitCode: mcExitCode(e), detail },
          undefined,
          hub,
        );
        log(`queued: action not removed for ${id}: ${detail}`);
      });
    }
    // Optionally clear stale job tag when requested on a non-running card.
    if (o.clearStaleJob && c?.job?.trim()) {
      await run(mc, ["field", id, "job", "-"], { env, timeout: 10_000 }).catch((e) => {
        const detail = errText(e).slice(0, 200);
        turboWarn(
          { file: FILE, line: 618, fn: "markQueuedNow", cardId: id, label: "queued-mc-clear-job-failed" },
          "mcWarn",
          { cardId: id, step: "clear-job", exitCode: mcExitCode(e), detail },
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
      { cardId: id, fromStatus: c?.s, clearedQ: answered || deadLink, clearedAction: Boolean(c?.action?.trim()), clearedJob: Boolean(o.clearStaleJob && c?.job?.trim()) },
      undefined,
      hub,
    );
    // Each answer moves its card once: a later re-block on the same menu is the worker's new state.
    // A held card that moved through its own link to the answered menu used that answer too, and so did a card that
    // linked a folded duplicate.
    const used = new Set([...(set ? [set] : sets.filter((s) => s.held && s.card === id)).map((s) => s.setId), fold.answers.get(qMid ?? "")?.setId]);
    for (const setId of used) if (setId) try { appliedSink(setId, now, id); } catch (e) { turboWarn({ file: FILE, line: 636, fn: "markQueuedNow", cardId: id, label: "queued-applied-sink-failed" }, "error", e, undefined, hub); log(`queued: applied mark failed for ${id}: ${errText(e)}`); }
    fold.moved(id);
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
 * (ANSWER_BY) or relinks (RELINK_BY; mc `hist` keeps the last 5 writers), else `cts`. A queued mark whose CAS set then failed must not hide
 * the answer from the repair; a successful mark is covered by `queued`.
 */
function lastWrite(x: object): { cts?: number } {
  const cts = "cts" in x && Number(x.cts) > 0 ? { cts: Number(x.cts) } : {};
  const hist: unknown[] = "hist" in x && Array.isArray(x.hist) ? x.hist : [];
  for (let i = hist.length - 1; i >= 0; i--) {
    const h = hist[i];
    if (!h || typeof h !== "object" || ("by" in h && (h.by === ANSWER_BY || h.by === RELINK_BY))) continue;
    const at = "cts" in h ? Number(h.cts) : 0;
    if (at > 0) return { cts: at };
  }
  return cts;
}

/** stderr of a failed execFile (mc prints its refusal there), else the error message. */
export function errText(e: unknown): string {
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

/** Everything the repair writes (main.ts repairAnswered). `answers`: only at bot start, for answeredBlockedRefs. */
export function repairRefs(all: Card[], o: { sets: AnsweredSet[]; fold: FoldState; openMenus: Set<string>; answers?: Map<string, string> }, blockedAt: Map<string, number>): { messageIds: string[]; cards: string[] } {
  const items = originalLinks(all, o.fold);
  // Links to a folded duplicate go through the two rules below: they know the applied marks and paused cards.
  const old = (o.answers ? answeredBlockedRefs(items, o.answers, blockedAt) : []).filter((id) => !o.fold.answers.has(id));
  const oldCards = items.filter((c) => c.id && old.includes(messageIdOf(c.q) ?? "")).map((c) => c.id!);
  const bySet = answeredCardRefs(items, o.sets, blockedAt, { openMenus: o.openMenus });
  const byFold = foldedLinkRefs(items, o.sets, o.fold, blockedAt);
  return { messageIds: [...new Set([...old, ...bySet.messageIds, ...byFold.messageIds])], cards: [...new Set([...oldCards, ...bySet.cards, ...byFold.cards])] };
}
