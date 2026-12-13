/**
 * Card ux-one-menu-per-card (owner 2026-11-12, UX audit fix Q:
 * https://discord.com/channels/1450000000008388608/1450000000620756992/1450000000624951296): "No second copy of the
 * same card's menu in the stack thread and the job channel."
 *
 * The audit's cross-channel copies (income-sleeve-build: stack thread then job channel 1 min apart, 11-11;
 * uvol-dvol-gate: trading-alerts then job channel, 11-11) came one way: the job's repeat in its own channel was linked
 * to the open menu (exact repeat, ask.ts dropRepeatedQuestions, any channel), so it closed that menu (POST /asks/close,
 * "moved to job channel") and posted it again. The old message kept its text and buttons: two menus.
 *
 * Now a near-duplicate of a closed, unanswered menu of the same card in another channel (character-bigram Dice
 * similarity of the normalized question >= ONE_MENU_MIN_SIMILARITY, asked within ONE_MENU_WINDOW_MS) moves it: the new
 * menu posts (the job chose its place and may bring new facts) and the old message becomes one link line to the new
 * menu, without buttons. The same holds when the job posts first and closes the old menu afterwards (closeMoves).
 * A wrong match only turns a menu that is already closed and unanswered into a link.
 *
 * An open menu is linked only for an exact repeat (dropRepeatedQuestions): text similarity alone links other decisions
 * ("Enable"/"Disable the gate?", "Merge PR #41"/"#42"), and a linked question is never posted (review rounds 1-2).
 * Same card only (two cards may ask alike questions on purpose). Pure.
 */
import type { AskQuestion, AskSet, ClosedSet } from "./ask.ts";
import { identifiers, saysNew } from "./reask.ts";

/** A closed copy asked longer ago than this is not moved. */
export const ONE_MENU_WINDOW_MS = 24 * 3_600_000;
/** The audit's near-duplicate bar: "same question > 0.7 similarity within 24 h". */
export const ONE_MENU_MIN_SIMILARITY = 0.7;

/** Lower case, letters and digits only, single spaces (same rule as ask.ts normQ). */
const norm = (q: string): string => q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** Sørensen–Dice score of character bigrams of the normalized texts, 0..1 (1 = same text). */
export function questionSimilarity(a: string, b: string): number {
  const x = norm(a);
  const y = norm(b);
  if (x === y) return 1;
  if (x.length < 2 || y.length < 2) return 0;
  const ga = bigrams(x);
  const gb = bigrams(y);
  let shared = 0;
  for (const [g, n] of ga) shared += Math.min(n, gb.get(g) ?? 0);
  return (2 * shared) / (x.length - 1 + (y.length - 1));
}

/** Card fm-ask-close-and-stale-host: option-label bars of sameDecision: average best match per side, and each label's. */
export const SAME_DECISION_MIN_OPTIONS = 0.7;
export const SAME_DECISION_MIN_LABEL = 0.6;
/** ...and the question bars next to them (the re-worded glen copy scores 0.67; option templates alone are not enough). */
export const SAME_DECISION_MIN_QUESTION = 0.5;
/** At or above this, two questions that each have a word the other lacks swapped one subject ("database"/"redis"). */
export const SAME_DECISION_SWAP_QUESTION = 0.75;
/** The free-text choice every menu gets ("✏️ Other (type or dictate a reply)"): it says nothing about the decision. */
const FREE_TEXT_OPTION = /type or dictate|^\W*other\W*$/i;
/** Words that carry no decision in an option label ("Yes, do it now", "No, leave it as is", "Skip both"). */
const GENERIC_WORDS = new Set(("yes no do it its now later skip leave as is go ahead keep ok okay proceed wait cancel stop approve reject " +
  "accept decline both none all this that the and or to for of with fine sure please not yet again today tomorrow continue done " +
  "change nothing more first then use run let me we you").split(" "));
