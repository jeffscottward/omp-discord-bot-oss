/**
 * Card ask-fold-relinks-cards: a duplicate menu was closed in favor of a kept menu (AskStore.fold). The cards that link
 * the duplicate get the link of the kept menu. Before this, mc-autoclear R19 took a card with the dead link out of its
 * owner state after 10 min, so a later answer moved nothing, and a card with an action got a second menu.
 * main.ts runs this after every sweep (each minute, so a failed write is tried again) and POST /asks/close after the duplicates closed.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { type AskQuestion, type AskSet, type AskStore, askedBack, type ClosedSet } from "../ask/ask.ts";
import { cardsOn, repeatKey } from "../ask/ask-repeat.ts";
import { handedOver } from "../ask/closeguard.ts";
import { errText, inMarkChain, ITEMS_FILE, MC_BIN, messageIdOf, OWNER_STATES, parseCards, RELINK_BY } from "./queued.ts";

const run = promisify(execFile);

/** The questions of `s` without an answer, with their menu message; no `id`: the message is lost or not posted yet. */
const openQuestions = (s: AskSet): { q: AskQuestion; id?: string }[] =>
  s.questions.flatMap((q, i) => (s.answers[q.id]?.length || s.responded?.[String(i)] ? [] : [{ q, id: s.messageIds?.[String(i)] }]));
const menuUrl = (guildId: string, s: AskSet, id: string): string => `https://discord.com/channels/${guildId}/${s.channelId}/${id}`;

/**
 * Menu message id folded into an open menu -> the open question of that menu to link instead. A question without a message
 * has no target until it is posted, and neither has a duplicate whose question is not known here (its record is forgotten):
 * a link to another question of the menu would give the card that question's answer. When the question has its answer, the
 * target is the next open one: the card waits for the whole menu. `own`: the id is that lost message, so the target is the same question.
 */
export type FoldTarget = { setId: string; url: string; own?: true };
export function foldTargets(asks: AskStore, guildId: string): Map<string, FoldTarget> {
  const out = new Map<string, FoldTarget>();
  const waiting = new Set(asks.openFolded());
  if (!waiting.size) return out;
  const sets = asks.openSets();
  const asked = new Map<string, { set: AskSet | ClosedSet; q: AskQuestion }>();
  for (const set of [...asks.closedSets(), ...sets]) {
    set.questions.forEach((q, i) => { const id = set.messageIds?.[String(i)]; if (id) asked.set(id, { set, q }); });
    for (const [id, qid] of Object.entries(set.dropped ?? {})) { const q = set.questions.find((x) => x.id === qid); if (q) asked.set(id, { set, q }); }
  }
  for (const s of sets) {
    if (s.answered || !s.folded?.length) continue;
    const open = openQuestions(s);
    for (const id of s.folded.filter((x) => waiting.has(x))) {
      const again = open.find((o) => o.q.id === s.dropped?.[id]);
      const from = asked.get(id);
      const known = () => s.questions.length === 1 || !!sameQuestion(from, { ...s, answers: {}, responded: {} }, s.questions.map((q) => ({ q })));
      const to = again ?? sameQuestion(from, s, open) ?? (known() ? open.find((o) => o.id) : undefined);
      if (to?.id) out.set(id, { setId: s.setId, url: menuUrl(guildId, s, to.id), ...(again ? { own: true as const } : {}) });
    }
  }
  return out;
}

/** The open question of `s` that asks what the closed question asked (the rules that folded it). */
function sameQuestion<T extends { q: AskQuestion }>(from: { set: AskSet | ClosedSet; q: AskQuestion } | undefined, s: AskSet, open: T[]): T | undefined {
  if (!from) return undefined; // its closed record is forgotten
  const key = repeatKey(from.q, from.set.card, from.set.channelId);
  const same = open.find((o) => repeatKey(o.q, s.card, s.channelId) === key);
  if (same) return same;
  const ids = handedOver({ ...from.set, questions: [from.q], answers: {}, responded: {} }, s).map((h) => h.questionId);
  return open.find((o) => ids.includes(o.q.id));
}

/** The open question a menu asks `card`: the one it links (`mid`) first. Also `mid` when the owner only asked back about it. */
function openMenuOf(asks: AskStore, guildId: string, card: string, mid: string): FoldTarget | undefined {
  const all = asks.openSets().flatMap((s) => s.questions.flatMap((q, i) => {
    const id = s.messageIds?.[String(i)];
    return id && cardsOn(s, q.id).includes(card) && !asks.ownAnswer(s, q, card) ? [{ s, q, id }] : [];
  }));
  const waits = all.filter(({ s, q }) => !s.answered && openQuestions(s).some((o) => o.q === q));
  const to = waits.find((x) => x.id === mid) ?? waits[0] ?? all.find(({ s, q, id }) => id === mid && askedBack(s, q));
  return to && { setId: to.s.setId, url: menuUrl(guildId, to.s, to.id) };
}

/** True when `mid` is a question of an open menu that has its answer. */
const answeredHere = (asks: AskStore, mid: string): boolean =>
  asks.openSets().some((s) => s.questions.some((q, i) => s.messageIds?.[String(i)] === mid && (!!s.answers[q.id]?.length || !!s.responded?.[String(i)])));

