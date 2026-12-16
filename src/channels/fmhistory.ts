/**
 * One-time FIRSTMATE history sweep (owner 2026-11-14, card fm-clean-channel; choice "📦 Archive first, then delete",
 * https://discord.com/channels/1450000000008388608/1450000000754974720/1450000000775946240).
 * Pure plan: which old FIRSTMATE messages stay, which are deleted, and which are first copied to the archive channel.
 * scripts/fm-history-sweep.ts does the Discord calls.
 */
import { isMasterBoard } from "../board/masterqueue.ts";
import { isAlert } from "../board/needsyou.ts";
import { buttonIds, inertButtons, systemNoteKind } from "./fmsystem.ts";

export type HMsg = {
  id: string; content?: string; timestamp: string; pinned?: boolean; webhook_id?: string;
  author?: { id?: string; username?: string }; components?: unknown[];
  message_reference?: { message_id?: string }; attachments?: { url: string; filename: string; size: number }[];
  embeds?: { title?: string; description?: string; url?: string }[];
};
export type HRow = { id: string; type: "owner" | "bot" | "other"; action: "delete" | "keep"; reason?: string; archive?: boolean; copyUrl?: string; replyTo?: string };
export type HCtx = {
  me: string; owner: string;
  /** FIRSTMATE message id -> an existing copy (stack thread / job channel / earlier archive post). */
  copyOf: Map<string, string>;
  /** Ids a card or an open ask menu links. */
  linked: Set<string>;
  /** Ids the fm-clean ledger already owns (the live cleaner or a finished sweep). */
  inLedger: Set<string>;
  /** true: messages without a copy are archived, then deleted. false: only messages with a copy go. */
  archive: boolean;
  /** Every message id still in the channel (also newer ones). A reply to an id missing here answers a deleted message. */
  present?: Set<string>;
  /** A control whose target is gone (Stop of an ended job, a closed pane, Crown login while Crown is off). */
  deadControl?: (customId: string, at: number, text: string) => boolean;
  /** Owner 2026-11-15 (msg 1450000000847249408): FIRSTMATE keeps only the live Master queue and still-open asks.
   *  Every other message is copied, then deleted, whatever it answers. Needs archive mode. */
  all?: { liveBoard: Set<string>; keepIds: Set<string>; keepAfter: number };
};

/** "all" mode: why a message stays (live board page, open ask, live control, the archive thread starter, too new). */
export function keepAllReason(m: HMsg, c: Pick<HCtx, "linked" | "inLedger" | "deadControl"> & { all: NonNullable<HCtx["all"]> }): string | null {
  if (c.all.liveBoard.has(m.id)) return "live-board";
  if (c.all.keepIds.has(m.id)) return "keep-id";
  if (Date.parse(m.timestamp) >= c.all.keepAfter) return "recent";
  if (c.inLedger.has(m.id)) return "in-ledger";
  if (c.linked.has(m.id)) return "open-ask";
  if (m.components?.length && !inertButtons(buttonIds(m.components), true, c.deadControl && ((id) => c.deadControl!(id, Date.parse(m.timestamp), m.content ?? "")))) return "menu-or-buttons";
  return null;
}

/** Why a message must stay in every mode, or null. */
export function keepReason(m: HMsg, c: Pick<HCtx, "linked" | "inLedger" | "deadControl">): string | null {
  const t = m.content ?? "";
  if (c.inLedger.has(m.id)) return "in-ledger";
  if (m.pinned) return "pinned";
  // Only live controls make a menu: read-aloud, links and closed asks do not (card fm-history-sweep-2).
  if (m.components?.length && !inertButtons(buttonIds(m.components), !c.linked.has(m.id), c.deadControl && ((id) => c.deadControl!(id, Date.parse(m.timestamp), m.content ?? "")))) return "menu-or-buttons";
  if (c.linked.has(m.id)) return "card-linked";
  if (isAlert(t)) return "alert";
  if (isMasterBoard(t) || t.startsWith("⏳ **Queue") || /^(?:<a?:\w+:\d+>|⚙️?) \*\*Running(?: jobs)?\*\*(?: \(\d+\))?(?:\n|$)/.test(t) || t.startsWith("━━━━━━━━━━━━━━━━━━━━")) return "board";
  return null;
}

/** Bot parts posted this soon after a deleted answer part, without a reply reference, belong to that answer. */
export const CHAIN_MS = 10_000;

/** The plan, oldest message first. A bot message goes only with the owner message it answers (or, in archive mode,
 *  when it answers nothing); it stays when its owner message stays. */
