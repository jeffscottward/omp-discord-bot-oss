/**
 * Ask-block parser, types, answer formatting, late-tap recovery, and TapBatcher.
 *
 * Extracted from `src/ask.ts`. All public symbols remain re-exported from `src/ask.ts`.
 */
import { shortAge } from "../providers/shortage.ts";

export type AnswerVia = "pick" | "other" | "reply" | "text" | "reaction" | "stack-thread" | "late" | "voice" | "copy" | "auto";
export const ANSWER_ECHO_MS = 5_000;
export const COPY_WINDOW_MS = 30_000;
/** A question the bot built from plain text (askgate.ts autoQuestionId). */
export const isAutoQuestion = (id: string | undefined): boolean => !!id?.startsWith("auto-");

export type AskStatus = "open" | "partial" | "answered" | "autoAnswered" | "cancelled" | "superseded" | "expired" | "closed";
export interface AskQuestion {
  id: string;
  question: string;
  options: string[];
  /** Owner 2026-10-23: per-option description ({label, description} options), "" when none. Same length as options. */
  descriptions?: string[];
  /** Index of the recommended option (owner 2026-10-14: show "(Recommended)" like OMP). */
  recommended?: number;
  multi: boolean;
  /** Card deny-button (owner 2026-11-08): an approve/deny question; its ⛔ Deny option gets the Deny button. */
  approval?: boolean;
  /**
   * Card autogrind-auto-decider (owner 2026-11-19) & card decider-harness-gate (owner 2026-12-10): the producer marks
   * a hard-gate question ("live-orders", "risk", "money", "security", "deletion", "paid-cost", "harness", "database", "title-order", "owner-fact");
   * any marked question keeps its owner menu.
   */
  gate?: string;
  /** Card gate-menu-auto-approve: mc-autoclear R20's question with no real choice (src/ask/card-gate.ts checks it). */
  cardGate?: true;
  /** Card gate-note-changed-after-menu: posted by ↩️ Reverse with the old question, so it is not compared with the card note (mc_gates.gate_questions). */
  reversed?: true;
}
/** A bot message that points at an ask set's menu (channel + message id). */
export interface AskPointer {
  channelId: string;
  messageId: string;
}
/** Card fm-asks-never-in-firstmate: where a moved menu's answer turn runs (the channel that asked, and its message). */
export interface AskRelay {
  channelId: string;
  messageId?: string;
}

/** See AskSet.responseTimes. `copy`: the owner gave this answer on another menu. */
export type ResponseTime = { at: number; copy?: true };

/** See AskSet.relinked. */
export type Relink = { from: string; to: string };

