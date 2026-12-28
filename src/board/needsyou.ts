import { boardDelete } from "../channels/mcguard.ts";
import { safeSubject } from "../router/router.ts";
import { redact } from "../security/redact.ts";
import { redactKnownSecrets } from "../security/secrets.ts";
import { nextTurn } from "../core/turns.ts";
import { createHash } from "node:crypto";
/**
 * 🔔-needs-you (owner 2026-10-22, card needs-you-channel): one live "✍️ Needs you" board that stays the
 * LAST message of a post-only channel and lists every Chief card that waits on the owner.
 * Source: the Chief tracker items.json (read-only here; only `mc` writes it).
 * Optional: a one-line alert above the board when a card newly needs the owner.
 */
import { existsSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { dirname, join } from "node:path";
import { blockedTracks, ownerRoots } from "./blockers.ts";
import { answerCard, coversStood } from "../ask/ask-repeat.ts";
import { ONE_MENU_MIN_SIMILARITY, ONE_MENU_WINDOW_MS, questionSimilarity, SAME_DECISION_MIN_OPTIONS, sameDecision } from "../ask/onemenu.ts";
import { identifiers, isOpenAnswer } from "../ask/reask.ts";

export type McItem = {
  id: string;
  t?: string;
  area?: string;
  stack?: string;
  s?: string;
  q?: string;
  src?: string;
  cts?: number;
  /** Card bot-ask-closes-on-card: epoch ms of the card's move to done (mc writes it; gone when the card leaves done). */
  doneAt?: number;
  changed?: string;
  queued?: unknown;
  job?: string;
  blockedBy?: string | string[];
  blocks?: string | string[];
  ext?: string;
  until?: string;
  gate?: unknown;
  /** Card note (mc-autoclear R11 writes "🧾 Receipt blocked …" for a worker's blocked receipt). */
  n?: string;
  /** Owner 2026-10-25 (card needs-you-action-gate): the concrete step(s) only the owner can do. */
  action?: string;
  /** When a job (not an automatic writer) last wrote the action (epoch ms, kit/bin/mc). */
  actionAt?: number;
};

/**
 * Card needsyou-catch-all-questions (owner 2026-12-23): one message the owner can act on now. `kind` "menu" steps come
 * from asks.json; the other kinds from src/board/ownersteps.ts (Approve buttons, secret forms, copy pages, sign-ins,
 * questions that wait in a Herdr pane).
 */
export type OwnerStep = { id: string; kind: "approve" | "secret" | "copy" | "signin" | "pane"; label: string; link: string; createdAt: number };

export const BOARD_HEAD = "✍️ **Needs you**";
/** Owner 2026-10-23: same style as the Chief master board (━ bars around it, ——— under each section title). */
const RULE = "━━━━━━━━━━━━━━━━━━━━";
const SUB = "———————————";
export const isNeedsYouBoard = (text: string): boolean => text.startsWith(BOARD_HEAD) || text.startsWith(`${RULE}\n${BOARD_HEAD}`);

type Group = "waiting" | "open" | "blocked";
const GROUPS: { key: Group; title: string; emoji: string }[] = [
  { key: "waiting", title: "✍️ **Waiting on you**", emoji: "✍️" },
  { key: "open", title: "⚠️ **Open questions**", emoji: "⚠️" },
  { key: "blocked", title: "⛔ **Blocked on you**", emoji: "⛔" },
];

// Owner 2026-10-22: a row must open a message, never a bare channel.
const DISCORD_MSG = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/;

/**
 * Owner 2026-10-25 (card needs-you-action-gate): a card is listed under Needs you ONLY when it waits on the owner
 * (waiting/open/blocked-with-link) AND names a concrete owner action (`action`) AND is not already answered/queued (📨).
 * Answered, partial, running, bot-blocked cards, the owner's own bug reports and FYIs are never listed.
 */
export const hasOwnerAction = (it: { action?: unknown; queued?: unknown }): boolean =>
  typeof it.action === "string" && it.action.trim() !== "" && !it.queued;

/**
 * The live owner-step message ids (open ask menus, pending Approve buttons, waiting secret forms, sign-ins, pane
 * questions). main.ts installs the provider. Without a provider (tests, tools) any Discord message link counts.
 * `answered`: message id (menus, Approve buttons, copy pages, pane questions) or step id -> time of the owner's answer
 * (0 = unknown, negative = "remind me later", for a day), so a card whose step is done is no row.
 */
let ownerSteps: (() => Set<string>) | null = null;
let answeredSteps: (() => Map<string, number>) | null = null;
let stepCache: { at: number; ids: Set<string>; answered: Map<string, number> } | null = null;
export function setOwnerStepSource(fn: (() => Set<string>) | null, answered: (() => Map<string, number>) | null = null): void { ownerSteps = fn; answeredSteps = answered; stepCache = null; }
/** Card mq-links-uniform-and-stats-audit (2026-12-09): clear the 5 s owner-step cache immediately after an answer/approval. */
export function invalidateOwnerStepCache(): void { stepCache = null; }
/** One read of asks.json/approvals/drops per 5 s, not one per card. */
function steps(): { ids: Set<string>; answered: Map<string, number> } {
  const now = Date.now();
  if (!stepCache || now - stepCache.at > 5_000) stepCache = { at: now, ids: ownerSteps?.() ?? new Set(), answered: answeredSteps?.() ?? new Map() };
  return stepCache;
}
const msgId = (url?: string): string => (url && DISCORD_MSG.test(url) ? (/\/(\d+)\/?$/.exec(url)?.[1] ?? "") : "");
export function liveQ(q?: string): boolean {
  const id = msgId(q);
  if (!id) return false;
  return !ownerSteps || steps().ids.has(id);
}

/** Open ask-menu message ids in asks.json (unanswered questions of open sets). */
export function openMenuMsgIds(file: string): Set<string> {
  const out = new Set<string>();
  for (const s of readAskSets(file)) {
    if (s.answered) continue;
    s.questions.forEach((q, i) => { const m = s.messageIds?.[String(i)]; if (m && !s.answers?.[q.id]?.length && !s.responded?.[String(i)]) out.add(m); });
  }
  return out;
}

/** Card needsyou-stale-answered (2026-11-26): a blocked receipt whose step is for Chief/agents, or whose owner
 * answer is already recorded, is an agent step and never a Needs-you row. Same regex: kit/bin/mc_steps.py, dashboards. */
export const AGENT_STEP = /🧾 Receipt blocked(?: \([^)\n]*\))?:\s*(?:Needs|For) (?:FIRSTMATE\b|Chief(?=\s*(?:[:.,;(\[]|to\b|$)|[^\S\n]*\n|\s+[-–—]\s|\s+review\b))(?![\s\S]*🧾 Receipt blocked)/i;

/** The generated actions that only point at a menu or message ("Answer the open question menu (link)"): no step of their own. */
export const MENU_ONLY_STEP = /^\s*(?:answer the (?:open question|decision|discord(?: [\w-]+)?) menu(?: (?:\(link\)|in (?:firstmate|chief)|for [\w-]+))?|read the linked message and reply(?: in discord)?)\s*\.?\s*$/i;
/** Id of the question the bot asks for this step (src/ask/stepmenu.ts). */
export const stepId = (it: Pick<McItem, "id" | "action">): string => `step-${createHash("sha256").update(`${it.id}|${(it.action ?? "").trim()}`).digest("hex").slice(0, 10)}`;

/**
 * Card needsyou-catch-all-questions (owner 2026-12-23): the card names a step only the owner can do, and it is still
 * open, with or without a live menu. Same rule: kit/bin/mc_steps.py open_card_step. Trackers and sweeps never take such
 * a card out of its owner state.
 */
export function openCardStep(it: McItem): boolean {
  if (!hasOwnerAction(it) || MENU_ONLY_STEP.test(it.action ?? "") || AGENT_STEP.test(it.n ?? "")) return false;
  // A blocked card that waits on another open card is listed through that card (shownAsNeedsYouRow).
  if (it.s === "blocked" ? !!it.ext || [it.blockedBy ?? []].flat().some((b) => /^(ext|time):/i.test(String(b))) : it.s !== "waiting" && it.s !== "open") return false;
  const step = steps().answered.get(stepId(it)), menu = steps().answered.get(msgId(it.q));
  if (step === undefined && menu === undefined) return true;
  const last = Math.max(Math.abs(step ?? 0), Math.abs(menu ?? 0));
  if (last && (it.actionAt ?? 0) > last) return true; // a job asked for a step after the answer, also with the same words
  return step === undefined && menu! > 0 && menu! < (it.cts ?? 0); // < 0: put off
}

/** The card names a step, and the only reason it is not open is that the owner did or answered it (published for mc_steps.py). */
const stepIsDone = (it: McItem): boolean => !openCardStep(it) && openCardStep({ ...it, id: "", q: "" });

/** Step ids the owner finished through the message their card links. Remembered, so a later card note never reopens them. */
export const finishedSteps = (items: McItem[]): string[] => items.filter((it) => {
  const at = steps().answered.get(msgId(it.q)) ?? -1, had = steps().answered.get(stepId(it));
  return at >= 0 && (had === undefined || Math.abs(had) < at) && stepIsDone(it);
}).map(stepId);

/** `until` in the future: not the owner's turn yet. */
const beforeUntil = (it: McItem, now: number): boolean => { const t = Date.parse(String(it.until ?? "")); return Number.isFinite(t) && t > now; };

/** The live message a card links: its q, else the question message of a worker's blocked receipt (src). */
export function liveLink(it: McItem): string | null {
  if (liveQ(it.q)) return it.q!;
  // Card needsyou-no-dead-links (owner 2026-11-07): src counts only when a worker's blocked receipt set it (R11 mark) and
  // the card waits on no external/time; any other src may be an alert or progress post.
  return it.s === "blocked" && liveQ(it.src) && /🧾 Receipt blocked/.test(it.n ?? "") && !AGENT_STEP.test(it.n ?? "") && !it.ext
    && ![it.blockedBy ?? []].flat().some((b) => /^(ext|time):/i.test(String(b))) ? it.src! : null;
}

/** Which group a card belongs to, or null when it does not need the owner. */
export function needsYouGroup(it: McItem, now = Date.now()): Group | null {
  if (it.queued || (it.s !== "waiting" && it.s !== "open" && it.s !== "blocked")) return null;
  // Card blocked-question-surfacing (owner 2026-11-05): a blocked card that links the owner's open question needs no action.
  if (liveLink(it) && (it.s === "blocked" || hasOwnerAction(it))) return it.s;
  // Card needsyou-catch-all-questions: a card step without a live menu is a row too (the row opens the dashboard card).
  return openCardStep(it) && !beforeUntil(it, now) ? it.s : null;
}

/**
 * Action steps: one per line, or "a; b" (outside `code`), or "1. a 2. b" (only when the text starts with 1. / 1) and
 * the numbers run in order, so "by Oct 3. Then" stays one step). Each step is capped so the 🔗 link always fits.
 */
export const STEP_MAX = 300;
export function actionSteps(action: string): string[] {
  const cap = (x: string) => (x.length > STEP_MAX ? `${x.slice(0, STEP_MAX - 1).trimEnd()}…` : x);
  const out: string[] = [];
  for (const line of action.split(/\r?\n/)) {
    let parts: string[] = [];
    if (/^\s*1[.)]\s/.test(line)) {
      let rest = line.replace(/^\s*1[.)]\s*/, "");
      for (let n = 2; ; n++) {
        const m = new RegExp(`\\s${n}[.)]\\s`).exec(rest);
        if (!m) break;
        parts.push(rest.slice(0, m.index));
        rest = rest.slice(m.index + m[0].length);
      }
      parts.push(rest);
    } else {
      // "; " splits steps only outside backticks.
      let cur = "", tick = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i]!;
        if (c === "`") tick = !tick;
        if (!tick && c === ";" && /\s/.test(line[i + 1] ?? "")) { parts.push(cur); cur = ""; continue; }
        cur += c;
      }
      parts.push(cur);
    }
    for (const x of parts) { const t = x.replace(/^\s*[-*•]\s+/, "").trim(); if (t) out.push(cap(t)); }
  }
  return out.slice(0, 6);
}

