/** What an answer turn knows about its question: the ask set, its route and its tracker cards (from src/main.ts). */
import type { Message } from "discord.js";
import type { AskSet } from "../ask/ask.ts";
import type { AskRouteMeta } from "../router/router.ts";

/**
 * Card fm-asks-never-in-firstmate & fm-route-ask-answers-to-stack: the message an answer turn runs on,
 * plus relay metadata so Chief can route relayed #❓-chief-questions turns to their card/domain stack.
 */
export type ResolvedAnswerAnchor = { anchor: Message; relayed: boolean; askSetId?: string; askCardId?: string; askMeta?: AskRouteMeta };
export function snapshotAskMeta(set: AskRouteMeta | null | undefined): AskRouteMeta | undefined {
  if (!set) return undefined;
  return {
    ...(set.card ? { card: set.card } : {}),
    ...(set.messageIds ? { messageIds: { ...set.messageIds } } : {}),
    ...(set.partIds ? { partIds: [...set.partIds] } : {}),
    ...(set.answerIds ? { answerIds: [...set.answerIds] } : {}),
    ...(set.sourceId ? { sourceId: set.sourceId } : {}),
    ...(set.relay ? { relay: { ...set.relay } } : {}),
    ...(set.questions ? { questions: set.questions.map((q) => ({ id: q.id, question: q.question })) } : {}),
  };
}
export function relayedTurnMeta(r: ResolvedAnswerAnchor, extraCardId?: string, extraCardIds?: string[]): { fromQuestions?: boolean; askSetId?: string; askCardId?: string; askCardIds?: string[]; askMeta?: AskRouteMeta } {
  if (!r.relayed) return {};
  const askCardId = r.askCardId ?? extraCardId;
  const mergedIds = [...new Set([...(askCardId ? [askCardId] : []), ...(extraCardIds ?? [])])];
  return {
    fromQuestions: true,
    ...(r.askSetId ? { askSetId: r.askSetId } : {}),
    ...(askCardId ? { askCardId } : mergedIds.length === 1 ? { askCardId: mergedIds[0] } : {}),
    ...(mergedIds.length > 1 ? { askCardIds: mergedIds } : {}),
    ...(r.askMeta ? { askMeta: r.askMeta } : {}),
  };
}

/** The tracker cards an ask set's answer belongs to. */
export const setCards = (set?: Pick<AskSet, "card" | "answerCards"> | null): string[] =>
  [set?.card, ...Object.values(set?.answerCards ?? {})].filter((c): c is string => Boolean(c));

/** The tracker cards that the input of an owner turn names. */
export const inputCards = (turn?: { cards?: string[]; askCardId?: string; askCardIds?: string[] }): (string | undefined)[] =>
  [...(turn?.cards ?? []), turn?.askCardId, ...(turn?.askCardIds ?? [])];