export interface AskSet {
  setId: string;
  channelId: string;
  questions: AskQuestion[];
  answers: Record<string, string[]>;
  /**
   * Card ask-copy-without-card-passes-answer: by question id, the card of the answer that filled this set as a copy. Only
   * on a set without a card: it never passes that answer on to another card.
   */
  answerCards?: Record<string, string>;
  createdAt: number;
  /** Message ids of the posted menus, by question index. */
  messageIds?: Record<string, string>;
  /** Multi-select picks ticked but not yet confirmed with Done, by question index. */
  pending?: Record<string, number[]>;
  /** Owner 2026-11-03 (card bot-ask-multi-other): multi-select ✏️ Other note typed but not yet sent with Done, by question index. */
  notes?: Record<string, string>;
  /** Owner 2026-10-23: the message the menus reply to (the owner's request), so a menu shows what it belongs to. */
  sourceId?: string;
  /** Card needsyou-no-dead-links (owner 2026-11-07): the tracker card that posted the menu (/post body `card`). */
  card?: string;
  /**
   * Card autogrind-release-link-cleared: ms of the last owner action on this set, of any kind (pick, typed reply, ask-back,
   * ✅, cancel). Kept when the set closes or expires; bot-made changes (copies, auto-answers) never set it.
   */
  ownerAt?: number;
  /** Card needsyou-catch-all-questions: how often the bot posted this set again (AskStore.rehome). */
  reposts?: number;
  /** Asked in a trading channel (undefined: not known). */
  trading?: boolean;
  /** Owner 2026-10-25 (card answered-clears-needs): the owner responded (any way), so the boards hide this set at once. */
  answered?: boolean;
  answeredAt?: number;
  answerVia?: AnswerVia;
  /** Canonical normalized answer text shared across `answer()`, `markAnswered()`, and `answerAuto()`. */
  answer?: string;
  /** Canonical lifecycle status synchronized across open and closed records. */
  status?: AskStatus;
  /** Per question index: the owner responded to that question's menu (reply, ✅, text), even without a pick. */
  responded?: Record<string, { at: number; via: AnswerVia }>;
  /**
   * Card menu-park-answer-times: by question id, the owner's own words on that question (picked labels, typed answers,
   * replies, late taps) with the time of each, oldest first. A copied answer keeps the time of his answer; the bot's own
   * answers are never in here. scripts/mc_gates.py reads his park answers from it.
   */
  ownerSaid?: Record<string, OwnerWord[]>;
  /**
   * Card ask-fold-newer-answer-wins: per question index, when the owner gave a response that `responded` does not date: an
   * answer filled from another menu, or a reply that starts or ends an ask-back. Only for comparing two menus: other
   * programs read `responded` as an owner action on this menu. See responseTime (foldstate.ts).
   */
  responseTimes?: Record<string, ResponseTime>;
  /** Every message the menus use, including the leading parts of a split question (🗑️ Delete removes them all). */
  partIds?: string[];
  /** The bot answer message(s) the menus belong to (cards often link those as `q`). */
  answerIds?: string[];
  /** Card noreask-clarify: by question id, the owner's reply that asked back or put the question off (no answer). */
  clarify?: Record<string, string>;
  /**
   * Owner 2026-11-05 (card delete-answered-pointers): bot messages elsewhere that point at these menus (Chief
   * "❓ Open question in" lines, "⏳ Still waiting" lines). Deleted when the set is answered or closed.
   */
  pointers?: AskPointer[];
  /** Card ux-answer-moves-card: ms the bot moved this set's card on its answer (once per answer; repair skips it). */
  applied?: number;
  /**
   * Card ux-reask-loop-break: question ids posted by the re-ask loop breaker after repeated "already answered" drops.
   * answerRepeats never fills them with the earlier answer they were held back for.
   */
  reposted?: string[];
  /**
   * Card ask-menu-stands-for-cards: by question id, the cards whose same question was folded into this menu (linked
   * instead of posted, or closed as its duplicate). Only on a set without a card. See coversStood.
   */
  standsFor?: Record<string, string[]>;
  /** Card ask-folded-card-moves-on-answer: per card of standsFor, like `applied`: ms the bot moved it on this set's answer. */
  appliedCards?: Record<string, number>;
  /** Card ask-folded-card-moves-on-answer: menu message ids of the sets closed in favor of this one (see AskStore.fold). */
  folded?: string[];
  /**
   * Card ask-fold-relinks-cards: card -> the question link a job gave it (`from`) and the message id in this set that the
   * bot linked instead (`to`). The record counts only while the card links `to` (foldrelink.ts, queued.ts originalLinks).
   */
  relinked?: Record<string, Relink>;
  /** Card ask-fold-relinks-cards: deleted or moved menu message id -> its question; the id is also in `folded`. */
  dropped?: Record<string, string>;
  /**
   * Owner 2026-11-15 (card fm-asks-never-in-firstmate): a Chief menu posted in the questions channel. Its answer
   * turn runs in Chief (on this message when it still exists), so the session that asked gets the answer.
   */
  relay?: AskRelay;
}