/**
 * Owner 2026-10-25 (later): no ━ bars between items and no "YOUR ACTION" label; one 🏃 line per item, then steps and link.
 */
export function actionBlock(title: string, steps: string[], link: string): string {
  const s = steps.map((x, i) => `${i + 1}. ${x}`).join(" ");
  return [`🏃 ${title}`, ...(s ? [`👉 ${s}`] : []), ...(link ? [`🔗 [Open](<${link}>)`] : [])].join("\n");
}

/** The row link: the live question message, else the dashboard card, else any message link the card has. */
export function itemLink(it: McItem, dash: string): string {
  return liveLink(it) ?? (dash ? `${dash}?item=${encodeURIComponent(it.id)}` : [it.q, it.src].find((u) => !!msgId(u)) ?? "");
}

export function age(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/**
 * Trading card: area "trading" or "Trading: …" (mc-spawn and the router map both to the trading stack), or stack
 * trading. Its title never goes to Discord (it can carry positions or account data).
 */
export const isTradingCard = (it: { area?: string; stack?: string }): boolean =>
  it.stack === "trading" || /^trading\s*(?::|$)/.test((it.area ?? "").trim().toLowerCase());
const isTrading = (it: McItem) => isTradingCard(it);

function shortTitle(it: McItem): string {
  // Trading cards: subject, or the id when the title carries money, sizes or account data (owner 2026-10-30).
  if (isTrading(it)) return linkLabel(safeSubject(it.t, it.id)); // 💹 goes outside the link (owner 2026-10-23)
  return linkLabel(it.t ?? it.id);
}

/**
 * Owner 2026-10-22: some rows showed raw markdown on the phone. A masked-link label must not contain
 * brackets, parentheses, angle brackets, markdown markers or URLs/domains (Discord then shows the raw text).
 */
export function linkLabel(raw: string): string {
  const t = raw
    .replace(/[\r\n]+/g, " ")
    .replace(/https?:\/\/\S+/g, "")
    // Keep the site name readable ("example.com/b" -> "example"); Discord will not mask a label that holds a domain.
    .replace(/\b(?:www\.)?([\w-]+)(?:\.[\w-]+)*\.(?:com|net|org|io|dev|ai|app|sh|gg)\b\S*/gi, "$1")
    .replace(/[[\]()<>`*_~|\\]/g, " ")
    // Owner 2026-10-23: a label with an emoji (or ·) rendered as raw markdown on iOS; keep labels plain text.
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{1F1E6}-\u{1F1FF}]/gu, " ")
    .replace(/\s·\s/g, " - ")
    .replace(/\s+/g, " ")
    .replace(/ ([.,;:!?])/g, "$1")
    .trim();
  return t.length > 70 ? `${t.slice(0, 69).trimEnd()}…` : t || "card";
}

/** A label from raw question text or an approval reason: secrets go before the markdown (the list is a file too). */
const cleanLabel = (raw: string): string => linkLabel(redactKnownSecrets(redact(raw).text).text);

/** asks.json subset (src/ask.ts AskSet). */
export type AskSetLite = {
  setId: string;
  channelId: string;
  questions: { id: string; question: string; options?: string[] }[];
  answers?: Record<string, string[]>;
  createdAt: number;
  messageIds?: Record<string, string>;
  sourceId?: string;
  /** Card fm-asks-never-in-firstmate: a Chief menu moved to the questions channel; its request is here. */
  relay?: { channelId: string; messageId?: string };
  answered?: boolean;
  answeredAt?: number;
  /** How the set was answered; "auto" = the bot's own auto-decision (card autogrind-auto-decider), never an owner answer. */
  answerVia?: string;
  responded?: Record<string, unknown>;
  card?: string;
  /** See AskSet.answerCards: the card of each copied answer. */
  answerCards?: Record<string, string>;
  /** Card ask-menu-stands-for-cards: by question id, the other cards that wait on this menu (AskSet.standsFor). */
  standsFor?: Record<string, string[]>;
  /** Card ask-folded-card-moves-on-answer: menu message ids closed in favor of this set (AskSet.folded). */
  folded?: string[];
  /** Card noreask-clarify: questions the owner asked back about (still open). */
  clarify?: Record<string, string>;
  /** The owner's input in progress: multi-select picks not yet confirmed, an "Other" note not yet sent. */
  pending?: Record<string, unknown>;
  notes?: Record<string, string>;
  /** Closed sets only: 🚫 Cancel (not an answer). */
  cancelled?: boolean;
  /** Asked in a trading channel (undefined: not known). */
  trading?: boolean;
};
/** Channel lookup. `gone`: Discord says it does not exist (10003). null: the lookup failed, so nothing is known. */
export type ChanInfo = { name: string; archived: boolean; trading: boolean; gone?: boolean } | null;
/** `source`: link to the owner's request the menu answers (owner 2026-10-23). `kind`: a live step that is no menu. */
export type MenuRow = { key: string; label: string; link: string; createdAt: number; card?: string; source?: string; kind?: OwnerStep["kind"] };

/**
 * Card fm-ask-close-and-stale-host (owner 2026-11-19): ids of open sets whose decision the owner already answered in a
 * copy of the same menu in another channel. Evidence: set mwo9zb874 of card example-org-db-url-access (asked in the
 * stack channel) stayed open on Needs you after the owner answered its re-worded copy mwoa13q05 in the job channel.
 * An open set S is superseded by a set A (open or closed, `all`) when all hold:
 * 1. S names a card, and S has no answer, response, asked-back question or input in progress (pending picks, notes);
 * 2. A names the same card, was posted in ANOTHER channel (the copy pattern of card ux-one-menu-per-card: stack thread
 *    or Chief vs job channel; one job asks its different decisions in its own channel), has a real owner answer to
 *    every question (not cancelled, not asked back, no "later"/"not now", no bot auto-answer), and that answer came
 *    after S was posted;
 * 3. S and A ask the same decision (onemenu.ts sameDecision). Two different decisions of one card both stay: the
 *    owner answered vertex-merge-p1-6-payoff-lab mwn6uw1w6 and then, 4 min later, its other menu mwn5k2gp4;
 * 4. no card whose q links S waits on the owner now (waiting/open/blocked): that card shows S as its open question.
 * Card ask-menu-stands-for-cards: S also stays when it stands for a card that A does not name (ask-repeat.ts coversStood).
 * Card ask-folded-card-moves-on-answer: rule 4 also counts a link to a duplicate folded into S, and a card without a
 * question link that S stands for and A does not name: the answer of A moves none of these cards.
 * A menu posted after the answer stays (a new question). Every doubt keeps the menu (a false close is the worst
 * outcome; review rounds 1-3 found the text rules alone too loose, so the channel rule is the structural guard). Pure.
 */
export function supersededSets(open: AskSetLite[], all: AskSetLite[], items: McItem[]): Set<string> {
  const out = new Set<string>();
  const hasAny = (r?: Record<string, unknown>) => Object.keys(r ?? {}).length > 0;
  const optionEntities = (t: string) => new Set([
    ...[...identifiers(t)].map((x) => x.toLowerCase()),
    ...(t.match(/#\d+|\bv?\d+(?:[.:]\d+)+\b/gi) ?? []).map((x) => x.toLowerCase()),
  ]);
  const optionEntitySwap = (a: string, b: string) => {
    const ea = optionEntities(a), eb = optionEntities(b);
    return [...ea].some((x) => !eb.has(x)) && [...eb].some((x) => !ea.has(x));
  };
  // A real OWNER answer to every question only: "Remind me later", "Not now", "Clarify constraints first" or an
  // asked-back "Other: …" leaves that decision open (reask.ts isOpenAnswer); a bot auto-answer (answerVia "auto") is
  // no owner answer. Such a set never closes another menu.
  const answers = all.filter((a) => a.answered && !a.cancelled && a.answerVia !== "auto" && !hasAny(a.clarify) && Object.keys(a.answers ?? {}).length > 0 && a.questions.every((q) => (a.answers?.[q.id] ?? []).length > 0 && !isOpenAnswer(a.answers![q.id]!)));
  for (const s of open) {
    if (s.answered || Object.values(s.answers ?? {}).some((v) => v.length) || [s.responded, s.clarify, s.pending, s.notes].some(hasAny)) continue;
    const mids = new Set([...Object.values(s.messageIds ?? {}), ...(s.folded ?? [])]);
    if (items.some((it) => ["waiting", "open", "blocked"].includes(it.s ?? "") && (mids.has(/\/(\d+)\/?$/.exec(it.q ?? "")?.[1] ?? "") || (it.s === "blocked" && mids.has(/\/(\d+)\/?$/.exec(it.src ?? "")?.[1] ?? ""))))) continue;
    // The owner's pick in A must match one of S's own options for every question. A typed "Other: …" answer or a pick
    // that S does not offer (or that swaps distinct identifiers like DKIM vs DMARC) keeps S open.
    const pickFits = (a: AskSetLite, minSim: number, guardEntities = false) => a.questions.every((q, i) => (a.answers?.[q.id] ?? []).filter((p) => !/^\s*other\s*:/i.test(p))
      .some((p) => (s.questions[i]?.options ?? []).some((o) => questionSimilarity(p, o) >= minSim && (!guardEntities || !optionEntitySwap(p, o)))));
    const crossChannel = (a: AskSetLite) => Boolean(
      s.card && a.card === s.card && a.channelId !== s.channelId
      && (a.answeredAt ?? 0) > s.createdAt && sameDecision(s, a) && pickFits(a, 0.9),
    );
    // Card mq-links-uniform-and-stats-audit (owner 2026-12-09): same-channel refreshed/retry menus (including cardless
    // stack-channel turns like mxg7gcwn0 -> mxg8hdsb2) close once a strictly newer retry within 24 h is answered by the owner.
    const sameChannel = (a: AskSetLite) => Boolean(
      a.channelId === s.channelId && !(s.card && a.questions.some((q) => (a.answerCards?.[q.id] ?? a.card ?? s.card) !== s.card))
      && a.createdAt > s.createdAt && a.createdAt - s.createdAt <= ONE_MENU_WINDOW_MS
      && (a.answeredAt ?? 0) > s.createdAt
      && s.questions.length === a.questions.length
      && s.questions.every((sq, i) => questionSimilarity(sq.question, a.questions[i]?.question ?? "") >= ONE_MENU_MIN_SIMILARITY)
      && sameDecision(s, a) && pickFits(a, SAME_DECISION_MIN_OPTIONS, true),
    );
    const stood = new Set(Object.values(s.standsFor ?? {}).flat());
    const noLink = items.filter((it) => ["waiting", "open", "blocked"].includes(it.s ?? "") && !it.q && stood.has(it.id));
    const covers = (a: AskSetLite) => noLink.every((it) => it.id === a.card) && s.questions.every((q, i) => coversStood(answerCard(a, a.questions[i]!.id), s, q.id));
    if (answers.some((a) => a.setId !== s.setId && (crossChannel(a) || sameChannel(a)) && covers(a))) out.add(s.setId);
  }
  return out;
}

/** A set without a posted menu for this long (failed send, deleted message, unread voice offer) is posted again. */
export const UNPOSTED_GRACE_MS = 2 * 60_000;

/** Message ids shown through a card row, plus the ones the owner dismissed. */
function shownIds(items: McItem[], dismissed: Set<string>): Set<string> {
  const out = new Set<string>(dismissed);
  // Card open-question-needsyou (owner 2026-11-10): a menu hides behind a card only when that card itself is a
  // Needs-you row. A worker that sets its card back to running/partial must not take the open menu off the board.
  const shown = shownAsNeedsYouRow(items);
  for (const it of items) if (shown(it)) { const m = msgId(liveLink(it) ?? undefined); if (m) out.add(m); }
  return out;
}

/** What openMenus found besides the rows: sets answered in another menu, and sets that need a new post. */
export type MenuFindings = { answered: Set<string>; unreachable: Set<string> };

/**
 * One row per unanswered question of every open set, newest set first. Card needsyou-catch-all-questions (owner
 * 2026-12-23: "Nothing should ever be missing from needs you"): age, a done card, a deleted channel or a failed lookup never
 * hide a question. Left out: menus a Needs-you card row links, menus the owner dismissed, and sets the owner answered
 * in another menu (`superseded`, reported in `found.answered`; the audit closes them).
 */
export function openMenus(sets: AskSetLite[], items: McItem[], chans: Map<string, ChanInfo>, guildId: string, dismissed: Set<string> = new Set(), now = Date.now(), superseded: Set<string> = new Set(), found?: MenuFindings): MenuRow[] {
  const linked = shownIds(items, dismissed);
  const rows: MenuRow[] = [];
  for (const s of [...sets].sort((a, b) => b.createdAt - a.createdAt)) {
    if (s.answered) continue; // owner 2026-10-25: any owner response hides the menu at once
    if (superseded.has(s.setId)) { found?.answered.add(s.setId); continue; }
    const ch = chans.get(s.channelId) ?? null;
    const gone = !!ch && (!!ch.gone || ch.archived);
    const card = s.card ? items.find((it) => it.id === s.card) : undefined;
    const trading = !!ch?.trading || !!s.trading || (!!card && isTrading(card));
    s.questions.forEach((q, i) => {
      const mid = s.messageIds?.[String(i)];
      if (s.answers?.[q.id]?.length || s.responded?.[String(i)] || (mid && dismissed.has(mid))) return;
      if (!mid && now - s.createdAt < UNPOSTED_GRACE_MS) return; // being posted now
      if (!mid || gone) found?.unreachable.add(s.setId); // also when a card row links it: that link is dead
      if (mid && linked.has(mid)) return;
      // A channel that could not be read may be a trading channel: its question text stays off the board.
      const label = !ch || ch.gone ? `Question ${s.card ? `of card ${linkLabel(s.card)}` : "from another channel"}`
        : trading ? `Trading question: ${linkLabel(ch.name.replace(/^[^\w]+-?/u, ""))}` : cleanLabel(q.question);
      const src = s.sourceId ? { ch: s.channelId, id: s.sourceId } : s.relay?.messageId ? { ch: s.relay.channelId, id: s.relay.messageId } : null;
      const source = src ? { source: `https://discord.com/channels/${guildId}/${src.ch}/${src.id}` } : {};
      const link = mid && !gone ? `https://discord.com/channels/${guildId}/${s.channelId}/${mid}` : "";
      rows.push({ key: `${s.setId}/${q.id}`, label, link, createdAt: s.createdAt, ...(s.card ? { card: s.card } : {}), ...source });
    });
  }
  return rows;
}