export function planSweep(oldestFirst: HMsg[], c: HCtx): HRow[] {
  const rows: HRow[] = [];
  const goneOwner = new Set<string>();
  const goneBot = new Set<string>();
  let chain: { owner?: string; at: number } | null = null;
  // A bot message without a reply reference may answer the last owner message: when that one stays, it stays too
  // (until the next owner message), so a kept question never loses its answer.
  let lastOwnerKept = false;
  let lastGoneOwner: string | undefined;
  for (const m of oldestFirst) {
    const at = Date.parse(m.timestamp);
    const who = m.webhook_id ? undefined : m.author?.id;
    const k = keepReason(m, c);
    const copy = c.copyOf.get(m.id);
    if (c.all && c.archive) {
      const ka = keepAllReason(m, { ...c, all: c.all });
      const type = who === c.owner ? "owner" : who === c.me ? "bot" : "other";
      rows.push(ka ? { id: m.id, type, action: "keep", reason: ka } : { id: m.id, type, action: "delete", ...(copy ? { copyUrl: copy } : { archive: true }) });
      continue;
    }
    if (who === c.owner) {
      chain = null;
      lastOwnerKept = false;
      lastGoneOwner = undefined;
      if (k) { rows.push({ id: m.id, type: "owner", action: "keep", reason: k }); lastOwnerKept = true; }
      else if (copy) { rows.push({ id: m.id, type: "owner", action: "delete", copyUrl: copy }); goneOwner.add(m.id); lastGoneOwner = m.id; }
      else if (c.archive) { rows.push({ id: m.id, type: "owner", action: "delete", archive: true }); goneOwner.add(m.id); lastGoneOwner = m.id; }
      else { rows.push({ id: m.id, type: "owner", action: "keep", reason: "no-copy" }); lastOwnerKept = true; }
      continue;
    }
    if (who !== c.me) { chain = null; rows.push({ id: m.id, type: "other", action: "keep", reason: "other-author" }); continue; }
    const ref = m.message_reference?.message_id;
    if (k) { chain = null; rows.push({ id: m.id, type: "bot", action: "keep", reason: k }); continue; }
    // A system note (src/fmsystem.ts) answers nothing: it goes even when an earlier owner message stays.
    if (systemNoteKind(m.content ?? "")) {
      if (copy) { rows.push({ id: m.id, type: "bot", action: "delete", copyUrl: copy }); goneBot.add(m.id); }
      else if (c.archive) { rows.push({ id: m.id, type: "bot", action: "delete", archive: true }); goneBot.add(m.id); }
      else rows.push({ id: m.id, type: "bot", action: "keep", reason: "no-copy" });
      continue;
    }
    let owner: string | undefined;
    let paired = false;
    if (ref) {
      // Archive mode: a reply to a message that is no longer in the channel (deleted by an earlier run) answers nothing kept.
      if (c.archive && c.present && !c.present.has(ref)) paired = true;
      else { paired = goneOwner.has(ref) || goneBot.has(ref); owner = ref; }
    }
    else if (chain && at - chain.at < CHAIN_MS) { paired = true; owner = chain.owner; }
    if (ref && !paired) { chain = null; rows.push({ id: m.id, type: "bot", action: "keep", reason: "replies-to-kept" }); continue; }
    if (!paired && lastOwnerKept) { chain = null; rows.push({ id: m.id, type: "bot", action: "keep", reason: "replies-to-kept" }); continue; }
    if (!paired && !c.archive) { chain = null; rows.push({ id: m.id, type: "bot", action: "keep", reason: "unpaired" }); continue; }
    if (!ref) owner ??= lastGoneOwner; // archive mode: an unreferenced message goes with the owner message before it (if that stays, so does this)
    // Strict mode deletes a paired answer without a copy (as the live cleaner does); archive mode keeps every text.
    rows.push({ id: m.id, type: "bot", action: "delete", ...(c.archive && !copy ? { archive: true } : {}), ...(copy ? { copyUrl: copy } : {}), ...(owner ? { replyTo: owner } : {}) });
    goneBot.add(m.id);
    chain = { owner, at };
  }
  return rows;
}

/** Archive post text (each part ≤ max chars): who, when, original id, then the text. */
export function archiveParts(m: HMsg, ownerId: string, max = 1900): string[] {
  const who = m.author?.id === ownerId ? "🗣️ **Jeff**" : "🤖 **FIRSTMATE**";
  const head = `${who} · <t:${Math.floor(Date.parse(m.timestamp) / 1000)}:f> · \`${m.id}\``;
  const embeds = (m.embeds ?? []).map((e) => [e.title, e.description, e.url].filter(Boolean).join("\n")).filter(Boolean);
  const body = [m.content ?? "", ...embeds].filter((s) => s.trim()).join("\n") || (m.attachments?.length ? "" : "(no text)");
  const parts: string[] = [];
  let rest = body;
  let first = `${head}${body ? "\n" : ""}`;
  while (rest.length > max - first.length) {
    const room = max - first.length;
    const cut = rest.lastIndexOf("\n", room) > room / 2 ? rest.lastIndexOf("\n", room) : room;
    parts.push(first + rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
    first = "";
  }
  parts.push(first + rest);
  return parts;
}

export type CardLink = { card: string; field: "src" | "q" };
/** Card links to FIRSTMATE messages (card fm-history-sweep-2). A link in src/q can move to the archive copy (as the
 *  live cleaner does); a link in any other field, or the q of a waiting/open/blocked card, is `hard`. Pure. */
export function cardLinks(cards: Record<string, unknown>[], fm: string, anyQ = false): { movable: Map<string, CardLink[]>; hard: Set<string> } {
  const re = new RegExp(`channels/\\d+/${fm}/(\\d+)`, "g");
  const movable = new Map<string, CardLink[]>();
  const hard = new Set<string>();
  for (const c of cards) {
    if (typeof c.id !== "string") continue;
    const { src, q, ...rest } = c;
    for (const x of JSON.stringify(rest).matchAll(re)) hard.add(x[1]!);
    // An owner-facing card (waiting/open/blocked) keeps its question message: Needs you reads it.
    if (!anyQ && typeof q === "string" && ["waiting", "open", "blocked"].includes(String(c.s))) for (const x of q.matchAll(re)) hard.add(x[1]!);
    for (const [field, v] of [["src", src], ["q", q]] as const) {
      if (typeof v !== "string") { for (const x of JSON.stringify(v ?? "").matchAll(re)) hard.add(x[1]!); continue; }
      for (const x of v.matchAll(re)) movable.set(x[1]!, [...(movable.get(x[1]!) ?? []), { card: c.id, field }]);
    }
  }
  for (const id of hard) movable.delete(id);
  return { movable, hard };
}
