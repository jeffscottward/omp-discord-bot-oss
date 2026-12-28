/**
 * Card ask-fold-newer-answer-wins: two half-open menus ask the same open questions, so one closes in favor of the other.
 * The owner can have responded to other questions of the closing menu. It closes only when the menu that stays has those
 * responses, or newer ones of the same asker. Another asker keeps its own menu: a response for one card is a wrong answer
 * for the next. Plan: docs/ask-fold-newer-answer-wins/plan.md
 */
import type { AskQuestion, AskSet, ClosedSet, ResponseTime } from "./ask-parse.ts";
import { answerCard, askedBack, cardsOn, repeatKey } from "./ask-repeat.ts";
import { saysNew } from "./reask.ts";

type Menu = AskSet | ClosedSet;
type OwnerResponse = { back: boolean; at: number; answer?: string[] };

/** A question marked "New question" shares the stable id of an earlier one, but it is the same question only with the same text. */
export const mayRepeat = (q: AskQuestion, p: AskQuestion): boolean => p.question === q.question || (!saysNew(p.question) && !saysNew(q.question));
/** When the owner responded to question `i`; undefined: not known (records from before this card), or no response. */
export const responseTime = (s: Menu, i: number): ResponseTime | undefined => s.responseTimes?.[String(i)] ?? ("responded" in s ? s.responded?.[String(i)] : undefined);
/** The owner responded on this menu itself. */
export const respondedHere = (s: Menu): boolean => s.questions.some((_q, i) => { const t = responseTime(s, i); return !!t && !t.copy; });
/** The owner asked back about question `i` after `at`. */
export const askedBackSince = (s: Menu, i: number, at: number): boolean => askedBack(s, s.questions[i]!) && (responseTime(s, i)?.at ?? 0) > at;

/** The owner's response to question `i`. A copy stored before this card has no time: the time of the menu counts. */
function responseOf(s: Menu, i: number): OwnerResponse | undefined {
  const q = s.questions[i]!, answer = s.answers?.[q.id], time = responseTime(s, i);
  if (!answer?.length && !time && !s.clarify?.[q.id]) return undefined;
  return { back: askedBack(s, q), at: time?.at ?? s.createdAt, ...(answer?.length ? { answer: [...answer].sort() } : {}) };
}

/** One asker posted both questions, for the same cards, so the newer response replaces the older one. */
const sameAsker = (a: Menu, q: AskQuestion, b: Menu, p: AskQuestion): boolean =>
  a.card === b.card && answerCard(a, q.id) === answerCard(b, p.id) && cardsOn(a, q.id).sort().join() === cardsOn(b, p.id).sort().join()
  && (!!a.card || (a.channelId === b.channelId && a.relay?.channelId === b.relay?.channelId));

/**
 * True when no response of the owner is lost or replaced by an older one when `closing` closes in favor of `kept`.
 * `same`: the rule that matched the two menus. `asked`: `kept` was posted to replace `closing` (POST /asks/close), so a
 * question it asks again after the owner's response is asked again on purpose.
 */
export function keepsResponses(closing: Menu, kept: Menu, same: (q: AskQuestion, p: AskQuestion) => boolean, asked = false): boolean {
  return closing.questions.every((q, i) => {
    const mine = responseOf(closing, i);
    if (!mine) return true;
    const j = kept.questions.findIndex((p) => p.question === q.question || same(q, p));
    if (j < 0) return false; // a half-open menu sends nothing, so nobody knows this response
    const theirs = responseOf(kept, j);
    if (!theirs) return mine.back || (asked && mine.at <= kept.createdAt); // still open on `kept`
    if (mine.back === theirs.back) {
      // Two ask-backs, or a ✅ or plain reply without a stored text on `closing`, or the same answer: nothing to lose.
      if (mine.back || !mine.answer || JSON.stringify(mine.answer) === JSON.stringify(theirs.answer)) return true;
      if (!theirs.answer) return false;
    }
    return theirs.at >= mine.at && sameAsker(closing, q, kept, kept.questions[j]!);
  });
}

/** `copy` holds an answer the owner gave on it, and `src`, whose answer completes it, does not have that answer. */
export const hasOwnAnswer = (copy: Menu, src: Menu): boolean => copy.questions.some((q, i) => {
  const mine = copy.answers?.[q.id], time = responseTime(copy, i);
  return !!mine?.length && !!time && !time.copy && !src.questions.some((p) => (p.question === q.question || (mayRepeat(q, p) && repeatKey(p, src.card, src.channelId) === repeatKey(q, copy.card, copy.channelId))) && src.answers?.[p.id]?.join() === mine.join());
});