const BLOCK = /^ {0,3}```ask[ \t]*\n([\s\S]*?)\n {0,3}```[ \t]*$/m;
export const ASK_PREFIX = "ask:";
/** Owner 2026-10-23 (Discord UX item 3): sets stay open until answered, closed by the card sweep, or 7 days old. */
export const ASK_TTL_MS = 7 * 24 * 60 * 60_000;
/** The TTL before 2026-10-23; a lost menu older than this was most likely expired, not lost in a restart. */
export const OLD_ASK_TTL_MS = 24 * 60 * 60_000;
/** Closed/expired sets are remembered this long (late-tap label, 🔁 Ask again). */
export const CLOSED_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Soft cap on closed sets retained in asks.json (protected sets are never evicted). */
export const CLOSED_MAX_SETS = 400;
export const OPTION_FORMAT_HINT = "Options are plain strings or {\"label\": \"…\", \"description\": \"…\"} objects.";
const MAX_Q = 5; // one action row each; Discord allows 5 rows per message, we post one message per question
const MAX_OPT = 25; // Discord select-menu limit
/** Owner 2026-10-22: options and questions are shown in full (the old 100/150-char cut came from select menus). Only a sanity cap. */
export const MAX_OPTION_CHARS = 600;
// Card ask-question-truncation (owner 2026-11-27): a question is never cut. sendQuestions splits a long question
// across messages, so this is only a sanity cap; a longer question is rejected with an error (never sliced).
export const MAX_QUESTION_CHARS = 8000;

/** A short label for a length-limited Discord field (modal title, thread name). Cuts at a word boundary and ends
 * with "…", never mid-word. The full text must be shown elsewhere (the message content above the menu). */
export function shortLabel(text: string, max: number): string {
  const s = text.replace(/\s+/g, " ").trim();
  if (Array.from(s).length <= max) return s;
  const cut = Array.from(s).slice(0, max - 1).join("");
  const sp = cut.lastIndexOf(" ");
  return `${(sp > 0 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—([{]+$/, "")}…`;
}

