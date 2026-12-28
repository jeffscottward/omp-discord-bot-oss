/**
 * Repeat-question key, signature hashing, closed-set projection, and deduplication.
 *
 * Extracted from `src/ask.ts`. All public symbols remain re-exported from `src/ask.ts`.
 */
import { isCardGateQuestion } from "./card-gate.ts";
import { gateText, GENERIC_QUESTION_ID, isOpenAnswer, leavesOpen, normQ, REASK_WINDOW_MS, saysNew, type AnsweredQuestion } from "./reask.ts";
import { isAutoQuestion, type AskQuestion, type AskSet, type ClosedSet, type OwnerWord } from "./ask-parse.ts";

export function repeatKey(q: AskQuestion, card?: string, channelId?: string): string {
  // Card reask-card-gate-cross-card: every owner-gate menu has the id d1, and one job can post them for several cards. Its
  // text (card id and note) is the key, so one approval never covers another card or another step.
  if (isCardGateQuestion(q.question)) return `gate:${gateText(q.question)}`;
  // Card needsyou-catch-all-questions: a plain question without a card ("Should I go ahead?") means something else in each
  // channel, so it repeats only within one.
  if (!card && isAutoQuestion(q.id)) return `auto:${channelId ?? ""}:${q.id}`;
  // Card ask-answer-once: ids like "rebuild" repeat across unrelated cards, so an id is a key only within one card.
  if (card && q.id && !GENERIC_QUESTION_ID.test(q.id)) return `id:${card}:${q.id}`;
  return `q:${normQ(q.question)}`;
}
/** A plain text key ("Should I merge it now?") is the same question only when the two /post cards do not differ. */
export const sameAsk = (key: string, a?: string, b?: string): boolean => !key.startsWith("q:") || !a || !b || a === b;
/** The card a stored answer was given for: the source of a copied answer, else the card of its set. */
export const answerCard = (s: Pick<AskSet, "card" | "answerCards">, qid: string): string | undefined => s.answerCards?.[qid] ?? s.card;
/**
 * Keep the source card `from` with the answer just stored for `q`; without one, an older source card goes. A set with a
 * card needs none, and the text of an owner-gate menu names its card.
 */
export function setAnswerCard(s: Pick<AskSet, "card" | "answerCards">, q: AskQuestion, from?: string): void {
  if (from && !s.card && !isCardGateQuestion(q.question)) s.answerCards = { ...s.answerCards, [q.id]: from };
  else if (s.answerCards?.[q.id]) {
    const { [q.id]: _gone, ...rest } = s.answerCards;
    if (Object.keys(rest).length) s.answerCards = rest;
    else delete s.answerCards;
  }
}
type AskCards = { card?: string; standsFor?: Record<string, string[]> };
/** Every known card that waits on question `qid` of the set. */
export const cardsOn = (s: AskCards, qid: string): string[] => [...(s.card ? [s.card] : []), ...(s.standsFor?.[qid] ?? [])];
/**
 * Card ask-menu-stands-for-cards: true when a set of card `card` may answer or take the place of question `qid` of `to`.
 * A known card never does that for a menu that also stands for another card. A set without a card does, as before: the
 * owner's answer on such a menu covers everyone who waits on it.
 */
export const coversStood = (card: string | undefined, to: AskCards, qid: string): boolean => !card || (to.standsFor?.[qid] ?? []).every((c) => c === card);
/** Questions and options of a set, for matching copies of one ask. */
export function askSignature(questions: AskQuestion[]): string {
  return JSON.stringify(questions.map((q) => [q.question.trim(), q.options.map((o) => o.trim())]));
}

export function closedFields(s: AskSet): Omit<ClosedSet, "closedAt" | "reason"> {
  const { setId, channelId, questions, messageIds, createdAt, sourceId, answered, answeredAt, answerVia, answer, status, partIds, answerIds, clarify, pointers, card, answerCards, standsFor, appliedCards, folded, relinked, dropped, applied, relay, ownerAt, ownerSaid, responded, responseTimes } = s;
  return {
    setId,
    channelId,
    questions,
    messageIds,
    createdAt,
    sourceId,
    ...(partIds ? { partIds } : {}),
    ...(answerIds?.length ? { answerIds } : {}),
    ...(answered ? { answered, answeredAt, answerVia } : {}),
    ...(answer ? { answer } : {}),
    ...(status ? { status } : {}),
    ...(clarify ? { clarify } : {}),
    ...(pointers?.length ? { pointers } : {}),
    ...(card ? { card } : {}),
    ...(answerCards ? { answerCards } : {}),
    ...(standsFor ? { standsFor } : {}),
    ...(appliedCards ? { appliedCards } : {}),
    ...(folded ? { folded } : {}),
    ...(relinked ? { relinked } : {}),
    ...(dropped ? { dropped } : {}),
    ...(applied ? { applied } : {}),
    ...(relay ? { relay } : {}),
    ...(ownerAt ? { ownerAt } : {}),
    ...(ownerSaid ? { ownerSaid } : {}),
    // `responded` itself stays out: readers of asks.json take it for an answer, also on a menu that closed unanswered.
    ...(responded || responseTimes ? { responseTimes: { ...Object.fromEntries(Object.entries(responded ?? {}).map(([k, r]) => [k, { at: r.at }])), ...responseTimes } } : {}),
  };
}