/**
 * The link `card` should have now, or undefined when its link stays. `mid`: the message it links; the rules start at the
 * link a job gave it (`from`). While the kept menu is open the card links it. After that the card gets its own link back:
 * an answer moves it through that link, and mc-autoclear R2 does not take a card that still waits for answered. The same
 * while the kept menu waits for a question that has no message. When the kept menu was cancelled, the card links the
 * other open menu that asks it. `beforeMove`: an answer moves its cards next (markQueued), so only a card that another open
 * question holds gets its link back; the others would look like a new owner step until then. The next pass takes any left over.
 */
function nextLink(asks: AskStore, guildId: string, card: string, q: string, mid: string, beforeMove = false): { from: string; url: string; setId?: string } | undefined {
  const { relinked, answers, stillAsked } = asks.foldState();
  const from = relinked.find((r) => r.card === card && r.to === mid)?.from;
  const first = messageIdOf(from ?? q) ?? "";
  const targets = foldTargets(asks, guildId);
  const direct = targets.get(first);
  const kept = direct ?? targets.get(mid); // the kept menu itself was folded: the question the card links now leads on
  // The new message of the question the card links itself is the card's own link: no record, no way back to the lost message.
  if (direct?.own) return { from: q, url: direct.url };
  if (kept) return { from: from ?? q, setId: kept.setId, url: kept.url };
  const other = openMenuOf(asks, guildId, card, mid);
  if (other && messageIdOf(other.url) === mid) return undefined;
  if (other && asks.lostFolds().includes(first)) return { from: from ?? q, setId: other.setId, url: other.url };
  if (beforeMove && answers.has(first) && !stillAsked.has(card)) return undefined;
  return from && (!asks.openFolded().includes(first) || answeredHere(asks, mid)) ? { from, url: from } : undefined;
}

/**
 * Link every waiting/open/blocked card of a folded menu to the open question of the kept menu (nextLink). Never throws;
 * returns the card ids written.
 */
export function relinkFolded(asks: AskStore, guildId: string, o: { file?: string; mc?: string; log?: (s: string) => void; beforeMove?: boolean } = {}): Promise<string[]> {
  const log = o.log ?? (() => {});
  return inMarkChain(async () => {
    const done: string[] = [];
    try {
      const known = new Set([...asks.openFolded(), ...asks.lostFolds(), ...asks.foldState().relinked.map((r) => r.to)]);
      if (!known.size) return done;
      const { MC_AUTO: _auto, ...base } = process.env;
      const read = () => parseCards(readFileSync(o.file ?? ITEMS_FILE, "utf8"));
      const cards = read();
      asks.dropStaleRelinks(new Map(cards.map((c) => [c.id ?? "", messageIdOf(c.q)])));
      for (const c of cards) {
        const mid = messageIdOf(c.q);
        if (!c.id || !mid || !known.has(mid) || !OWNER_STATES[c.s ?? ""]) continue;
        const to = nextLink(asks, guildId, c.id, c.q!, mid, o.beforeMove); // now: a menu can close while mc writes the card before
        const toId = messageIdOf(to?.url);
        if (!to || !toId || toId === mid) continue;
        // The note goes before the write: an answer that comes meanwhile finds it.
        if (to.setId && !asks.noteRelinked(to.setId, c.id, to.from, toId)) continue;
        try {
          // Compare-and-set: a link that somebody changed since the read stays.
          await run(o.mc ?? MC_BIN, ["q", c.id, to.url, "--expect", c.q!.trim()], { env: { ...base, MC_BY: RELINK_BY }, timeout: 10_000 });
          done.push(c.id);
        } catch (e) {
          log(`ask fold: ${c.id} not linked to the kept menu: ${errText(e).slice(0, 200)}`);
          let landed = false; // mc can write and then fail (timeout)
          try { landed = messageIdOf(read().find((x) => x.id === c.id)?.q) === toId; } catch { /* unreadable: the old link counts */ }
          if (landed) done.push(c.id);
          else if (to.setId) asks.restoreRelink(to.setId, c.id, to.from, mid); // still the old link: the next pass finds it again
        }
      }
    } catch (e) { log(`ask fold: cards not linked to the kept menus: ${errText(e).slice(0, 200)}`); }
    if (done.length) log(`ask fold: linked ${done.join(", ")} to the menu they wait on`);
    return done;
  });
}

/**
 * 🚫 Cancel of `c`: the menu ids whose card links go, and the links that stay (clearCancelledCards; both go by the link
 * before a relink). A card that another open question waits for keeps its link to a duplicate folded into `c`. After the
 * cancel of its last open menu, a card also loses a link to an earlier duplicate that nobody will answer (lostFolds).
 */
export function cancelLinks(asks: AskStore, c: ClosedSet): { menuIds: string[]; keep: (card: string, menuId: string) => boolean } {
  const own = new Set([...Object.values(c.messageIds ?? {}), ...(c.partIds ?? []), ...(c.folded ?? [])]);
  const named = new Set(c.questions.flatMap((q) => cardsOn(c, q.id)));
  const still = asks.stillAsked();
  return {
    menuIds: [...new Set([...own, ...asks.lostFolds()])],
    keep: (card, id) => (still.has(card) && !!c.folded?.includes(id)) || (!own.has(id) && (still.has(card) || !named.has(card))),
  };
}
