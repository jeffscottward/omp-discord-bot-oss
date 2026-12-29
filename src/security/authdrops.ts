// Card fm-12h-triage (owner 2026-11-29, https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001224736768):
// the owner's replies in #🔐-auth-drops (text, screenshots, voice) must reach the agent that posted the login.
// Before this, the channel was post-only: a screenshot of a failed OAuth page reached nobody.
//
// The bot records who posted each auth-drops message (/post or /secret-drop with `pane`/`card`). An owner message
// there goes to that poster: the reply target's poster first, else the newest poster of the last RECENT_MS.
// A poster with a live mirrored job channel gets it as an owner turn in that channel (queued for a busy pane like
// any owner message there). Anything else goes to Chief as an owner turn. Never dropped silently.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { channelMention } from "../format/mention.ts";

export type AuthPoster = { messageId: string; pane?: string; card?: string; machine?: "rig" | "mac"; at: number };
/** Which recorded poster an owner message answers, and why. */
export type PosterPick = { poster: AuthPoster; why: "reply" | "recent" };

/** A poster record older than this is dropped (logins and code forms are short-lived). */
export const POSTER_TTL_MS = 7 * 24 * 3600_000;
/** A message that is no reply goes to the newest poster of this window; older posts fall back to Chief. */
export const RECENT_MS = 2 * 3600_000;
/** Bound on the store size. */
export const MAX_POSTERS = 300;

const PANE_RE = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/;
const CARD_RE = /^[\w.-]{1,80}$/;
const SNOWFLAKE_RE = /^\d{15,22}$/;

/**
 * Clean poster fields (pure): only valid pane/card/machine values are kept. An empty result is a post with no job
 * named (Chief's own sign-in posts): it still counts as the newest post, so a later message goes to Chief.
 */
export function posterOf(who: { pane?: unknown; card?: unknown; machine?: unknown }): Omit<AuthPoster, "messageId" | "at"> {
  const pane = typeof who.pane === "string" && PANE_RE.test(who.pane) ? who.pane : undefined;
  const card = typeof who.card === "string" && CARD_RE.test(who.card) ? who.card : undefined;
  const machine = pane && (who.machine === "mac" || who.machine === "rig") ? who.machine : undefined;
  return { ...(pane ? { pane } : {}), ...(card ? { card } : {}), ...(machine ? { machine } : {}) };
}

/** Which poster an owner message answers (pure): the replied-to message's poster, else the newest recent one. */
export function pickPoster(
  posters: readonly AuthPoster[],
  replyRef: string | undefined,
  now: number,
): PosterPick | null {
  if (replyRef) {
    const hit = posters.find((p) => p.messageId === replyRef);
    // A reply to a message with no record (an old post, a bot status line) is no guess about others: Chief.
    return hit ? { poster: hit, why: "reply" } : null;
  }
  const recent = posters.filter((p) => now - p.at <= RECENT_MS).sort((a, b) => b.at - a.at)[0];
  return recent ? { poster: recent, why: "recent" } : null;
}

/**
 * Where the forwarded turn runs (pure): the poster's job channel (or its card's stack thread) found by `resolve`
 * (main: asklink.jobAskChannel, the same lookup that moves a job's ask menus), else Chief.
 */
export function authDropTarget(
  poster: Pick<AuthPoster, "pane" | "card" | "machine"> | null,
  resolve: (who: { pane?: string; card?: string; machine?: "rig" | "mac" }) => string | null,
  chiefId: string,
): { channelId: string; kind: "job" | "chief" } {
  const id = poster && (poster.pane || poster.card) ? resolve(poster) : null;
  return id && id !== chiefId ? { channelId: id, kind: "job" } : { channelId: chiefId, kind: "chief" };
}

/**
 * Card ux-audit-f-20261214: #🔐-auth-drops is an unmapped channel, so an answered ask menu there has no session of
 * its own and must relay to the poster's job channel (or card's job/stack channel), else Chief.
 * Returns null for menus outside #🔐-auth-drops or when channel IDs are missing/identical. Pure.
 */
export function authDropsAskTarget(
  o: {
    channelId: string;
    parentId?: string | null;
    authDropsId: string;
    chiefId: string;
    poster: Pick<AuthPoster, "pane" | "card" | "machine"> | null;
    card?: string;
  },
  resolve: (who: { pane?: string; card?: string; machine?: "rig" | "mac" }) => string | null,
): { channelId: string; kind: "job" | "chief"; keepInChief?: boolean } | null {
  if (!o.authDropsId || !o.chiefId || o.authDropsId === o.chiefId) return null;
  if (o.channelId !== o.authDropsId && o.parentId !== o.authDropsId) return null;
  const safeResolve = (who: { pane?: string; card?: string; machine?: "rig" | "mac" }): string | null => {
    const id = resolve(who);
    return id && id !== o.authDropsId ? id : null;
  };
  const primary = authDropTarget(o.poster, safeResolve, o.chiefId);
  if (primary.kind === "job") return primary;
  // Preserve jobAskChannel Mac-pane isolation: a Mac pane stays on Chief instead of redirecting to a rig card channel.
  if (o.poster?.machine === "mac") return { channelId: o.chiefId, kind: "chief", keepInChief: true };
  const fallbackCard = o.card?.trim() || o.poster?.card?.trim() || undefined;
  if (fallbackCard) return authDropTarget({ card: fallbackCard }, safeResolve, o.chiefId);
  return { channelId: o.chiefId, kind: "chief" };
}

/**
 * Card ux-audit-f-20261214: deliver an #🔐-auth-drops ask-menu relay with fallback to Chief when a job channel
 * is deleted or unsendable (`via === "menu"`). Pure DI helper so fallback behavior is directly unit-tested.
 */