const MAX_WORDS = 10;
const bare = (text: string) => text.trim().replace(/^Other: /, "").trim().slice(0, 4000);
/** Card menu-park-answer-times: add the owner's words on question `qid`. The same text again only moves its time. */
export function addWord(s: Pick<AskSet, "ownerSaid">, qid: string, w: OwnerWord): void {
  const text = bare(w.text); // a reply is noted as it is, and once more as the answer "Other: <text>"
  if (!text) return;
  const had = s.ownerSaid?.[qid] ?? [], old = had.find((x) => x.text === text);
  const next: OwnerWord = { at: Math.max(w.at, old?.at ?? 0), text, ...(w.answer || old?.answer ? { answer: true } : {}), ...(w.open || old?.open ? { open: true } : {}) };
  s.ownerSaid = { ...s.ownerSaid, [qid]: [...had.filter((x) => x !== old), next].sort((a, b) => a.at - b.at).slice(-MAX_WORDS) };
}
/** The owner's words behind the stored answer to `q`, with their own time (a set from before `ownerSaid`: its answer time). */
export function answerWord(s: AskSet | ClosedSet, q: AskQuestion): OwnerWord | null {
  const text = bare((s.answers?.[q.id] ?? []).join("; "));
  if (!text || s.answerVia === "auto") return null;
  const i = String(s.questions.indexOf(q)); // a closed set keeps only `responseTimes`
  const responded = s.responseTimes?.[i]?.at ?? ("responded" in s ? s.responded?.[i]?.at : undefined);
  return s.ownerSaid?.[q.id]?.find((w) => w.text === text) ?? { at: responded ?? s.answeredAt ?? s.ownerAt ?? s.createdAt, text, answer: true, ...(isOpenAnswer(s.answers![q.id]!) ? { open: true } : {}) };
}

/**
 * Card noreask-clarify: the owner only asked back about this question ("what do you mean?") or put it off ("remind me
 * later"): an "Other" text that
 * asks for context, or a reply to the menu that did. A real pick or answer wins.
 */
export function askedBack(c: Pick<ClosedSet, "answers" | "clarify">, q: AskQuestion): boolean {
  const a = c.answers?.[q.id] ?? [];
  return a.length ? isOpenAnswer(a) : Boolean(c.clarify?.[q.id]);
}

/** An earlier answer to a plain question without a card ("Should I go ahead?") counts for a repeat only this long. */
export const AUTO_ANSWER_MS = 10 * 60_000;
export const staleAuto = (s: { card?: string; answeredAt?: number }, q: AskQuestion, at: number): boolean =>
  !s.card && isAutoQuestion(q.id) && at - (s.answeredAt ?? 0) > AUTO_ANSWER_MS;

/**
 * Owner 2026-10-27: never ask a question again while its earlier menu is still open in the channel.
 * Returns the questions to post and, for each dropped one, the open menu's message id (to link instead).
 */