/**
 * Card answered-menu-clears-block (owner 2026-11-05): menu message ids the owner already answered, with a short
 * answer ("" when only a free response is known). Reads open and closed sets of asks.json; cancelled sets are not
 * answers. A message id that is not in the file is unknown (not answered).
 */
export function answeredMenuIds(file: string): Map<string, string> {
  const out = new Map<string, string>();
  let d: { sets?: unknown; closed?: unknown } = {};
  try { d = JSON.parse(readFileSync(file, "utf8")) as typeof d; } catch { return out; }
  const all = [...(Array.isArray(d.sets) ? d.sets : []), ...(Array.isArray(d.closed) ? d.closed : [])] as (AskSetLite & { cancelled?: boolean; questions: { id: string; question: string }[] })[];
  for (const s of all) {
    if (!s || !Array.isArray(s.questions) || s.cancelled) continue;
    s.questions.forEach((q, i) => {
      const mid = s.messageIds?.[String(i)] ?? s.messageIds?.[q.id];
      if (!mid) return;
      const picked = s.answers?.[q.id] ?? [];
      // Asked back (card noreask-clarify): the question is still open.
      if ((s as { clarify?: Record<string, string> }).clarify?.[q.id]) return;
      if (picked.length || s.responded?.[String(i)] || s.answered) out.set(String(mid), picked.join(", "));
    });
  }
  return out;
}