/** Pull an ```ask block out of an answer. Invalid JSON stays in the text (visible to the owner). */
export function extractAsk(text: string): { text: string; questions: AskQuestion[] | null; error?: string } {
  const m = text.match(BLOCK);
  if (!m) return { text, questions: null };
  let raw: unknown;
  try {
    raw = JSON.parse(m[1]!);
  } catch {
    return { text, questions: null, error: "ask block is not valid JSON" };
  }
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const list = Array.isArray(raw) ? raw : isObj(raw) ? raw.questions : undefined;
  if (!Array.isArray(list) || !list.length) return { text, questions: null, error: "ask block has no questions" };
  const questions: AskQuestion[] = [];
  // Answers are keyed by question id: a repeated id would let one answer fill two questions.
  const usedIds = new Set<string>();
  for (const [i, q] of list.slice(0, MAX_Q).entries()) {
    if (!isObj(q)) return { text, questions: null, error: `question ${i + 1} is not an object` };
    const o = q;
    const question = String(o.question ?? "").trim();
    if (question.length > MAX_QUESTION_CHARS) return { text, questions: null, error: `question ${i + 1} is ${question.length} characters; the limit is ${MAX_QUESTION_CHARS}. Shorten it (never cut it mid-text).` };
    // Owner 2026-10-23: options may be {label, description} objects (OMP's ask tool shape). Anything else is
    // rejected with an error naming the option, so a bad block never posts as raw JSON without a menu.
    const rawOpts = Array.isArray(o.options) ? o.options : [];
    const options: string[] = [];
    const descriptions: string[] = [];
    // `recommended` indexes the RAW options; skipped (empty/repeated) options shift the kept ones, so map it.
    const rawRec = typeof o.recommended === "number" && Number.isInteger(o.recommended) && o.recommended >= 0 ? o.recommended : undefined;
    // Card deny-button: `"recommended": "deny"` (or `"advise": "deny"`) points at the Deny option, wherever it is.
    const adviseDeny = [o.recommended, o.advise].some((v) => typeof v === "string" && /^\s*deny\s*$/i.test(v));
    let explicitRec: number | undefined;
    let flaggedRec: number | undefined;
    for (const [k, x] of rawOpts.entries()) {
      let label: string;
      let desc = "";
      let flagged = false;
      if (typeof x === "string" || typeof x === "number") label = String(x);
      else if (isObj(x) && typeof x.label === "string") {
        label = x.label;
        if (x.description !== undefined && typeof x.description !== "string") return { text, questions: null, error: `question ${i + 1}, option ${k + 1}: description must be a string. ${OPTION_FORMAT_HINT}` };
        desc = (x.description ?? "").trim().slice(0, MAX_OPTION_CHARS);
        flagged = x.recommended === true;
      } else return { text, questions: null, error: `question ${i + 1}, option ${k + 1} is not a string or {label, description}. ${OPTION_FORMAT_HINT}` };
      label = label.trim().slice(0, MAX_OPTION_CHARS);
      const at = label ? options.indexOf(label) : -1;
      const keep = !!label && at < 0 && options.length < MAX_OPT;
      const idx = keep ? options.length : at >= 0 ? at : undefined;
      if (k === rawRec) explicitRec = idx;
      if (flagged) flaggedRec ??= idx;
      if (!keep) continue;
      options.push(label);
      descriptions.push(desc);
    }
    let recommended = rawRec !== undefined ? explicitRec : flaggedRec;
    // Card deny-button: an approval question may list only "Approve"; its ⛔ Deny is added below.
    const approval = o.multi !== true && (o.approval === true || adviseDeny || options.some(isApproveOption));
    if (!question || options.length < (approval ? 1 : 2)) return { text, questions: null, error: `question ${i + 1} needs text and at least ${approval ? 1 : 2} option${approval ? "" : "s"}` };
    // Card deny-button: a full approval question makes room by dropping its last option that is not Approve,
    // ✏️ Other, Deny or the recommended one (never by position alone).
    const dropIndex = (): number => {
      for (let k = options.length - 1; k >= 0; k--) {
        const x = options[k]!;
        if (k !== recommended && !/\(recommended\)\s*$/i.test(x) && !isApproveOption(x) && !isOtherOption(x) && !isDenyOption(x)) return k;
      }
      return options.length - 1;
    };
    const dropAt = (k: number): void => {
      options.splice(k, 1);
      descriptions.splice(k, 1);
      if (recommended === k) recommended = undefined;
      else if (recommended !== undefined && recommended > k) recommended--;
    };
    // Owner 2026-10-23: every menu has a ✏️ Other button (the hint promises it). Added when the block left it out.
    if (!options.some(isOtherOption)) {
      if (options.length >= MAX_OPT) {
        if (approval) dropAt(dropIndex());
        else {
          options.pop();
          descriptions.pop();
          if (recommended !== undefined && recommended >= options.length) recommended = undefined; // the popped option
        }
      }
      options.push("✏️ Other (type or dictate a reply)");
      descriptions.push("");
    }
    if (recommended !== undefined && recommended >= options.length) recommended = undefined;
    // Card deny-button (owner 2026-11-08): every approval question (single pick, an Approve option or "approval":
    // true) has an explicit ⛔ Deny option; added just before ✏️ Other when the block left it out.
    if (approval && !options.some(isDenyOption)) {
      let at = options.findIndex(isOtherOption); // ✏️ Other is always present here (added above)
      if (at < 0) at = options.length;
      if (options.length >= MAX_OPT) {
        const k = dropIndex();
        dropAt(k);
        if (k < at) at--;
      }
      options.splice(at, 0, DENY_OPTION);
      descriptions.splice(at, 0, "");
      if (recommended !== undefined && recommended >= at) recommended++;
    }
    // Recommended: explicit "recommended" index, or an option text ending in "(Recommended)" (tag stripped).
    const tag = /\s*\((?:recommended)\)\s*$/i;
    options.forEach((x, k) => {
      if (tag.test(x)) {
        options[k] = x.replace(tag, "");
        recommended ??= k;
      }
    });
    if (adviseDeny && approval) {
      const d = options.findIndex(isDenyOption);
      if (d >= 0) recommended = d;
    }
    const withDesc = descriptions.some(Boolean) ? { descriptions } : {};
    let id = String(o.id ?? `q${i + 1}`).slice(0, 40);
    if (usedIds.has(id)) id = `q${i + 1}`;
    while (usedIds.has(id)) id += "_";
    usedIds.add(id);
    const gate = parseGateField(o.gate);
    questions.push({ id, question, options, ...withDesc, multi: o.multi === true, ...(recommended !== undefined ? { recommended } : {}), ...(approval ? { approval: true } : {}), ...gate, ...(o.cardGate === true ? { cardGate: true as const } : {}) });
  }
  return { text: text.replace(m[0], "").replace(/\n{3,}/g, "\n\n").trim(), questions };
}