export type Repeated = {
  question: string;
  messageId?: string;
  channelId?: string;
  answered?: boolean;
  answer?: string[];
  /** Card ask-menu-stands-for-cards: the open menu without a card that now also waits for the asking card. */
  standIn?: { setId: string; questionId: string };
};
export function dropRepeatedQuestions(questions: AskQuestion[], open: AskSet[], answered: ClosedSet[] = [], card?: string, channelId?: string, now = Date.now()): { keep: AskQuestion[]; repeated: Repeated[] } {
  type Hit = { setId: string; questionId: string; messageId?: string; channelId: string; answer?: string[]; card?: string; stands?: string[]; at: number };
  const openQ = new Map<string, Hit[]>();
  const doneQ = new Map<string, Hit[]>();
  const add = (m: Map<string, Hit[]>, k: string, h: Hit) => m.set(k, [h, ...(m.get(k) ?? [])]);
  // Card bot-ask-exact-text-cross-card: an exact-text match is no repeat when both cards are known and differ (same
  // rule as findAnswered); same card, unknown card or the card-scoped id key still count (owner 2026-11-10).
  const fits = (h: Hit, c?: string) => !(c && h.card && c !== h.card);
  // Card ask-menu-stands-for-cards: a menu that stands only for other cards can stay open, or get its answer later, after
  // this card got its own answer. The card's own hit with the same text (the first key) wins then.
  const ownHits = (m: Map<string, Hit[]>, ks: string[], c?: string) => (c ? (m.get(ks[0]!) ?? []).filter((h) => h.card === c) : []);
  const look = (m: Map<string, Hit[]>, ks: string[], c?: string) => {
    const first = ks.map((k) => (m.get(k) ?? []).find((h) => /^(?:id|gate):/.test(k) || fits(h, c))).find(Boolean);
    return (first?.stands?.length && c && !first.stands.includes(c) ? ownHits(m, ks, c)[0] : undefined) ?? first;
  };
  const answerAt = (s: AskSet | ClosedSet, q: AskQuestion) => ("responded" in s && s.responded?.[String(s.questions.indexOf(q))]?.at) || s.answeredAt || s.createdAt;
  const hit = (s: AskSet | ClosedSet, q: AskQuestion, at: number): Hit => ({ setId: s.setId, questionId: q.id, at, card: answerCard(s, q.id), ...(s.standsFor?.[q.id] ? { stands: s.standsFor[q.id] } : {}), messageId: s.messageIds?.[String(s.questions.indexOf(q))] ?? s.messageIds?.[q.id] ?? Object.values(s.messageIds ?? {})[0], channelId: s.channelId, ...(s.answers?.[q.id]?.length ? { answer: s.answers[q.id] } : {}) });
  // Owner 2026-11-10: match by stable card question id as well as by text (repeatKey), in any channel.
  // recordMessage keys messageIds by question index (card ux-one-menu-per-card review: the id key alone always missed).
  // Card ux-reask-loop-break: the "New question (not the earlier menu):" prefix stays in the text key (see repeatKey).
  const keys = (q: AskQuestion, c?: string, ch?: string) => (isCardGateQuestion(q.question) || (!c && isAutoQuestion(q.id)) ? [repeatKey(q, c, ch)] : [normQ(q.question), repeatKey(q, c)]);
  // A question the owner only asked back about (card noreask-clarify) is still open: its follow-up menu posts.
  for (const c of answered) for (const q of c.questions) if (!askedBack(c, q) && !staleAuto(c, q, now)) for (const k of keys(q, c.card, c.channelId)) add(doneQ, k, hit(c, q, answerAt(c, q)));
  // Card ux-reask-loop-break: a question whose stored answer only asked back, deferred or complained posts fresh (its
  // menu holds an answer already, so a "⏳ Still waiting" link would point at nothing to tap).
  for (const s of open)
    for (const q of s.questions) {
      const a = s.answers[q.id];
      if (a?.length && isOpenAnswer(a)) continue;
      if (s.answered && (askedBack(s, q) || staleAuto(s, q, now))) continue;
      const done = !!a?.length || !!s.answered;
      for (const k of keys(q, s.card, s.channelId)) add(done ? doneQ : openQ, k, hit(s, q, done ? answerAt(s, q) : s.createdAt));
    }
  const keep: AskQuestion[] = [];
  const repeated: Repeated[] = [];
  for (const q of questions) {
    const ks = keys(q, card, channelId);
    const open1 = look(openQ, ks, card);
    // The open menu can stay open only because it stands for another card. This card's own answer to the same text, given
    // after that menu was posted, is the answer.
    const own = open1?.stands?.length && !saysNew(q.question) ? ownHits(doneQ, ks, card).find((h) => h.at >= open1.at) : undefined;
    const o = own ? undefined : open1;
    // A marked-new question is never matched to an earlier answer (same rule as findAnswered); an open menu still links.
    const d = own ?? (o || saysNew(q.question) ? undefined : look(doneQ, ks, card));
    if (o) repeated.push({ question: q.question, messageId: o.messageId, channelId: o.channelId, ...(card && !o.card ? { standIn: { setId: o.setId, questionId: o.questionId } } : {}) });
    else if (d) repeated.push({ question: q.question, messageId: d.messageId, channelId: d.channelId, ...(d.answer ? { answer: d.answer } : {}), answered: true });
    else keep.push(q);
  }
  return { keep, repeated };
}
