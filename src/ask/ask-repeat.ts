/**
 * Repeat-question key, signature hashing, closed-set projection, and deduplication.
 *
 * Extracted from `src/ask.ts`. All public symbols remain re-exported from `src/ask.ts`.
 */
import { isCardGateQuestion } from "./card-gate.ts";
import { gateText, GENERIC_QUESTION_ID, isOpenAnswer, leavesOpen, normQ, REASK_WINDOW_MS, saysNew, type AnsweredQuestion } from "./reask.ts";
import { isAutoQuestion, type AskQuestion, type AskSet, type ClosedSet } from "./ask-parse.ts";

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
/** Questions and options of a set, for matching copies of one ask. */
export function askSignature(questions: AskQuestion[]): string {
  return JSON.stringify(questions.map((q) => [q.question.trim(), q.options.map((o) => o.trim())]));
}

export function closedFields(s: AskSet): Omit<ClosedSet, "closedAt" | "reason"> {
  const { setId, channelId, questions, messageIds, createdAt, sourceId, answered, answeredAt, answerVia, answer, status, partIds, answerIds, clarify, pointers, card, applied, relay, ownerAt } = s;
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
    ...(applied ? { applied } : {}),
    ...(relay ? { relay } : {}),
    ...(ownerAt ? { ownerAt } : {}),
  };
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
export type Repeated = { question: string; messageId?: string; channelId?: string; answered?: boolean; answer?: string[] };
export function dropRepeatedQuestions(questions: AskQuestion[], open: AskSet[], answered: ClosedSet[] = [], card?: string, channelId?: string, now = Date.now()): { keep: AskQuestion[]; repeated: Repeated[] } {
  type Hit = { messageId?: string; channelId: string; answer?: string[]; card?: string };
  const openQ = new Map<string, Hit[]>();
  const doneQ = new Map<string, Hit[]>();
  const add = (m: Map<string, Hit[]>, k: string, h: Hit) => m.set(k, [h, ...(m.get(k) ?? [])]);
  // Card bot-ask-exact-text-cross-card: an exact-text match is no repeat when both cards are known and differ (same
  // rule as findAnswered); same card, unknown card or the card-scoped id key still count (owner 2026-11-10).
  const fits = (h: Hit, c?: string) => !(c && h.card && c !== h.card);
  const look = (m: Map<string, Hit[]>, ks: string[], c?: string) =>
    ks.map((k) => (m.get(k) ?? []).find((h) => /^(?:id|gate):/.test(k) || fits(h, c))).find(Boolean);
  const hit = (s: AskSet | ClosedSet, q: AskQuestion): Hit => ({ card: s.card, messageId: s.messageIds?.[String(s.questions.indexOf(q))] ?? s.messageIds?.[q.id] ?? Object.values(s.messageIds ?? {})[0], channelId: s.channelId, ...(s.answers?.[q.id]?.length ? { answer: s.answers[q.id] } : {}) });
  // Owner 2026-11-10: match by stable card question id as well as by text (repeatKey), in any channel.
  // recordMessage keys messageIds by question index (card ux-one-menu-per-card review: the id key alone always missed).
  // Card ux-reask-loop-break: the "New question (not the earlier menu):" prefix stays in the text key (see repeatKey).
  const keys = (q: AskQuestion, c?: string, ch?: string) => (isCardGateQuestion(q.question) || (!c && isAutoQuestion(q.id)) ? [repeatKey(q, c, ch)] : [normQ(q.question), repeatKey(q, c)]);
  // A question the owner only asked back about (card noreask-clarify) is still open: its follow-up menu posts.
  for (const c of answered) for (const q of c.questions) if (!askedBack(c, q) && !staleAuto(c, q, now)) for (const k of keys(q, c.card, c.channelId)) add(doneQ, k, hit(c, q));
  // Card ux-reask-loop-break: a question whose stored answer only asked back, deferred or complained posts fresh (its
  // menu holds an answer already, so a "⏳ Still waiting" link would point at nothing to tap).
  for (const s of open)
    for (const q of s.questions) {
      const a = s.answers[q.id];
      if (a?.length && isOpenAnswer(a)) continue;
      if (s.answered && (askedBack(s, q) || staleAuto(s, q, now))) continue;
      for (const k of keys(q, s.card, s.channelId)) add(a?.length || s.answered ? doneQ : openQ, k, hit(s, q));
    }
  const keep: AskQuestion[] = [];
  const repeated: Repeated[] = [];
  for (const q of questions) {
    const ks = keys(q, card, channelId);
    const o = look(openQ, ks, card);
    // A marked-new question is never matched to an earlier answer (same rule as findAnswered); an open menu still links.
    const d = o || saysNew(q.question) ? undefined : look(doneQ, ks, card);
    if (o) repeated.push({ question: q.question, messageId: o.messageId, channelId: o.channelId });
    else if (d) repeated.push({ question: q.question, messageId: d.messageId, channelId: d.channelId, ...(d.answer ? { answer: d.answer } : {}), answered: true });
    else keep.push(q);
  }
  return { keep, repeated };
}