/** Opposite actions: a question with one word and another with its opposite ask two decisions ("Enable"/"Disable"). */
const OPPOSITES: [string, string][] = [["enable", "disable"], ["start", "stop"], ["add", "remove"], ["open", "close"], ["on", "off"],
  ["approve", "reject"], ["keep", "delete"], ["buy", "sell"], ["arm", "disarm"], ["merge", "revert"], ["allow", "block"], ["include", "exclude"],
  ["staging", "production"], ["staging", "prod"], ["paper", "live"], ["upgrade", "downgrade"], ["increase", "decrease"], ["raise", "lower"]];
/** Names in a question: tokens with a digit (v1.2, 10:30, 90%) or an inner hyphen (example-org-os), tickers/ids (reask.ts). */
const subjects = (t: string): Set<string> => new Set([
  ...(t.match(/[\w#.:-]*\d[\w#.:-]*|\w+(?:-\w+)+/g) ?? []).map((x) => x.toLowerCase().replace(/[.:]+$/, "")),
  ...[...identifiers(t)].map((x) => x.toLowerCase()),
]);

/**
 * Card fm-ask-close-and-stale-host (owner 2026-11-19): two menus of one card ask the same decision when (1) their
 * option labels match: at least 2 labels of 2+ words with a content word on each side (the free-text choice and
 * generic labels such as "Yes, do it now" left out); each label's best bigram Dice against the other side's labels is
 * >= SAME_DECISION_MIN_LABEL and their average is >= SAME_DECISION_MIN_OPTIONS on both sides; and (2) their questions
 * score >= SAME_DECISION_MIN_QUESTION. Question text alone never decides (the warning above: "Enable"/"Disable the
 * gate?"). Never when: either says it is a new question; both name #numbers and share none ("PR #41" / "PR #42"); both
 * name subjects and share none (vertex-api / vertex-web, SPY / QQQ); one has a word whose opposite only the other has
 * (OPPOSITES, or an un-/de- prefix: pause/unpause); or the questions are near-identical (>= SAME_DECISION_SWAP_QUESTION)
 * and each has a word the other lacks (one swapped subject). A false close of an owner menu is the worst outcome, so
 * every doubt keeps the menu. Measured on asks.json 2026-11-19 (721 same-card pairs, an older menu and a later answer):
 * closes example-org-db-url-access mwo9zb874 (options 0.90, lowest label 0.70, question 0.67), never answered after;
 * vertex-merge-p1-6-payoff-lab mwn5k2gp4 (options 0.26), a different decision the owner answered later, stays.
 */
export function sameDecision(a: { questions: { question: string; options?: string[] }[] }, b: { questions: { question: string; options?: string[] }[] }): boolean {
  if ([...a.questions, ...b.questions].some((q) => saysNew(q.question))) return false;
  // Review round 3: an extra question in one menu is another decision that the other menu never asked.
  if (a.questions.length !== b.questions.length) return false;
  const [qa, qb] = [a, b].map((s) => s.questions.map((q) => q.question).join(" ")) as [string, string];
  // Card mq-links-uniform-and-stats-audit (2026-12-09): backticked/bracketed card slugs (`card-a` / [card-a]) scope a
  // prompt to a specific card; differing or one-sided slugs are never the same decision, even if both share a generic
  // hyphenated token like `auth-drops` or `owner-gate`.
  const cardSlugs = (t: string) => new Set(
    [...t.matchAll(/`([a-z][a-z0-9]*(?:-[a-z0-9]+)+)`|\[([a-z][a-z0-9]*(?:-[a-z0-9]+)+)\]/gi)]
      .map((m) => (m[1] ?? m[2] ?? "").toLowerCase())
      .filter(Boolean),
  );
  const [ca, cb] = [cardSlugs(qa), cardSlugs(qb)];
  if ((ca.size || cb.size) && (ca.size !== cb.size || [...ca].some((x) => !cb.has(x)))) return false;
  const [ra, rb] = [qa, qb].map((t) => new Set(t.match(/#\d+/g) ?? []));
  if (ra!.size && rb!.size && ![...ra!].some((r) => rb!.has(r))) return false;
  // Two questions that both name things (vertex-api / vertex-web, SPY / QQQ) and share none are about different subjects.
  const [sa, sb] = [subjects(qa), subjects(qb)];
  if (sa.size && sb.size && ![...sa].some((x) => sb.has(x))) return false;
  // Review round 3: tickers/ids and versions/times are checked as groups of their own; a shared card id or
  // "pre-market" must not hide SPY / QQQ or v1.3 / v1.4. Each side naming one the other lacks = different subjects.
  const named = (t: string) => [new Set([...identifiers(t)].map((x) => x.toLowerCase())), new Set((t.match(/\bv?\d+(?:[.:]\d+)+\b/gi) ?? []).map((x) => x.toLowerCase()))];
  const [na, nb] = [named(qa), named(qb)];
  if (na.some((x, i) => [...x].some((v) => !nb[i]!.has(v)) && [...nb[i]!].some((v) => !x.has(v)))) return false;
  const [wa, wb] = [qa, qb].map((t) => new Set(norm(t).split(" "))) as [Set<string>, Set<string>];
  const opposite = (x: string, y: string) => (wa.has(x) && !wb.has(x) && wb.has(y) && !wa.has(y)) || (wa.has(y) && !wb.has(y) && wb.has(x) && !wa.has(x));
  if (OPPOSITES.some(([x, y]) => opposite(x, y)) || [...wa, ...wb].some((w) => w.length >= 3 && (opposite(w, `un${w}`) || opposite(w, `de${w}`)))) return false;
  const qs = questionSimilarity(qa, qb);
  if (qs < SAME_DECISION_MIN_QUESTION) return false;
  // Near-identical questions that each have a word the other lacks swapped one thing ("the database password" /
  // "the redis password", "v1.2" / "v1.3"): a different subject. A re-worded copy differs more (glen: 0.67).
  if (qs >= SAME_DECISION_SWAP_QUESTION && [...wa].some((w) => !wb.has(w)) && [...wb].some((w) => !wa.has(w))) return false;
  // Options count only when they carry content: generic labels ("Yes, do it now" / "No, leave it as is") fit any question.
  const [la, lb] = [a, b].map((s) => s.questions.flatMap((q) => q.options ?? []).filter((o) => !FREE_TEXT_OPTION.test(o) && norm(o).split(" ").length >= 2
    && norm(o).split(" ").some((w) => w.length >= 3 && !GENERIC_WORDS.has(w)))) as [string[], string[]];
  if (la.length < 2 || lb.length < 2) return false;
  const best = (x: string[], y: string[]) => x.map((o) => Math.max(...y.map((p) => questionSimilarity(o, p))));
  const [ba, bb] = [best(la, lb), best(lb, la)];
  const avg = (v: number[]) => v.reduce((n, s) => n + s, 0) / v.length;
  return Math.min(...ba, ...bb) >= SAME_DECISION_MIN_LABEL && Math.min(avg(ba), avg(bb)) >= SAME_DECISION_MIN_OPTIONS;
}

/** An old menu message to turn into a link to a newer menu of the same card. */
export interface MenuMove {
  /** The closed set holding the old menu. */
  setId: string;
  channelId: string;
  /** The old menu message (the one edited into the link line). */
  messageId: string;
  /** The newer question it moved to (findMoves: one of `questions`; closeMoves: the open set's question). */
  question: AskQuestion;
  score: number;
}

/** The menu message of question `e` (messageIds are keyed by question index); none when that menu was not sent. */
const menuOf = (s: Pick<AskSet, "messageIds" | "questions">, e: AskQuestion): string | undefined => s.messageIds?.[String(s.questions.indexOf(e))];

/** A closed set whose menus may move: same card, other channel, unanswered, not cancelled or deleted. */
const movable = (c: ClosedSet, card: string, channelId: string): boolean => c.card === card && c.channelId !== channelId && !c.answered && !c.cancelled && !c.deletedAt;

/**
 * The old menu message `messageId` of closed set `c` may still move: the set is known, unanswered, not cancelled or
 * deleted, the message not moved yet and its question unanswered. Checked again right before a move (the owner can
 * answer a closed menu while the new one is being sent).
 */
export function stillMovable(c: ClosedSet | null, messageId: string): boolean {
  if (!c || c.answered || c.cancelled || c.deletedAt || c.moved?.[messageId]) return false;
  const qi = Object.entries(c.messageIds ?? {}).find(([, id]) => id === messageId)?.[0];
  const e = qi === undefined ? undefined : c.questions[Number(qi)];
  return !!e && !c.answers?.[e.id]?.length;
}

/**
 * Old menus the questions about to be posted in `channelId` for `card` move: per question the most similar (>= bar)
 * unanswered, not yet moved menu of a closed set of the same card in another channel, asked within the window. Each old
 * menu moves once. A question marked new ("New question (not the earlier menu): …") moves nothing. No card: nothing.
 */
export function findMoves(o: { questions: AskQuestion[]; card?: string; channelId: string; closed: ClosedSet[]; now: number }): MenuMove[] {
  const moves: MenuMove[] = [];
  if (!o.card) return moves;
  const closed = o.closed.filter((c) => movable(c, o.card!, o.channelId) && o.now - c.createdAt <= ONE_MENU_WINDOW_MS);
  for (const q of o.questions) {
    if (saysNew(q.question)) continue;
    let best: MenuMove | null = null;
    for (const c of closed)
      for (const e of c.questions) {
        const messageId = menuOf(c, e);
        if (!messageId || c.moved?.[messageId] || c.answers?.[e.id]?.length || moves.some((m) => m.messageId === messageId)) continue;
        const score = questionSimilarity(q.question, e.question);
        if (score >= ONE_MENU_MIN_SIMILARITY && (!best || score > best.score)) best = { setId: c.setId, channelId: c.channelId, messageId, question: q, score };
      }
    if (best) moves.push(best);
  }
  return moves;
}

/**
 * The job posted the new copy first (in another channel) and closes the old menu now (POST /asks/close): the just
 * closed set's unanswered menus move to the most similar open menu of the same card in another channel asked after it.
 * Returns each move with the open menu's message id to link (`to`).
 */
export function closeMoves(c: ClosedSet, open: AskSet[]): (MenuMove & { to: { channelId: string; messageId: string } })[] {
  const out: (MenuMove & { to: { channelId: string; messageId: string } })[] = [];
  if (!c.card || c.answered || c.cancelled || c.deletedAt) return out;
  const newer = open.filter((s) => s.card === c.card && s.channelId !== c.channelId && s.createdAt >= c.createdAt && s.createdAt - c.createdAt <= ONE_MENU_WINDOW_MS);
  for (const e of c.questions) {
    const messageId = menuOf(c, e);
    if (!messageId || c.moved?.[messageId] || c.answers?.[e.id]?.length) continue;
    let best: (MenuMove & { to: { channelId: string; messageId: string } }) | null = null;
    for (const s of newer)
      for (const n of s.questions) {
        const to = menuOf(s, n);
        if (!to || saysNew(n.question)) continue;
        const score = questionSimilarity(e.question, n.question);
        if (score >= ONE_MENU_MIN_SIMILARITY && (!best || score > best.score)) best = { setId: c.setId, channelId: c.channelId, messageId, question: n, score, to: { channelId: s.channelId, messageId: to } };
      }
    if (best) out.push(best);
  }
  return out;
}

/** Discord link of a menu message. */
export function menuUrl(guildId: string, channelId: string, messageId: string): string {
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

/** The one line an old (moved) menu message becomes: minimal text, no buttons. */
export function movedLine(url: string): string {
  return `-# ↪️ Moved: ${url}`;
}