/** Open sets of asks.json (`sets`); `closed: true` reads the closed ones instead (answered, cancelled, expired). */
export function readAskSets(file: string, closed = false): AskSetLite[] {
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as { sets?: unknown; closed?: unknown };
    const list = closed ? d.closed : d.sets;
    return Array.isArray(list) ? (list as AskSetLite[]).filter((s) => s && typeof s.channelId === "string" && Array.isArray(s.questions)) : [];
  } catch {
    return [];
  }
}

/** Message id or step id -> time of the owner's answer (0 = unknown, negative = put off), for openCardStep. */
const LATER_MS = 24 * 3600_000;
export function answeredAtByMenu(file: string, now = Date.now()): Map<string, number> {
  const at = new Map<string, number>();
  const ids = answeredMenuIds(file);
  for (const s of [...readAskSets(file), ...readAskSets(file, true)]) s.questions.forEach((q, i) => {
    const m = String(s.messageIds?.[String(i)] ?? "");
    if (!ids.has(m)) return;
    // "Remind me later" ends the step for a day only.
    const later = isOpenAnswer(s.answers?.[q.id] ?? []);
    if (later && now - (s.answeredAt ?? 0) > LATER_MS) return;
    const when = (later ? -1 : 1) * (s.answeredAt ?? 0);
    at.set(m, when);
    if (q.id.startsWith("step-")) at.set(q.id, when);
  });
  return at;
}

/**
 * Where open questions come from: asks.json, a channel lookup, the owner's dismissed list next to asks.json, and `steps`
 * (live owner steps that are no menu: Approve buttons, secret forms, sign-ins, pane questions).
 */
export type MenuSource = { asksFile: string; chanInfo: (id: string) => Promise<ChanInfo>; guildId: string; steps?: () => OwnerStep[] | Promise<OwnerStep[]>; log?: (s: string) => void };

/** Channels already logged as unreadable (one line per channel per process; the boards poll every minute). */
const skipLogged = new Set<string>();
/** Open owner questions for `items` that no card row shows (both boards call this, owner 2026-10-24, card mq-needs-menus). */
export async function loadOpenMenus(src: MenuSource, items: McItem[], found?: MenuFindings, now = Date.now()): Promise<MenuRow[]> {
  const sets = readAskSets(src.asksFile);
  const chans = new Map<string, ChanInfo>();
  for (const id of new Set(sets.map((s) => s.channelId))) {
    const info = await src.chanInfo(id).catch((e: Error) => (src.log?.(`open menus: chanInfo ${id} failed: ${e.message}`), null));
    if (!info && !skipLogged.has(id)) { skipLogged.add(id); src.log?.(`open menus: channel ${id} could not be read; its menus keep a row without the question text`); }
    chans.set(id, info);
  }
  let dismissed = new Set<string>();
  try { dismissed = new Set((JSON.parse(readFileSync(join(dirname(src.asksFile), "needsyou-dismissed.json"), "utf8")) as string[]).map(String)); } catch { /* none */ }
  // Card fm-ask-close-and-stale-host: an open set whose decision the owner answered in another menu of its card.
  await nextTurn();
  const linked = shownIds(items, dismissed);
  const steps = ((await src.steps?.()) ?? []).filter((x) => !linked.has(x.id)).map((x): MenuRow => ({ key: `${x.kind}:${x.id}`, label: cleanLabel(x.label), link: x.link, createdAt: x.createdAt, kind: x.kind }));
  await nextTurn();
  // Read again after the lookups: a menu answered meanwhile is no row, and a card folded into a menu keeps that menu
  // open (standsFor). A set asked meanwhile, in a channel not looked up above, waits for the next refresh.
  const fresh = readAskSets(src.asksFile);
  const superseded = supersededSets(fresh, [...fresh, ...readAskSets(src.asksFile, true)], items);
  return [...openMenus(fresh.filter((s) => chans.has(s.channelId)), items, chans, src.guildId, dismissed, now, superseded, found), ...steps];
}

