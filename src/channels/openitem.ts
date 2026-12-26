// Open-item hold for idle channels (owner 2026-12-26, card idle-ask-skip-open-items): a channel with a not-done tracker
// card is never offered for archive and never archived. This file holds the tracker read and the check that runs when
// the owner answers an idle-archive menu, which can be days old.
import { readFileSync } from "node:fs";
import { channelMention } from "../format/mention.ts";
import { DONE_CARD_STATES, describeOpenCards, discord, fetchMessages, fetchOldestMessages, matchTrackerItems, type TrackerCard } from "./cleanup.ts";

/** The tracker cards. Throws when the file is missing or unreadable: "no cards" must never read as "no open item". */
export function readTracker(file: string): TrackerCard[] {
  let d: unknown;
  try { d = JSON.parse(readFileSync(file, "utf8")); } catch { /* missing or mid-write */ }
  const items = Array.isArray(d) ? d : (d as { items?: unknown } | undefined)?.items; // both forms, as purge-archive.py
  if (!Array.isArray(items)) throw new Error("tracker unreadable");
  return items as TrackerCard[];
}

/**
 * Threads that open cards link, by channel id. `known` holds the guild's channel ids: only other ids are looked up.
 * An id that is gone or not readable (404, 403) is skipped; any other error throws.
 */
export async function linkedThreads(token: string, items: TrackerCard[], known: ReadonlySet<string>): Promise<Map<string, string[]>> {
  const ids = new Set<string>();
  for (const i of items) {
    if (DONE_CARD_STATES[(i.s ?? "").toLowerCase()]) continue;
    for (const m of JSON.stringify(i).matchAll(/discord\.com\/channels\/\d+\/(\d{17,20})/g)) if (!known.has(m[1]!)) ids.add(m[1]!);
  }
  const out = new Map<string, string[]>();
  for (const id of ids) {
    const ch = (await discord(token, `/channels/${id}`).catch((e: Error) => {
      if (/ -> 40[34]$/.test(e.message)) return null;
      throw e;
    })) as { parent_id?: string | null } | null;
    if (ch?.parent_id) out.set(ch.parent_id, [...(out.get(ch.parent_id) ?? []), id]);
  }
  return out;
}

export type OpenItemState =
  | { state: "open"; cards: string }
  | { state: "clear" }
  /** The channel does not exist any more: nothing to keep. */
  | { state: "gone" }
  /** Tracker or channel unreadable: kept like an open item. */
  | { state: "unknown"; why: string };

export type OpenItemDeps = {
  token: string;
  trackerFile: string;
  /** Channels of the guild (id and name). */
  channels: { id: string; name: string }[];
  /** Mirror entries: the panes of a channel. */
  entries: { channelId: string; paneId?: string; tabId?: string }[];
};

/** The open-item state of each channel, from the tracker, channel names and messages read now. Never throws. */
export async function checkOpenItems(channelIds: string[], d: OpenItemDeps): Promise<Map<string, OpenItemState>> {
  const out = new Map<string, OpenItemState>();
  let items: TrackerCard[];
  let threads: Map<string, string[]>;
  try {
    items = readTracker(d.trackerFile);
    threads = await linkedThreads(d.token, items, new Set(d.channels.map((c) => c.id)));
  } catch (e) {
    for (const id of channelIds) out.set(id, { state: "unknown", why: (e as Error).message });
    return out;
  }
  for (const id of channelIds) {
    try {
      const ch = (await discord(d.token, `/channels/${id}`)) as { name?: string };
      const msgs = [...(await fetchMessages(d.token, id, 100)), ...(await fetchOldestMessages(d.token, id, 10))];
      const target = { slug: ch.name ?? "", channelId: id, texts: msgs.map((m) => m.content), threadIds: threads.get(id) };
      const panes = d.entries.filter((e) => e.channelId === id);
      const hit = (panes.length ? panes : [{ paneId: undefined, tabId: undefined }])
        .map((p) => matchTrackerItems(items, { ...target, paneId: p.paneId, tabId: p.tabId }))
        .find((m) => m.anyOpen);
      out.set(id, hit ? { state: "open", cards: describeOpenCards(hit.matched) } : { state: "clear" });
    } catch (e) {
      const why = (e as Error).message;
      out.set(id, / -> 404$/.test(why) ? { state: "gone" } : { state: "unknown", why });
    }
  }
  return out;
}

/**
 * One line with "idle channel(s)" and archive, delete or destroy: the question of `buildIdleArchiveAskBlock` and the
 * ones sessions wrote by hand ("Which of the 3 remaining idle channels may I archive"). Kept narrow on purpose: a loose
 * match would take options out of unrelated owner menus. Any other wording is still covered by the purge hold.
 */