export async function relayWithFallback<M>(
  target: { channelId: string; kind: "job" | "chief" },
  chiefId: string,
  deliver: (channelId: string) => Promise<{ anchor: M; via: "relay" | "note" | "menu" }>,
): Promise<{ anchor: M; via: "relay" | "note" | "menu"; channelId: string; fellBack: boolean }> {
  const first = await deliver(target.channelId);
  if (first.via !== "menu" || target.kind !== "job" || !chiefId || target.channelId === chiefId) {
    return { ...first, channelId: target.channelId, fellBack: false };
  }
  const second = await deliver(chiefId);
  return { ...second, channelId: chiefId, fellBack: true };
}

/**
 * Hide what looks like a sign-in code or token (pure). The owner may paste an OAuth code here; codes, tokens and
 * credentials never reach a model (AGENTS.md). Hidden: long letter+digit words with no spaces, and the query of any
 * URL that carries code/token/state values. The agent is told to post a secret-drop form instead.
 */
export function maskCodes(text: string): { text: string; masked: number } {
  let masked = 0;
  const out = text.replace(/\S+/g, (w) => {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(w)) {
      const q = w.indexOf("?");
      if (q >= 0 && /[?&#](?:code|token|access_token|refresh_token|id_token|state|key|secret)=/i.test(w.slice(q))) {
        masked++;
        return `${w.slice(0, q)}?[query hidden]`;
      }
      return w;
    }
    // Long letter+digit words (OAuth codes, tokens) and 6-10 digit one-time codes.
    if ((w.length >= 20 && /[A-Za-z]/.test(w) && /\d/.test(w)) || /^\d{6,10}[.,!?]?$/.test(w)) {
      masked++;
      return "[code hidden]";
    }
    return w;
  });
  return { text: out, masked };
}

/**
 * The forwarded owner turn (pure). The agent learns where the reply came from and what it may hold. Attachment URLs
 * are not repeated here: every turn path (queued job pane, pane, side session, Chief) lists them itself.
 * `said` must already be masked (maskCodes); `masked` > 0 adds the secret-drop instruction.
 */
export function authDropTurnText(o: {
  said: string;
  masked: number;
  attachmentCount: number;
  url: string;
  poster: Pick<AuthPoster, "pane" | "card"> | null;
  why: "reply" | "recent" | "none";
}): string {
  const by = o.poster ? [o.poster.card ? `card ${o.poster.card}` : "", o.poster.pane ? `pane ${o.poster.pane}` : ""].filter(Boolean).join(", ") || "Chief (no job named)" : "";
  const how = o.why === "reply" ? `a reply to a message that ${by} posted` : o.why === "recent" ? `the newest auth-drops post was from ${by}` : "no poster is recorded for it";
  const pics = o.attachmentCount ? ` It has ${o.attachmentCount} attachment(s) (screenshots): open them.` : "";
  const hid = o.masked
    ? ` ${o.masked} part(s) that look like a code or token were hidden from you. If the login needs that value, post a secret-drop form (scripts/secret-drop.ts) and ask the owner to paste it there.`
    : "";
  const head = `[Owner message in #🔐-auth-drops (${o.url}); ${how}. It is about a sign-in or secret form there: read it and continue that login.${pics}${hid} Never repeat a secret from it.]`;
  return `${head}\n${o.said || "(no text)"}`;
}

/** The silent line posted in the target channel; the forwarded turn replies to it. No secrets, no attachment URLs. */
export function authDropNoteLine(authDropsId: string, said: string, attachmentCount: number, url: string): string {
  const preview = said.replace(/\s+/g, " ").trim().slice(0, 120);
  const pics = attachmentCount ? ` (+${attachmentCount} attachment${attachmentCount > 1 ? "s" : ""})` : "";
  return `🔐 Owner reply in ${channelMention(authDropsId, "#🔐-auth-drops")}: ${preview || "attachment"}${pics} → ${url}`;
}

/** Small JSON store of auth-drops posters (atomic write, TTL + size bound). */
export class AuthDropPosters {
  #items: AuthPoster[] = [];
  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    try {
      if (existsSync(file)) {
        const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
        if (Array.isArray(raw))
          this.#items = raw.filter(
            (x): x is AuthPoster => !!x && typeof x === "object" && typeof (x as AuthPoster).messageId === "string" && typeof (x as AuthPoster).at === "number",
          );
      }
    } catch {
      this.#items = [];
    }
    this.#prune();
  }

  get items(): readonly AuthPoster[] {
    return this.#items;
  }

  /** Remember the poster of each message id (no job named = Chief); returns how many were stored. */
  record(messageIds: readonly (string | undefined)[], who: { pane?: unknown; card?: unknown; machine?: unknown }): number {
    const p = posterOf(who);
    const ids = messageIds.filter((id): id is string => typeof id === "string" && SNOWFLAKE_RE.test(id));
    if (!ids.length) return 0;
    const at = this.now();
    this.#items = this.#items.filter((x) => !ids.includes(x.messageId));
    for (const messageId of ids) this.#items.push({ messageId, ...p, at });
    this.#prune();
    this.#save();
    return ids.length;
  }

  pick(replyRef: string | undefined): PosterPick | null {
    this.#prune();
    return pickPoster(this.#items, replyRef, this.now());
  }

  #prune(): void {
    const now = this.now();
    this.#items = this.#items.filter((x) => now - x.at <= POSTER_TTL_MS).slice(-MAX_POSTERS);
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(this.#items));
      renameSync(tmp, this.file);
    } catch {
      // A lost record only means the next reply goes to Chief.
    }
  }
}