/** Card needsyou-catch-all-questions: the one published list (dashboard, mc needs). Trading titles as on the board (shortTitle). */
export type PublishedRow = { key: string; kind: "menu" | "card" | OwnerStep["kind"]; label: string; link: string; createdAt: number; card?: string; group?: Group };
export function publishedRows(items: McItem[], menus: MenuRow[], dash: string): PublishedRow[] {
  return needsYouEntries(items, menus).map((e): PublishedRow => e.kind === "menu"
    ? { key: e.menu.key, kind: e.menu.kind ?? "menu", label: e.menu.label, link: e.menu.link, createdAt: e.menu.createdAt, ...(e.menu.card ? { card: e.menu.card } : {}) }
    : { key: `card:${e.item.id}`, kind: "card", label: shortTitle(e.item), link: itemLink(e.item, dash), createdAt: e.item.cts ?? 0, card: e.item.id, group: e.group });
}

export type NeedsEntry = { kind: "menu"; menu: MenuRow } | { kind: "card"; group: Group; item: McItem; unblocks: number };

/**
 * Owner 2026-10-24 (card mq-needs-menus): THE list of what needs the owner. The 🔔 Needs-you board and the 📋 Master
 * queue both render from it, so they cannot differ. Open menus first (newest set first), then cards by group
 * (waiting, open, blocked; oldest first). A menu that a card links (q/src) is already left out by openMenus, so it
 * shows once, as the card. The "Waiting on bots / outside / Blocker unclear" summaries are not in this list.
 */
/**
 * Card needsyou-chained-blocked-menu: true when needsYouEntries lists the card as a row. Chained blocked cards (in
 * blockedTracks) are listed only through their root, so they do not hide their own menus. openMenus and
 * needsYouEntries share this so they cannot drift. `tracks` = blockedTracks(items), when the caller has them.
 */
export function shownAsNeedsYouRow(items: McItem[], tracks = blockedTracks(items)): (it: McItem) => boolean {
  const tracked = new Set(tracks.map((t) => t.item.id));
  const roots = new Set(ownerRoots(items, tracks).map((r) => r.root.id));
  return (it) => {
    const g = needsYouGroup(it);
    return !!g && (g !== "blocked" || !tracked.has(it.id) || roots.has(it.id));
  };
}

export function needsYouEntries(items: McItem[], menus: MenuRow[]): NeedsEntry[] {
  const out: NeedsEntry[] = menus.map((menu) => ({ kind: "menu", menu }));
  const picked = items.filter((it) => needsYouGroup(it));
  // Owner 2026-10-23 (blocker-tracks): a card blocked by another card counts as "on you" only when its chain ends
  // at an owner question; the row links that ROOT question and says how many cards it unblocks.
  const tracks = blockedTracks(items);
  const roots = new Map(ownerRoots(items, tracks).map((r) => [r.root.id, r.unblocks.length]));
  for (const g of GROUPS) {
    let rows = picked.filter((it) => needsYouGroup(it) === g.key && (g.key === "blocked" || !roots.has(it.id))); // roots list once, under Blocked
    if (g.key === "blocked") {
      const shown = shownAsNeedsYouRow(items, tracks);
      rows = rows.filter(shown); // chained cards are listed by their root
      for (const id of roots.keys()) { const r = items.find((i) => i.id === id); if (r && !rows.includes(r) && needsYouGroup(r)) rows.push(r); } // no live owner link, no row
    }
    rows.sort((a, b) => (a.cts ?? 0) - (b.cts ?? 0));
    for (const item of rows) {
      // Card needsyou-no-dead-links: the row names the step in ≤ 6 words (… = more in the linked message).
      const short = (item.action ?? "").trim() ? { ...item, action: shortStep(item.action ?? "") } : item;
      out.push({ kind: "card", group: g.key, item: short, unblocks: roots.get(item.id) ?? 0 });
    }
  }
  return out;
}