/**
 * Fail-closed parser for explicit `gate` markers on ask questions and `/post decided` payloads:
 * - `undefined`, `null`, `false`, `""` -> omitted (`{}`)
 * - non-empty string -> `{ gate: trimmed.slice(0, 40) }`
 * - whitespace-only string or any other present value (`true`, `0`, `{}`, `[]`) -> `{ gate: "owner-fact" }`
 */
export function parseGateField(raw: unknown): { gate?: string } {
  if (typeof raw === "string" && raw.trim()) return { gate: raw.trim().slice(0, 40) };
  if (raw !== undefined && raw !== null && raw !== false && raw !== "") return { gate: "owner-fact" };
  return {};
}

/** Owner's answers as the next turn's text. */
/** "✏️ Other (type a reply)"-style options open a text pop-up instead of being picked as-is. */
export const isOtherOption = (o: string): boolean => /^(✏️\s*)?other\b/i.test(o.trim());
/** Card deny-button: the option a job adds (or recognises) as the explicit Deny of an approval question. */
export const DENY_OPTION = "⛔ Deny";
// Short labels only: "Reject and rewrite it" keeps its meaning as an ordinary option and gets a ⛔ Deny beside it;
// "Approve PR #1 first" is a choice, not an approval. A trailing "(Recommended)" tag is allowed (stripped later).
export const isDenyOption = (o: string): boolean =>
  /^(?:(?:⛔|🛑|❌|🚫)\uFE0F?\s*)?(?:deny|reject|decline|no|don['’]?t approve|do not approve)(?:\s+(?:it|this|that))?\s*[.!]?(?:\s*\(recommended\))?$/i.test(o.trim());
export const isApproveOption = (o: string): boolean =>
  /^(?:✅\uFE0F?\s*)?(?:yes,?\s+)?approve(?:\s+(?:it|this|that|now|all|`?[a-z0-9]{6,12}`?))?\s*[.!]?(?:\s*\(recommended\))?$/i.test(o.trim());
/** Index of the Deny option of a single-pick question, or -1. Multi-select menus never have one. */
export const denyIndex = (q: Pick<AskQuestion, "options" | "multi" | "approval">): number => (q.multi || !q.approval ? -1 : q.options.findIndex(isDenyOption));

/** Card autogrind-auto-decider: the first line of an auto-decided answer turn (never an owner answer). */
export const AUTO_ANSWER_HEADER =
  "[Auto-decided by the bot under the owner rule of 2026-11-19 (no hard gate). This is not an owner answer and never counts as owner approval. The owner can reverse it with ↩️ Reverse.]";

export function answersText(set: Pick<AskSet, "questions" | "answers">, auto = false, header = AUTO_ANSWER_HEADER): string {
  const lines = set.questions.map((q) => `- ${q.question} → ${(set.answers[q.id] ?? []).join(", ")}`);
  return [auto ? header : "[Answers to your questions, picked in Discord]", ...lines].join("\n");
}

const KEYCAPS = ["1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];

/** Why a tapped menu is unknown to the store (owner 2026-10-23, Discord UX item 3). */
export type LateKind = "expired" | "closed" | "lost";

/** Creation time encoded in a set id (`Date.now().toString(36)` + counter), or null if it does not look like one. */
export function setIdTime(setId: string, now = Date.now()): number | null {
  const t = parseInt(setId.slice(0, 8), 36);
  return Number.isFinite(t) && t > now - 400 * 86_400_000 && t <= now + 60_000 ? t : null;
}

/** First line of a late answer: says truthfully why the menu is no longer open. */
export function lateHeader(kind: LateKind, ageMs?: number): string {
  const age = ageMs !== undefined ? ` (asked ${shortAge(ageMs)})` : "";
  if (kind === "expired") return `[Answer to an expired menu${age}, picked in Discord. It arrives on its own; check that it still applies.]`;
  if (kind === "closed") return `[Answer to a menu that was already closed${age}, picked in Discord. It arrives on its own; check that it still applies.]`;
  return "[Answer to an earlier question, picked in Discord. Its menu was lost in a bot restart, so it arrives on its own.]";
}

/** The question and the picked/typed answer of a tap on a menu message, as one "- question → answer" line. */
export function recoverLine(content: string | undefined, pick: number | null, typed?: string): string | null {
  const lines = (content ?? "").split("\n").map((l) => l.trim());
  const question = lines
    .map((l) => l.replace(/^❓/, "").replace(/\*\*Question \d+ of \d+\*\*/, "").trim())
    .find(Boolean);
  if (!question) return null;
  let answer: string | undefined;
  if (typed?.trim()) answer = typed.trim();
  else if (pick !== null) {
    const key = KEYCAPS[pick] ?? `**${pick + 1}.**`;
    const line = lines.find((l) => l.startsWith(key));
    const label = line?.slice(key.length).replace(/\s*\*\*⭐ \(Recommended\)\*\*\s*$/, "").trim();
    answer = label ? `${pick + 1}. ${label}` : String(pick + 1);
  }
  if (!answer) return null;
  return `- ${question.slice(0, 300)} → ${answer}`;
}

/** "Question 2 of 3" → 3; a single question → 1. */
export function menuTotal(content: string | undefined): number {
  const m = (content ?? "").match(/\*\*Question \d+ of (\d+)\*\*/);
  return m ? Number(m[1]) : 1;
}

/**
 * Owner 2026-10-16: a tap on a menu the bot no longer knows (lost in a restart) is not a dead end.
 * Recover the question and the tapped option from the bridge's own message text, so the tap can go to
 * the agent as the owner's typed answer. `pick` is the 0-based option index; `typed` is an Other text.
 */
export function recoverAnswer(content: string | undefined, pick: number | null, typed?: string, kind: LateKind = "lost", ageMs?: number): string | null {
  const line = recoverLine(content, pick, typed);
  return line ? [lateHeader(kind, ageMs), line].join("\n") : null;
}

/**
 * Owner 2026-10-23 (item 3): taps on the questions of one unknown set within 60 s go to the agent as ONE
 * turn (three taps on a 45 h old menu started three runs). Flushes early once every question has a tap.
 */
export class TapBatcher<T> {
  private open = new Map<string, { total: number; lines: Map<string, string>; items: T[]; timer: NodeJS.Timeout }>();
  constructor(
    private flush: (key: string, lines: string[], items: T[]) => void,
    private windowMs = 60_000,
  ) {}

  /** `slot` identifies the question (a later tap on the same question replaces the earlier line). */
  add(key: string, total: number, slot: string, line: string, item: T): void {
    let b = this.open.get(key);
    if (!b) {
      b = { total, lines: new Map(), items: [], timer: setTimeout(() => this.done(key), this.windowMs) };
      this.open.set(key, b);
    }
    b.lines.set(slot, line);
    b.items.push(item);
    if (b.lines.size >= b.total) this.done(key);
  }

  pending(key: string): number {
    return this.open.get(key)?.lines.size ?? 0;
  }

  private done(key: string): void {
    const b = this.open.get(key);
    if (!b) return;
    clearTimeout(b.timer);
    this.open.delete(key);
    this.flush(key, [...b.lines.values()], b.items);
  }
}

/**
 * One entry of AskSet.ownerSaid. `answer`: it answered the question (else a deferral or a later comment). `open`: that answer
 * only asks back or defers (isOpenAnswer), so it takes back none of his earlier words.
 */
export type OwnerWord = { at: number; text: string; answer?: true; open?: true };

/** A set that is no longer open: kept CLOSED_KEEP_MS for the late-tap label and 🔁 Ask again. */
export interface ClosedSet {
  setId: string;
  channelId: string;
  questions: AskQuestion[];
  messageIds?: Record<string, string>;
  createdAt: number;
  closedAt: number;
  reason: "expired" | "closed" | "asked-again" | "cancelled";
  sourceId?: string;
  partIds?: string[];
  /** The bot answer message(s) the menus belong to (cards often link those as `q`). */
  answerIds?: string[];
  /** Card reask-false-match-card: the tracker card that posted the menu, kept so the no-reask filter can tell cards apart. */
  card?: string;
  /** See AskSet.standsFor. */
  standsFor?: Record<string, string[]>;
  /** See AskSet.appliedCards. */
  appliedCards?: Record<string, number>;
  /** See AskSet.responseTimes: here for each response of the closed menu. */
  responseTimes?: Record<string, ResponseTime>;
  /** See AskSet.folded. */
  folded?: string[];
  /** See AskSet.relinked. */
  relinked?: Record<string, Relink>;
  /** See AskSet.dropped. */
  dropped?: Record<string, string>;
  /** Card fm-asks-never-in-firstmate: see AskSet.relay. */
  relay?: AskRelay;
  /** Owner 2026-10-25 (card ask-cancel-button): 🚫 Cancel. Not an answer. */
  cancelled?: boolean;
  cancelledAt?: number;
  /** 🗑️ Delete message: the menu messages were removed from Discord (the record stays). */
  deletedAt?: number;
  /** See AskSet.ownerAt. */
  ownerAt?: number;
  /** See AskSet.ownerSaid. */
  ownerSaid?: Record<string, OwnerWord[]>;
  answered?: boolean;
  answeredAt?: number;
  answerVia?: AnswerVia;
  /** Canonical normalized answer text shared across `answer()`, `markAnswered()`, and `answerAuto()`. */
  answer?: string;
  /** Canonical lifecycle status synchronized across open and closed records. */
  status?: AskStatus;
  /** Expired menus: true once the bot edited them to "⌛ Expired · 🔁 Ask again". */
  edited?: boolean;
  /** Owner 2026-10-31 (card no-reask-answered): the picks of a set answered with the menu, by question id. */
  answers?: Record<string, string[]>;
  /** See AskSet.answerCards. */
  answerCards?: Record<string, string>;
  /** Card noreask-clarify: by question id, the owner's reply that asked back or put the question off (no answer). */
  clarify?: Record<string, string>;
  /**
   * Owner 2026-11-05 (card delete-answered-pointers): bot messages elsewhere that point at these menus (Chief
   * "❓ Open question in" lines, "⏳ Still waiting" lines). Deleted when the set is answered or closed.
   */
  pointers?: AskPointer[];
  /** Card ux-answer-moves-card: ms the bot moved this set's card on its answer (once per answer; repair skips it). */
  applied?: number;
  /**
   * Card ux-one-menu-per-card: by menu message id, the new menu's URL. The job closed this menu and asked the question
   * again in another channel; that old menu message became a link to the new menu, so it never matches a later copy.
   */
  moved?: Record<string, string>;
  /**
   * Card autogrind-auto-decider: the bot answered this set itself. "pending" until its answer turn was handed to the
   * session (a restart resends pending turns), then "sent".
   */
  autoTurn?: "pending" | "sent";
}
