/**
 * Card needsyou-catch-all-questions (owner 2026-12-23: "Nothing should ever be missing from needs you"): POST /asks/close
 * may end an unanswered question only with evidence. Before this, any job could close any open menu with any reason
 * text ("plan bought; only the DNS sign-in is left"), and the question left Needs you without an answer.
 */
import type { AskQuestion, AskSet } from "./ask.ts";
import { cardsOn, coversStood } from "./ask-repeat.ts";
import { keepsResponses } from "./foldstate.ts";
import { TEST_CLOSE_REASON } from "./buttonjanitor.ts";
import { ONE_MENU_MIN_SIMILARITY, questionSimilarity, sameDecision } from "./onemenu.ts";

/** A job may close its own test menu this long after posting it. */
export const TEST_CLOSE_MS = 30 * 60_000;
const TEST_TEXT = /\b(e2e|tests?|testing|drills?)\b/i;
const DESTROYED = /^card (\S+) destroyed$/;

export type CloseFacts = {
  now: number;
  /** True when mc recorded the card as destroyed. */
  cardDestroyed: (id: string) => boolean;
  /** Card ask-fold-relinks-cards: the unfinished cards that link this set or a menu folded into it. */
  linkedBy: (s: AskSet) => string[];
  /** True when an owner message the caller linked answers this set (author, time and text checked). */
  ownerAnswered: (s: AskSet) => boolean;
};

const openQuestions = (s: AskSet) => s.questions.filter((q, i) => !s.answers?.[q.id]?.length && !s.responded?.[String(i)]);

const sameQuestion = (s: AskSet, q: AskQuestion, o: AskSet, p: AskQuestion): boolean => p.question === q.question
  || (questionSimilarity(q.question, p.question) >= ONE_MENU_MIN_SIMILARITY && sameDecision({ ...s, questions: [q] }, { ...o, questions: [p] }));

/**
 * Another open menu, posted later for the same card or in the same channel, asks every open question of `s`. A menu of
 * another card than one `s` stands for does not count (card ask-menu-stands-for-cards), and neither does one without a
 * response the owner gave on `s` (card ask-fold-newer-answer-wins; `lossy` leaves this rule out).
 */
export function replacedBy(s: AskSet, open: AskSet[], lossy = false): AskSet | undefined {
  const mine = openQuestions(s);
  return open.find((o) => o.setId !== s.setId && !o.answered && o.createdAt >= s.createdAt && Object.keys(o.messageIds ?? {}).length > 0
    && !(s.card && o.card && s.card !== o.card)
    && (o.channelId === s.channelId || (!!s.card && o.card === s.card))
    && mine.every((q) => coversStood(o.card, s, q.id) && openQuestions(o).some((p) => sameQuestion(s, q, o, p)))
    && (lossy || keepsResponses(s, o, (q, p) => sameQuestion(s, q, o, p), true)));
}

/** Card ask-menu-stands-for-cards: `s` closes in favor of `o`: the cards each question of `o` takes over. */
export function handedOver(s: AskSet, o: AskSet): { questionId: string; cards: string[] }[] {
  return openQuestions(s).flatMap((q) => openQuestions(o).filter((p) => sameQuestion(s, q, o, p)).map((p) => ({ questionId: p.id, cards: cardsOn(s, q.id) })));
}

/** null: the set may close. Else why it stays open. Pure. */
export function closeRefusal(s: AskSet, reason: string, open: AskSet[], f: CloseFacts): string | null {
  if (s.answered || !openQuestions(s).length || f.ownerAnswered(s) || replacedBy(s, open)) return null;
  const card = DESTROYED.exec(reason)?.[1];
  // Cards ask-menu-stands-for-cards, ask-fold-relinks-cards: a menu that also waits for a live card stays.
  // A linking card is in the tracker now, so it is live also when an older card with its id was destroyed.
  if (card && f.cardDestroyed(card) && openQuestions(s).every((q) => cardsOn(s, q.id).every(f.cardDestroyed)) && f.linkedBy(s).every((c) => c === card)) return null;
  // Card boat-claude-login-zero-credentials: scripts/claude-login-watch closes its own sign-in menu after a renewal.
  if (reason === "Claude sign-in done" && s.questions.every((q) => q.id.startsWith("claude-login-"))) return null;
  if (TEST_CLOSE_REASON.test(reason) && f.now - s.createdAt <= TEST_CLOSE_MS && s.questions.every((q) => TEST_TEXT.test(q.question))) return null;
  if (replacedBy(s, open, true)) return "the owner responded on this menu, and the newer menu does not have that response: both stay open until the owner answers the open question. Do not post it again";
  return "still unanswered: it stays on Needs you until the owner answers or cancels it. Close it with answeredBy: <link to the owner's message that answers it>, or post the newer menu for the same question first";
}