const IDLE_CHANNEL_RE = /\bidle (?:discord )?channels?\b/i;
const REMOVE_RE = /\b(?:archiv|delet|destroy)/i;
const asksIdleArchive = (text: string): boolean => text.split("\n").some((l) => IDLE_CHANNEL_RE.test(l) && REMOVE_RE.test(l));
export const HOLD_MARK = "[Open-item check by the bot:";

/** True for an idle-archive question, menu message or answer turn that was not checked yet. */
export const isIdleArchiveText = (text: string): boolean => !text.includes(HOLD_MARK) && asksIdleArchive(text);

/** Channels named in a menu or answer: `<#id>` links, and plain channel names (menus before the link format). */
export function channelIdsIn(text: string, channels: { id: string; name: string }[]): string[] {
  const ids = new Set([...text.matchAll(/<#(\d{17,20})>/g)].map((m) => m[1]!));
  const words = new Set(text.split(/[\s,;()#`*]+/));
  for (const c of channels) if (c.name.includes("-") && words.has(c.name)) ids.add(c.id);
  return [...ids];
}

/**
 * The note for the session and the line for the owner when an idle-archive menu names channels that must stay.
 * `menu` is the menu's own text or options plus the answer, so an answer such as "all of them" is covered too.
 * The owner's words stay as they are; the note says which channels stay whatever he picked.
 */
export async function idleHold(menu: string, d: OpenItemDeps, check = checkOpenItems): Promise<{ note: string; notice: string | null }> {
  const ids = channelIdsIn(menu, d.channels);
  const name = (id: string) => `#${d.channels.find((c) => c.id === id)?.name ?? id}`;
  const checked = `Checked: ${ids.map((id) => channelMention(id, name(id))).join(", ")}; no other channel was checked.`;
  const last = "Right before you archive any other channel or close its tab, look for an open tracker card for it again; if it has one, keep the channel and tell the owner.]";
  if (!ids.length) return { note: `${HOLD_MARK} the menu's channels are unknown, so none was checked. ${last}`, notice: null };
  const states = await check(ids, d);
  const why = (id: string): string | null => {
    const s = states.get(id) ?? { state: "unknown" as const, why: "not checked" };
    return s.state === "open" ? `open item ${s.cards}` : s.state === "unknown" ? "its open items could not be checked" : null;
  };
  const keep = ids.filter((id) => why(id));
  if (!keep.length) return { note: `${HOLD_MARK} none of the checked channels has an open item now. ${checked} ${last}`, notice: null };
  return {
    note: `${HOLD_MARK} these channels stay, whatever the answer says: ${keep.map((id) => `${channelMention(id, name(id))} (${why(id)})`).join("; ")}. Do not archive or delete them and do not close their tabs (owner rule 2026-12-26: never archive an idle channel with an open item). ${checked} ${last}`,
    notice: `📌 Kept because of an open item: ${keep.map((id) => `${channelMention(id, name(id))} (${why(id)})`).join(", ")}`.slice(0, 1900),
  };
}

/**
 * Takes the options of channels that must stay out of idle-archive questions, right before the bot posts them (the
 * sweep's menu, a menu a session wrote, 🔁 Ask again). A question with no channel left is dropped.
 */
export async function withoutHeldOptions<Q extends { question: string; options: string[]; descriptions?: string[]; recommended?: number }>(
  questions: Q[],
  d: OpenItemDeps,
  check = checkOpenItems,
): Promise<{ questions: Q[]; held: string[] }> {
  const held: string[] = [];
  const out: Q[] = [];
  for (const q of questions) {
    const named = q.options.map((o) => channelIdsIn(o, d.channels));
    const ids = [...new Set(named.flat())];
    if (!isIdleArchiveText(q.question) || !ids.length) {
      out.push(q);
      continue;
    }
    const states = await check(ids, d);
    const stays = (id: string) => ["open", "unknown"].includes(states.get(id)?.state ?? "unknown");
    const drop = named.map((x) => x.some(stays));
    held.push(...ids.filter(stays));
    if (!drop.includes(true)) out.push(q);
    else if (named.some((x, i) => x.length && !drop[i])) {
      const { recommended: _shifted, ...rest } = q; // its index no longer fits
      out.push({ ...rest, options: q.options.filter((_, i) => !drop[i]), ...(q.descriptions ? { descriptions: q.descriptions.filter((_, i) => !drop[i]) } : {}) } as Q);
    }
  }
  return { questions: out, held };
}