const STEP_WORDS = 6;
/** Card needsyou-no-dead-links (owner 2026-11-07): the row names the step in ≤ 6 words ("Pick data route"). */
export function shortStep(action: string): string {
  const first = (actionSteps(action)[0] ?? "")
    .replace(/<?(https?:\/\/[^\s>)]+)>?/g, (_m, u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } })
    .replace(/`/g, "")
    .replace(/…$/, "");
  const words = first.split(/\s+/).filter(Boolean);
  let kept = words.slice(0, STEP_WORDS);
  while (kept.length > 1 && kept.length < words.length && /^(to|the|a|an|on|in|of|at|for|until|and|or|with|via|from|then)$/i.test(kept.at(-1) ?? "")) kept = kept.slice(0, -1);
  const out = kept.join(" ").replace(/[\s,;:.(—–-]+$/u, "");
  return kept.length < words.length || actionSteps(action).length > 1 ? `${out}…` : out;
}

/** One card as an action block (owner 2026-10-25). Trading cards: no title or steps on Discord, link only. */
export function needsYouRow(it: McItem, emoji: string, now: number, dash: string): string {
  const link = itemLink(it, dash);
  const when = it.cts ? ` · ${age(now - it.cts)}` : "";
  const title = `${isTrading(it) ? "💹 " : ""}${shortTitle(it)}${when}`;
  const steps = isTrading(it) ? ["Open the card and do the step it names."] : (it.action ?? "").trim() ? actionSteps(it.action ?? "") : [it.q ? "Answer the open question menu." : "Read the linked message and reply."];
  void emoji;
  return actionBlock(title, steps, link);
}

/** Board text (≤ 2000 chars): grouped rows, oldest first in each group; empty state when nothing waits. */
export function renderNeedsYou(items: McItem[], now: number, dash: string, limit = 1900, menus: MenuRow[] = [], notice = ""): string {
  // Board notice (owner alert pause, src/alertpause.ts) is part of the head, so it is never cut.
  // Owner 2026-11-14 (short ages): reposted only when rows change, so the post's clock time, not "7 minutes ago".
  const head = `${RULE}\n${BOARD_HEAD} · updated <t:${Math.floor(now / 1000)}:t>${notice ? `\n${notice}` : ""}`;
  limit -= RULE.length + 1;
  const dashLine = dash ? `📋 [Dashboard: Needs you](<${dash}?tab=needs>)` : "";
  const entries = needsYouEntries(items, menus);
  if (!entries.length && !blockedTracks(items).length) return [head, SUB, "✅ Nothing needs you right now.", dashLine, RULE].filter(Boolean).join("\n");
  const lines = [head];
  let hidden = 0;
  let hiddenMenus = 0;
  // Open menus first (owner 2026-10-22): they have no dashboard card, so only cards may overflow to the dashboard.
  if (menus.length) {
    lines.push("\u200b", `❓ **Open menus** (${menus.length})`, SUB);
    for (const e of entries) {
      if (e.kind !== "menu") continue;
      const m = e.menu;
      // Owner 2026-10-23: the request the menu answers; plain link label, emoji outside the brackets.
      const title = `${m.label.startsWith("Trading question") ? "💹 " : ""}${m.label.length > 60 ? `${m.label.slice(0, 59).trimEnd()}…` : m.label} · ${age(now - m.createdAt)}`;
      const row = actionBlock(title, [], m.link) + (m.source ? `\n↩️ [request](<${m.source}>)` : "");
      if ([...lines, row, dashLine].join("\n").length > limit - 60) hiddenMenus++;
      else lines.push(row);
    }
  }
  const tracks = blockedTracks(items);
  for (const g of GROUPS) {
    const rows = entries.filter((e): e is Extract<NeedsEntry, { kind: "card" }> => e.kind === "card" && e.group === g.key);
    if (!rows.length) continue;
    lines.push("\u200b", `${g.title} (${rows.length})`, SUB);
    for (const { item: it, unblocks: n } of rows) {
      const row = needsYouRow(it, g.emoji, now, dash) + (n ? `\n🔓 unblocks ${n} card${n === 1 ? "" : "s"}` : "");
      if ([...lines, row, dashLine].join("\n").length > limit - 40) hidden++;
      else lines.push(row);
    }
    if (lines[lines.length - 1] === SUB && lines[lines.length - 2]?.startsWith(g.title)) lines.splice(-3, 3); // no row fitted: no empty header
  }
  // Not on the owner: one collapsed line each, no action implied.
  const other = (cls: string) => tracks.filter((t) => !t.roots.some((l) => l.cls === "owner") && t.roots.some((l) => l.cls === cls));
  const names = (cls: string, ts: ReturnType<typeof other>) =>
    [...new Set(ts.flatMap((t) => t.roots.filter((l) => l.cls === cls).map((l) => l.item?.job ?? l.id)))].slice(0, 6).map((x) => linkLabel(x)).join(", ");
  for (const [cls, title] of [["bot", "⏳ Waiting on bots"], ["external", "🌐 Waiting on outside"], ["unknown", "❔ Blocker unclear"]] as const) {
    const ts = other(cls);
    const row = `${title} (${ts.length}): ${names(cls, ts)}`;
    if (ts.length && [...lines, row, dashLine].join("\n").length <= limit - 40) lines.push("\u200b", row);
  }
  lines.push("\u200b");
  if (hidden) lines.push(`➕ ${hidden} more on the dashboard`);
  if (hiddenMenus) lines.push(`➕ ${hiddenMenus} more open menus (board is full; answer the menus above first)`);
  if (dashLine) lines.push(dashLine);
  lines.push(RULE);
  return lines.join("\n");
}

/** Cards that newly need the owner since `prev` (id → group). One alert per card per state change. */
export function newlyNeeding(items: McItem[], prev: Record<string, string>): McItem[] {
  return items.filter((it) => {
    const g = needsYouGroup(it);
    return g !== null && prev[it.id] !== g && (g === "waiting" || g === "open");
  });
}

export function snapshot(items: McItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const it of items) {
    const g = needsYouGroup(it);
    if (g) out[it.id] = g;
  }
  return out;
}

export function readItems(file: string): McItem[] | null {
  try {
    const d = JSON.parse(readFileSync(file, "utf8")) as { items?: unknown };
    return Array.isArray(d.items) ? (d.items as McItem[]).filter((x) => x && typeof x.id === "string") : null;
  } catch {
    return null; // mid-write or missing: keep the last board
  }
}

/** Minimal Discord surface (discord.js Message/TextChannel), so tests can use fakes. */
export type BoardMsg = { id: string; content: string; author: { id: string }; edit(o: { content: string; components?: unknown[]; allowedMentions?: { parse: [] } }): Promise<unknown>; delete(): Promise<unknown> };
export type BoardChannel = {
  send(o: { content: string; flags?: number; allowedMentions?: { parse: [] }; components?: unknown[] }): Promise<BoardMsg>;
  messages: { fetch(o: { limit: number }): Promise<Map<string, BoardMsg> | { values(): IterableIterator<BoardMsg> }> };
  /** discord.js TextChannel/ThreadChannel.bulkDelete: 2-100 message ids younger than 14 days in one request. */
  bulkDelete?(ids: string[]): Promise<unknown>;
};

/** SuppressEmbeds (4) | SuppressNotifications (4096). */
const FLAGS = 4 | 4096;

export type NeedsYouOpts = {
  getChannel: () => Promise<BoardChannel | null>;
  botId: () => string | undefined;
  itemsFile: string;
  stateFile: string;
  /** Dashboard copy of the live owner-step ids (MC_DIR/needsteps.json; card needs-you-state-e2e). */
  stepsCopy?: string;
  dash: string;
  log: (s: string) => void;
  now?: () => number;
  alerts?: boolean;
  /** asks.json path plus channel lookup for the ❓ Open menus group. */
  asksFile?: string;
  chanInfo?: (id: string) => Promise<ChanInfo>;
  /** Close sets the owner answered in another menu (supersededSets). Returns the ids closed. */
  closeMenus?: (setIds: string[]) => Promise<string[]>;
  /** Card needsyou-catch-all-questions: post these sets again (channel gone, message deleted, send failed). */
  repost?: (setIds: string[]) => Promise<void>;
  /** Card needsyou-catch-all-questions: post a menu for card steps that have no live menu. */
  postSteps?: (cards: McItem[]) => Promise<void>;
  /** Step ids the owner finished (remember them). */
  finished?: (stepIds: string[]) => void;
  /** Live owner steps that are no menu. */
  steps?: () => OwnerStep[] | Promise<OwnerStep[]>;
  guildId?: string;
  /** Owner user id: an owner message or reaction in the channel marks earlier alerts as seen. */
  ownerId?: string;
  /** Board notice line below the head ("" = none); owner alert pause. */
  notice?: () => string;
  /** True while owner alerts are paused: the 🔔 alert lines are not sent (the board still lists the cards). */
  paused?: () => boolean;
  /** Owner 2026-10-27: no board, only the 🔔 ping lines (they post in Chief; #needs-you was removed). */
  alertsOnly?: boolean;
};

/**
 * Owner 2026-10-23: "🔔 Needs you" alerts must not pile up. Bots cannot read Discord read state, so an alert counts as
 * SEEN when the owner posts or reacts in the channel after it, the card left the group it was alerted for (answered,
 * queued, done), or 30 min passed. A seen alert is deleted; the board stays the only list. The push already happened.
 */
export const ALERT_TTL_MS = 30 * 60_000;
export type AlertRec = { id: string; card: string; group: string; at: number };
export function seenAlerts(alerts: AlertRec[], items: McItem[], now: number, ownerSeenAt: number): AlertRec[] {
  const group = new Map(items.map((i) => [i.id, needsYouGroup(i)]));
  return alerts.filter((a) => now - a.at >= ALERT_TTL_MS || ownerSeenAt > a.at || group.get(a.card) !== a.group);
}
export const isAlert = (text: string): boolean => text.startsWith("🔔 ");

/** Card fm-mark-answered-pointers (owner 2026-12-03): keep unresolved Chief alerts up to 30 days (capped). */
export const ALERT_KEEP_MS = 30 * 24 * 3600_000;
export const ALERT_MAX_RECORDS = 500;

/** Alerts whose card has actually left its alerted Needs-you group (or is gone). Ignores TTL and owner activity. Pure. */
export function resolvedAlerts(alerts: AlertRec[], items: McItem[]): AlertRec[] {
  const group = new Map(items.map((i) => [i.id, needsYouGroup(i)]));
  return alerts.filter((a) => group.get(a.card) !== a.group);
}

/**
 * Card fm-mark-answered-pointers: edit a Chief `🔔 Needs you:` / `🔔 New question:` alert in place to show it is
 * answered/resolved, removing the `👉` pending action lines and preserving links. Idempotent. Pure.
 */
export function formatResolvedAlert(content: string, kind?: "answered" | "resolved"): string | null {
  const t = content.trimStart();
  if (t.startsWith("✅ Answered:") || t.startsWith("✅ Resolved:")) return t;
  if (!isAlert(t)) return null;
  const lines = t.split("\n");
  const head = lines[0] ?? "";
  const isQuestion = head.startsWith("🔔 New question:");
  const title = head.replace(/^🔔\s+(?:New question|Needs you):\s*/, "").trim();
  const label = (kind ?? (isQuestion ? "answered" : "resolved")) === "answered" ? "✅ Answered:" : "✅ Resolved:";
  const links = lines.slice(1).filter((l) => {
    const s = l.trim();
    if (!s || s.startsWith("👉")) return false;
    return s.startsWith("🔗") || /https?:\/\//.test(s);
  });
  return [`${label} ${title || "item"}`, ...links].join("\n");
}

function isGoneDiscordError(e: unknown): boolean {
  if (typeof e !== "object" || e === null || !("code" in e) || typeof e.code !== "number") return false;
  return e.code === 10003 || e.code === 10008 || e.code === 50001 || e.code === 50013 || e.code === 404;
}

function alertMatchesActiveItem(content: string, activeItems: McItem[], dash: string): boolean {
  const urls = [...content.matchAll(/https?:\/\/[^\s)>]+/g)].map((m) => m[0]!);
  const head = (content.split("\n")[0] ?? "").replace(/^🔔\s+(?:New question|Needs you):\s*/, "").replace(/\s*·\s*\S+\s*$/, "").replace(/^💹\s*/, "").trim();
  for (const it of activeItems) {
    const link = itemLink(it, dash);
    if (link && urls.some((u) => u === link || u.includes(link))) return true;
    if (it.q && urls.some((u) => u === it.q)) return true;
    if (it.src && urls.some((u) => u === it.src)) return true;
    const title = shortTitle(it).trim();
    if (title && head && (head === title || head.startsWith(title) || title.startsWith(head))) return true;
  }
  return false;
}

export class NeedsYouBoard {
  private board: BoardMsg | null = null;
  private chain: Promise<void> = Promise.resolve();
  private timer: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private poll: NodeJS.Timeout | null = null;
  private lastText = "";
  private lastEdit = 0;
  private ownerSeenAt = 0;
  constructor(private o: NeedsYouOpts) {}
  private get alertsFile(): string {
    return join(dirname(this.o.stateFile), "needs-you-alerts.json");
  }
  private loadAlerts(): AlertRec[] {
    try { return JSON.parse(readFileSync(this.alertsFile, "utf8")) as AlertRec[]; } catch { return []; }
  }
  /** Owner reacted in the channel: earlier alerts count as seen. */
  onReaction(userId: string): void {
    if (this.o.ownerId && userId !== this.o.ownerId) return;
    this.ownerSeenAt = (this.o.now ?? Date.now)();
    this.schedule(1200);
  }

  /** Watch items.json (debounced) plus a 60 s poll; first refresh finds/cleans old boards. */
  start(): void {
    this.schedule(0);
    try {
      this.watcher = watch(join(this.o.itemsFile, ".."), (_e, f) => {
        if (!f || String(f).startsWith("items.json")) this.schedule(1500);
      });
    } catch (e) {
      this.o.log(`needs-you watch: ${(e as Error).message}`);
    }
    this.poll = setInterval(() => this.schedule(0), 60_000);
  }
  stop(): void {
    this.watcher?.close();
    clearInterval(this.poll ?? undefined);
    clearTimeout(this.timer ?? undefined);
  }
  /** A message landed in the channel (alert, owner): move the board back to the bottom. */
  onMessage(m: { content: string; author: { id: string } }): void {
    if (m.author.id === this.o.botId() && isNeedsYouBoard(m.content)) return;
    if (m.author.id !== this.o.botId() && (!this.o.ownerId || m.author.id === this.o.ownerId)) this.ownerSeenAt = (this.o.now ?? Date.now)();
    this.schedule(1200, true);
  }
  private force = false;
  schedule(delay: number, force = false): void {
    if (force) this.force = true;
    clearTimeout(this.timer ?? undefined);
    this.timer = setTimeout(() => {
      this.timer = null;
      const f = this.force;
      this.force = false;
      this.chain = this.chain.then(() => this.refresh(f)).catch((e) => this.o.log(`needs-you: ${(e as Error).message}`));
    }, delay);
  }
  /** Settled when the queued refresh finished (tests). */
  idle(): Promise<void> {
    return this.chain;
  }

  private loadState(): Record<string, string> | null {
    if (!existsSync(this.o.stateFile)) return null;
    try {
      return JSON.parse(readFileSync(this.o.stateFile, "utf8")) as Record<string, string>;
    } catch {
      return null;
    }
  }

  /**
   * Card needsyou-catch-all-questions (owner 2026-12-23): make every open question answerable and publish the list.
   * Runs during an alert pause too (menus are silent; only the 🔔 lines wait). An empty card list (reset, half-written
   * file) proves nothing: nothing is closed or posted then.
   */
  private async audit(items: McItem[], now: number): Promise<void> {
    if (!this.o.asksFile || !this.o.chanInfo) return this.publish(items, [], now);
    const src: MenuSource = { asksFile: this.o.asksFile, chanInfo: this.o.chanInfo, guildId: this.o.guildId ?? "", steps: this.o.steps };
    const found: MenuFindings = { answered: new Set(), unreachable: new Set() };
    let menus = await loadOpenMenus(src, items, found, now);
    // In the turn of that decision: a card folded into one of these menus later must find it closed, or keep it open.
    const closing = items.length ? [...found.answered].slice(-20) : [];
    const closed = closing.length && this.o.closeMenus ? this.o.closeMenus(closing).catch((e: Error) => (this.o.log(`needs-you close answered: ${e.message}`), [] as string[])) : [];
    await nextTurn();
    this.publish(items, menus, now); // first, so a slow Discord post never delays the list
    if (!items.length) return;
    await nextTurn();
    this.o.finished?.(finishedSteps(items));
    const closedIds = await closed;
    if (closedIds.length) this.o.log(`needs-you: closed ${closedIds.length} menu set(s) answered elsewhere: ${closedIds.join(", ")}`);
    if (found.unreachable.size) await this.o.repost?.([...found.unreachable]).catch((e: Error) => this.o.log(`needs-you repost: ${e.message}`));
    await nextTurn();
    const shown = shownAsNeedsYouRow(items);
    const steps = items.filter((it) => shown(it) && !liveLink(it));
    await this.o.postSteps?.(steps).catch((e: Error) => this.o.log(`needs-you step menus: ${e.message}`));
    if (!closedIds.length && !found.unreachable.size && !steps.length) return;
    invalidateOwnerStepCache();
    await nextTurn();
    const after = readItems(this.o.itemsFile) ?? items;
    menus = await loadOpenMenus(src, after, undefined, now);
    await nextTurn();
    this.publish(after, menus, (this.o.now ?? Date.now)());
  }

  /** needs-you-steps.json (kit/bin/mc_steps.py) and needsteps.json (dashboard): live step ids and the full list. */
  private publish(items: McItem[], menus: MenuRow[], at: number): void {
    if (!ownerSteps) return;
    const body = JSON.stringify({ at, ids: [...ownerSteps()], done: items.filter(stepIsDone).map((it) => it.id), rows: publishedRows(items, menus, this.o.dash) });
    for (const file of [join(dirname(this.o.stateFile), "needs-you-steps.json"), this.o.stepsCopy]) {
      if (!file) continue;
      try {
        writeFileSync(`${file}.tmp`, body);
        renameSync(`${file}.tmp`, file);
      } catch (e) { this.o.log(`needs-you steps file: ${(e as Error).message}`); }
    }
  }

  async refresh(force = false): Promise<void> {
    await nextTurn(); // each step below runs in its own turn, so a button tap never waits for the whole refresh
    const items = readItems(this.o.itemsFile);
    if (!items) return;
    const ch = await this.o.getChannel();
    if (!ch) return;
    await nextTurn();
    const now = (this.o.now ?? Date.now)();
    const newAlerts: AlertRec[] = [];
    if (this.o.alerts !== false) {
      const prev = this.loadState();
      const snap = snapshot(items);
      // Paused: the snapshot still advances, so the pause end does not send every card that changed meanwhile.
      if (prev && !this.o.paused?.()) {
        for (const it of newlyNeeding(items, prev)) {
          const g = needsYouGroup(it)!;
          const line = `🔔 ${g === "open" ? "New question" : "Needs you"}: ${needsYouRow(it, g === "open" ? "⚠️" : "✍️", now, this.o.dash)}`;
          const sent = await ch.send({ content: line, flags: 4, allowedMentions: { parse: [] } }).catch((e) => (this.o.log(`needs-you alert: ${(e as Error).message}`), null));
          if (sent) newAlerts.push({ id: sent.id, card: it.id, group: g, at: now });
          force = true;
        }
      }
      if (JSON.stringify(prev) !== JSON.stringify(snap)) writeFileSync(this.o.stateFile, JSON.stringify(snap));
      // Record new alerts at once, so a failed board post below cannot leave them untracked (then deleted).
      if (newAlerts.length) writeFileSync(this.alertsFile, JSON.stringify([...this.loadAlerts(), ...newAlerts]));
    }
    await this.audit(items, now).catch((e: Error) => this.o.log(`needs-you audit: ${e.message}`));
    if (this.o.alertsOnly) {
      // Card fm-mark-answered-pointers (owner 2026-12-03): never delete Chief alerts and never mark them resolved
      // on TTL or unrelated owner messages. Edit resolved alerts in place by exact message ID.
      const alerts = this.loadAlerts();
      const resolved = resolvedAlerts(alerts, items);
      const resolvedIds = new Set(resolved.map((x) => x.id));
      const retryIds = new Set<string>();
      let recentCache: BoardMsg[] | null = null;
      const getRecent = async (): Promise<BoardMsg[]> => {
        if (recentCache !== null) return recentCache;
        const got = await ch.messages.fetch({ limit: 50 }).catch(() => null);
        recentCache = got ? [...got.values()] : [];
        return recentCache;
      };
      for (const a of resolved) {
        let msg: BoardMsg | null = null;
        let gone = false;
        try {
          // discord.js MessageManager.fetch(id: string) requires `this === ch.messages`; test fakes may ignore arg and return a Map.
          const raw = await (ch.messages.fetch as unknown as (id: string) => Promise<unknown>).call(ch.messages, a.id);
          if (raw && typeof raw === "object" && "id" in raw && "content" in raw && "edit" in raw) {
            msg = raw as BoardMsg;
          } else {
            const recent = await getRecent();
            msg = recent.find((m) => m.id === a.id) ?? null;
          }
        } catch (e) {
          if (isGoneDiscordError(e)) gone = true;
          else {
            const recent = await getRecent();
            msg = recent.find((m) => m.id === a.id) ?? null;
            if (!msg) retryIds.add(a.id);
          }
        }
        if (gone || !msg) continue;
        if (!isAlert(msg.content)) continue;
        const kind = a.group === "open" || msg.content.startsWith("🔔 New question:") ? "answered" : "resolved";
        const next = formatResolvedAlert(msg.content, kind);
        if (!next || next === msg.content) continue;
        const ok = await msg.edit({ content: next, allowedMentions: { parse: [] } }).then(() => true, (e) => {
          if (!isGoneDiscordError(e)) retryIds.add(a.id);
          return false;
        });
        if (ok) this.o.log(`needs-you: marked alert ${a.id} (${a.card}) as ${kind}`);
      }
      // Also update any untracked recent 🔔 alerts in Chief whose card is no longer in Needs-you.
      if (items.length > 0) {
        const me = this.o.botId();
        const tracked = new Set(alerts.map((a) => a.id));
        const activeItems = items.filter((it) => needsYouGroup(it) !== null);
        const recent = await getRecent();
        for (const m of recent) {
          if (tracked.has(m.id) || (me && m.author.id !== me) || !isAlert(m.content)) continue;
          if (alertMatchesActiveItem(m.content, activeItems, this.o.dash)) continue;
          const next = formatResolvedAlert(m.content);
          if (!next || next === m.content) continue;
          await m.edit({ content: next, allowedMentions: { parse: [] } }).catch(() => {});
        }
      }
      const keep = alerts
        .filter((x) => (!resolvedIds.has(x.id) || retryIds.has(x.id)) && now - x.at < ALERT_KEEP_MS)
        .slice(-ALERT_MAX_RECORDS);
      if (keep.length || existsSync(this.alertsFile)) writeFileSync(this.alertsFile, JSON.stringify(keep));
      return;
    }
    const menus = this.o.asksFile && this.o.chanInfo ? await loadOpenMenus({ asksFile: this.o.asksFile, chanInfo: this.o.chanInfo, guildId: this.o.guildId ?? "", steps: this.o.steps }, items, undefined, now) : [];
    const text = renderNeedsYou(items, now, this.o.dash, 1900, menus, this.o.notice?.() ?? "");
    const sameRows = text.split("\n").slice(2).join("\n") === this.lastText.split("\n").slice(2).join("\n");
    const fetched = await ch.messages.fetch({ limit: 30 }).catch(() => null);
    const recent = fetched ? [...fetched.values()] : [];
    const me = this.o.botId();
    // After a restart: adopt the newest old board.
    if (!this.board) this.board = recent.find((m) => m.author.id === me && isNeedsYouBoard(m.content)) ?? null;
    const isLast = !!this.board && recent[0]?.id === this.board.id;
    if (this.board && isLast) {
      // Rows unchanged: refresh ages only every 10 min (saves API calls on the 60 s poll).
      if (!sameRows || force || now - this.lastEdit > 600_000) {
        await this.board.edit({ content: text }).catch((e) => this.o.log(`needs-you edit: ${(e as Error).message}`));
        this.lastEdit = now;
      }
    } else {
      const fresh = await ch.send({ content: text, flags: FLAGS, allowedMentions: { parse: [] } }).catch((e) => (this.o.log(`needs-you post: ${(e as Error).message}`), null));
      if (!fresh) return;
      await boardDelete(async () => this.board?.delete()).catch(() => {});
      this.board = fresh;
      this.lastEdit = now;
    }
    this.lastText = text;
    // Never leave two boards.
    for (const m of recent) if (m.id !== this.board.id && m.author.id === me && isNeedsYouBoard(m.content)) await boardDelete(() => m.delete()).catch(() => {});
    // Seen alerts go; untracked old alerts (before this feature, or a lost record) go too.
    const alerts = this.loadAlerts();
    const gone = new Set(seenAlerts(alerts, items, now, this.ownerSeenAt).map((a) => a.id));
    const tracked = new Set(alerts.map((a) => a.id));
    for (const m of recent) if (m.author.id === me && isAlert(m.content) && (gone.has(m.id) || !tracked.has(m.id))) { await m.delete().catch(() => {}); gone.add(m.id); }
    const keep = alerts.filter((a) => !gone.has(a.id) && now - a.at < 2 * ALERT_TTL_MS);
    if (keep.length || existsSync(this.alertsFile)) writeFileSync(this.alertsFile, JSON.stringify(keep));
  }

  /** Card fm-mark-answered-pointers: scan recent Chief 🔔 alerts and edit resolved ones in place (never deletes). */
  async sweepResolvedAlerts(apply: boolean, limit = 100): Promise<{ scanned: number; stale: number; edited: number }> {
    const out = { scanned: 0, stale: 0, edited: 0 };
    if (!this.o.alertsOnly) return out;
    const items = readItems(this.o.itemsFile);
    if (!items || !items.length) return out;
    const ch = await this.o.getChannel().catch(() => null);
    if (!ch) return out;
    const got = await ch.messages.fetch({ limit }).catch(() => null);
    if (!got) return out;
    const me = this.o.botId();
    const activeItems = items.filter((it) => needsYouGroup(it) !== null);
    for (const m of got.values()) {
      out.scanned++;
      if ((me && m.author.id !== me) || !isAlert(m.content)) continue;
      if (alertMatchesActiveItem(m.content, activeItems, this.o.dash)) continue;
      out.stale++;
      const next = formatResolvedAlert(m.content);
      if (apply && next && next !== m.content) {
        if (await m.edit({ content: next, allowedMentions: { parse: [] } }).then(() => true, () => false)) out.edited++;
      }
    }
    return out;
  }
}
