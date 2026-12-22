/**
 * FIRSTMATE clean channel (owner 2026-11-14, card fm-clean-channel; design docs/designs/fm-clean-channel.md).
 *
 * FIRSTMATE keeps the Master queue, open menus, 🔔 alerts and anything with unknown state. Tracked owner messages,
 * FIRSTMATE's quick answers and "🧭 → stack" notes are copied first, then deleted. Only ids recorded here at post
 * time (the allowlist) can ever be deleted. Every state change is written to an append-only JSONL ledger BEFORE the
 * Discord delete (write-ahead); a ledger write error stops the delete.
 */
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync, renameSync, chmodSync } from "node:fs";
import { dirname } from "node:path";

import { privateText, routeNote, type RouteDecision, type StackDef } from "../router/router.ts";
import { ROUTED_LABEL_MAX, routedFallbackTitle, safeLabel } from "../router/routedsummary.ts";
export type Kind = "owner-routed" | "owner-local" | "quick-answer" | "route-note" | "followup-note" | "system-note";
export type State = "tracked" | "held" | "pending" | "deleted" | "reroute-pending" | "rerouted";
export type Hold = "voice" | "menu-open" | "job-active" | "copy-incomplete" | "cards-pending" | "not-due" | "not-received" | "disabled";
export type Entry = {
  v: 1;
  id: string;
  kind: Kind;
  state: State;
  channelId: string;
  at: number;
  /** owner-local + its quick-answer / followup-note parts share the owner message id. */
  pairId?: string;
  /** Extra message ids deleted together with this one (voice transcript parts). */
  partIds?: string[];
  stack?: string;
  /** owner-routed, and owner-local prompts that started work (card mq-routed-list-gaps): the owner's first text line
   *  (≤300 chars), for the Master queue "📨 Routed:" rows (owner 2026-11-14). Never shown on the deleted page. */
  title?: string;
  /** owner-routed / titled owner-local: cached 3-6 word Haiku summary for the row (card routed-rows-short). */
  summary?: string;
  copyUrl?: string;
  copyId?: string;
  copyOk?: boolean;
  /** owner-routed: the FIRSTMATE "🧭 → stack" indicator message id that replied to this owner message. */
  noteId?: string;
  /** owner-routed: all part message ids of a multi-part copy in the stack thread (kept separate from FIRSTMATE partIds). */
  copyPartIds?: string[];
  replyTo?: string;
  jobId?: number;
  jobState?: "queued" | "running" | "done" | "failed" | "stopped";
  dueAt?: number;
  held?: string;
  deletedAt?: number;
  error?: string;
  /** Failed archive attempts (held after ARCHIVE_TRIES). */
  tries?: number;
};
export const ARCHIVE_TRIES = 3;

/** The ledger: one JSON Entry snapshot per line; replay keeps the last line per id. */
export class Ledger {
  readonly entries = new Map<string, Entry>();
  constructor(readonly file: string) {
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Entry;
        if (e && e.v === 1 && typeof e.id === "string") this.entries.set(e.id, e);
      } catch {} // a torn last line (crash mid-write) is skipped; earlier lines stay valid
    }
  }
  /** Append + fsync. Throws on any write error (the caller must then not delete). */
  put(e: Entry): Entry {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = openSync(this.file, "a", 0o600);
    try {
      appendFileSync(fd, `${JSON.stringify(e)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.entries.set(e.id, e);
    return e;
  }
  get(id: string): Entry | undefined {
    return this.entries.get(id);
  }
  all(): Entry[] {
    return [...this.entries.values()];
  }
}

export type World = {
  now: number;
  /** Owner in a live voice call (voicechat.ownerInCall || voicechat.active). */
  voice: boolean;
  /** true = an open ask menu belongs to these message ids; undefined = unknown (keep). */
  menuOpen: (ids: string[]) => boolean | undefined;
  /** The job of this entry (or the FIRSTMATE turn of this owner message) is queued, running or saved for restore. */
  jobActive: (e: Entry) => boolean;
};

const TERMINAL = new Set(["done", "failed", "stopped"]);

/** Pure: may this entry be deleted now? Holds keep it; unknown = keep. */
export function deletable(e: Entry, w: World, group: Entry[] = [e]): { ok: true } | { hold: Hold } {
  if (e.state !== "tracked" && e.state !== "pending") return { hold: "not-due" };
  if (w.voice) return { hold: "voice" };
  const ids = group.flatMap((g) => [g.id, ...(g.partIds ?? [])]);
  const menu = w.menuOpen(ids);
  if (menu !== false) return { hold: "menu-open" };
  switch (e.kind) {
    case "owner-routed":
      if (!e.copyOk || !e.copyUrl) return { hold: "copy-incomplete" };
      if (e.jobId === undefined && !e.jobState) return { hold: "not-received" };
      return { ok: true };
    case "route-note":
      return e.jobState && TERMINAL.has(e.jobState) ? { ok: true } : { hold: "not-due" };
    case "owner-local":
    case "quick-answer":
    case "followup-note":
    case "system-note": {
      // A pair goes together: every part due, no job of the pair still active.
      for (const g of group) {
        if (g.dueAt === undefined || g.dueAt > w.now) return { hold: "not-due" };
        if (w.jobActive(g)) return { hold: "job-active" };
      }
      return { ok: true };
    }
  }
}

/** Pure: does a card field hold a Discord link to this message id? */
export function linksMessage(value: unknown, id: string): boolean {
  return typeof value === "string" && new RegExp(`/${id}(?![0-9])`).test(value);
}

/** Lines starting with these prefixes do not count as a board change (no repost per route). */
export const LAST_ROUTED_PREFIX = "📨 **Routed:**";
export const ROUTED_ROW_PREFIX = "\u2003↳ ";

/** One line of owner text for a routed row: first line, no markdown that would break the masked link, ≤ max chars. */
export function routedTitle(text: string, max = ROUTED_LABEL_MAX): string {
  const one = (text.split("\n").find((l) => l.trim()) ?? "").replace(/[[\]()<>*_`~|\\]/g, "").replace(/\s+/g, " ").trim()
    .replace(/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D\u20E3\s]+/u, ""); // no emoji at the start of link text
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/** The routed rows the board shows (stack set; history-sweep rows have none) that still lack a title, newest first. */
export function routedNeedingTitle(entries: Entry[], n = 5): Entry[] {
  return entries.filter((e) => e.kind === "owner-routed" && e.stack && e.copyUrl && !e.title).sort((a, b) => b.at - a.at).slice(0, n);
}

/** Card mq-routed-list-gaps (owner 2026-11-29): a FIRSTMATE-kept owner prompt row shows this emoji in place of a stack's. */
export const LOCAL_ROW_EMOJI = "📋";
/** A reply shorter than this (trimmed characters) is a follow-up answer, not a new prompt: no Routed row. */
export const SHORT_REPLY_CHARS = 60;
/** Like the router (src/router.ts "short follow-up, no judge"): a message of at most this many words answers
 *  FIRSTMATE's last reply ("ok", "yes do it", "2"), so it is no new prompt either. */
export const FOLLOWUP_MAX_WORDS = 3;

/** New York HH:MM of a time, as on the routed fallback label. */
const nyHm = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/New_York" });

/**
 * Pure: the Routed-row title of an owner prompt kept in FIRSTMATE. "" = no row: a menu answer, a short follow-up
 * (≤ 3 words), a reply under 60 characters, or no text. Private text (router.ts privateText: money, sizes, account
 * data; `o.private` = the caller also found a trading keyword) gets the neutral `FIRSTMATE · HH:MM` title and
 * `private: true`: the owner's words are not stored and never go to the summarizer.
 */
export function localPromptTitle(text: string, o: { reply: boolean; menu: boolean; at: number; private?: boolean }): { title: string; private: boolean } {
  const none = { title: "", private: false };
  const t = text.trim();
  if (o.menu || !t) return none;
  if (t.split(/\s+/).length <= FOLLOWUP_MAX_WORDS) return none;
  if (o.reply && t.length < SHORT_REPLY_CHARS) return none;
  if (o.private || privateText(t)) return { title: routedFallback({ at: o.at }), private: true };
  return { title: routedTitle(t, 300), private: false };
}

/** Pure: may this ledger entry be a Routed row? Routed copies with a stack, and FIRSTMATE-kept prompts with a title. */
export function routedRowShown(e: Entry): boolean {
  if (e.kind === "owner-routed") return !!(e.copyUrl && e.stack);
  return e.kind === "owner-local" && !!e.title;
}

/** Fallback link text when no owner text is known: `<stack> thread · HH:MM` (New York time of the route). */
export function routedFallback(e: { stack?: string; at: number }): string {
  // A FIRSTMATE-kept prompt has no stack (card mq-routed-list-gaps).
  return e.stack ? `${e.stack} thread · ${nyHm(e.at)}` : `FIRSTMATE · ${nyHm(e.at)}`;
}

/** Pure: the Master queue block (G11). Newest last 5 routed copies. Owner 2026-11-14 (msgs 1450000000780140544,
 *  1450000000784334848): a vertical list like the Running section, one row per routed message:
 *  `↳ 💬 [short owner text](<copy>)`; no stack word; the emoji stays outside the link text.
 *  Card mq-routed-list-gaps (owner 2026-11-29): owner prompts kept in FIRSTMATE that started work are rows too
 *  (`↳ 📋 [text](<owner message>)`); `linkOf` gives their link (default: the copy). */
export function lastRoutedLine(
  entries: Entry[],
  n = 5,
  emojiOf: (stack: string) => string | undefined = () => undefined,
  isFinished: (e: Entry) => boolean = () => false,
  linkOf: (e: Entry) => string | undefined = (e) => e.copyUrl,
): string {
  // Owner 2026-11-14 (msg 1450000000796917760, card routed-drop-finished): drop rows whose work is finished; refill from older open rows.
  const routed = entries
    .filter((e) => routedRowShown(e) && linkOf(e))
    .sort((a, b) => b.at - a.at)
    .filter((e) => !isFinished(e))
    .slice(0, n);
  if (!routed.length) return "";
  const rows = routed.map((e) => {
    const emoji = e.kind === "owner-local" ? LOCAL_ROW_EMOJI : emojiOf(e.stack!);
    const label = (e.summary && safeLabel(e.summary, ROUTED_LABEL_MAX)) || (e.title && routedFallbackTitle(e.title)) || routedFallback(e);
    return `${ROUTED_ROW_PREFIX}${emoji ? `${emoji} ` : ""}[${label}](<${linkOf(e)}>)`;
  });
  return [LAST_ROUTED_PREFIX, ...rows].join("\n");
}

/** Pure: is a routed row's work finished? Finished = its copy's channel was deleted, or ≥1 card links the copy (or the
 *  owner message) in src/q and every such card is done. No linked card or unreadable cards (null) = unknown = keep. */
export function routedFinished(
  e: Pick<Entry, "id" | "copyId" | "copyUrl">,
  cards: { id: string; s?: string; src?: unknown; q?: unknown }[] | null,
  deletedChannels: ReadonlySet<string> = new Set(),
): boolean {
  const ch = /\/channels\/\d+\/(\d+)\/\d+/.exec(e.copyUrl ?? "")?.[1];
  if (ch && deletedChannels.has(ch)) return true;
  if (!cards) return false;
  const ids = [e.copyId, e.id].filter((x): x is string => !!x);
  const linked = cards.filter((c) => ids.some((id) => linksMessage(c.src, id) || linksMessage(c.q, id)));
  return linked.length > 0 && linked.every((c) => c.s === "done");
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** Pure: the 🗂️ deleted-messages page (G10). Time, kind, stack, copy link only; never message text.
 *  The one-time history sweep (held "history-sweep", ~3,200 rows) has its own page, history-sweep.html, so its rows
 *  do not push the live cleaner's rows past the 2,000-row cap. */
export function renderDeletedPage(entries: Entry[], now = Date.now()): string {
  const rows = entries
    .filter((e) => e.state === "deleted" && e.held !== "history-sweep")
    .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
    .slice(0, 2000)
    .map((e) => {
      const t = new Date(e.deletedAt ?? e.at).toISOString().replace("T", " ").slice(0, 16);
      const link = e.copyUrl && /^https:\/\//.test(e.copyUrl) ? `<a href="${esc(e.copyUrl)}">copy</a>` : "—";
      return `<tr><td>${esc(t)}Z</td><td>${esc(e.kind)}</td><td>${esc(e.stack ?? "")}</td><td>${link}</td><td>${esc(e.id)}</td></tr>`;
    });
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>🗂️ FIRSTMATE deleted messages</title>
<style>body{background:#111418;color:#c9d1d9;font:15px system-ui,sans-serif;margin:12px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #30363d;padding:6px;text-align:left}a{color:#58a6ff}</style></head>
<body><h1>🗂️ FIRSTMATE deleted messages</h1><p>Updated ${esc(new Date(now).toISOString().slice(0, 16))}Z · ${rows.length} rows · links only, no message text.</p>
<p>Old messages removed by the one-time cleanup on 2026-11-14: <a href="history-sweep.html">history sweep list</a>.</p>
<table><tr><th>Deleted (UTC)</th><th>Kind</th><th>Stack</th><th>Copy</th><th>Message id</th></tr>${rows.join("")}</table></body></html>`;
}

export type CardRef = { id: string; field: "src" | "q" };

export type CleanerDeps = {
  ledger: Ledger;
  enabled: () => boolean;
  now?: () => number;
  world: () => Omit<World, "now">;
  /** Cards whose src/q links this message id. null = the cards could not be read (unknown = keep). */
  cardsLinking: (messageId: string) => CardRef[] | null;
  setCard: (card: CardRef, url: string) => Promise<boolean>;
  /** Delete one message. "gone" = already deleted (10008). */
  deleteMessage: (channelId: string, id: string) => Promise<"ok" | "gone" | "error">;
  /** Copy an owner-local pair (owner message + answers, in order) to the 📁 archive thread. null = failed (keep). */
  archive: (group: Entry[]) => Promise<{ copyUrl: string; copyId: string } | null>;
  alert: (text: string) => void;
  log: (text: string) => void;
  /** Called after a sweep that deleted something (🗂️ page, board line). */
  changed?: () => void;
};

/** The sweeper. One delete at a time; every step written to the ledger first. */
export class FmCleaner {
  private running = false;
  private alerted = new Set<string>();
  constructor(readonly d: CleanerDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }
  private put(e: Entry): boolean {
    try {
      this.d.ledger.put(e);
      return true;
    } catch (err) {
      this.d.log(`fm-clean: ledger write failed id=${e.id}: ${(err as Error).message}`);
      this.alertOnce("ledger", `🔔 FIRSTMATE clean-up stopped: the ledger could not be written (${(err as Error).message}). Nothing is deleted until it works.`);
      return false;
    }
  }
  private alertOnce(key: string, text: string): void {
    if (this.alerted.has(key)) return;
    this.alerted.add(key);
    this.d.alert(text);
  }

  /** Record a message at post time (the allowlist). Existing entries keep their state. */
  track(e: Omit<Entry, "v" | "state" | "at"> & { at?: number; state?: State }): boolean {
    const old = this.d.ledger.get(e.id);
    if (old && old.state !== "tracked" && old.state !== "held") return true;
    return this.put({ ...old, ...e, v: 1, state: e.state ?? old?.state ?? "tracked", at: e.at ?? old?.at ?? this.now() } as Entry);
  }
  update(id: string, patch: Partial<Entry>): boolean {
    const e = this.d.ledger.get(id);
    return e ? this.put({ ...e, ...patch }) : false;
  }
  /** The queue job that runs a routed copy (received). */
  setJob(copyId: string, jobId: number): void {
    // A newer job for the same message (restored after a restart, re-queued) supersedes the old id.
    for (const e of this.d.ledger.all()) if ((e.copyId === copyId || e.id === copyId) && e.jobId !== jobId && e.state !== "deleted") this.update(e.id, { jobId, jobState: "queued" });
  }
  jobSettled(jobId: number, state: "done" | "failed" | "stopped"): void {
    for (const e of this.d.ledger.all()) if (e.jobId === jobId && e.state !== "deleted") this.update(e.id, { jobState: state });
  }
  /** Mark an owner-local pair due now (✅ follow-up started). */
  dueNow(pairId: string): void {
    const t = this.now();
    for (const e of this.pair(pairId)) if (e.state === "tracked") this.update(e.id, { dueAt: t });
  }
  pair(pairId: string): Entry[] {
    return this.d.ledger.all().filter((e) => e.pairId === pairId || e.id === pairId).sort((a, b) => a.at - b.at);
  }
  /** Archive an owner-local pair now (✅ follow-up start) so the follow-up can link the copy. */
  async archivePair(pairId: string): Promise<string | undefined> {
    const group = this.pair(pairId).filter((g) => g.state === "tracked" || g.state === "pending");
    const missing = group.filter((g) => !g.copyOk || !g.copyUrl);
    if (!missing.length) return group[0]?.copyUrl;
    const copy = await this.d.archive(missing).catch(() => null);
    if (!copy) return undefined;
    for (const g of missing) this.update(g.id, { copyUrl: copy.copyUrl, copyId: copy.copyId, copyOk: true });
    return group.find((g) => g.copyUrl)?.copyUrl ?? copy.copyUrl;
  }
  /** Deleted (or tracked) id → canonical copy and stack, plus the original reply target. */
  resolve(id: string): { copyUrl?: string; copyId?: string; stack?: string; replyTo?: string; deleted: boolean } | undefined {
    const e = this.d.ledger.get(id) ?? this.d.ledger.all().find((x) => x.partIds?.includes(id));
    return e ? { copyUrl: e.copyUrl, copyId: e.copyId, stack: e.stack, replyTo: e.replyTo, deleted: e.state === "deleted" } : undefined;
  }
  /** Find the non-deleted FIRSTMATE "🧭 → stack" route-note entry for a routed owner message (by noteId or copyId). */
  routeNoteFor(ownerId: string, copyId?: string): Entry | undefined {
    const owner = this.d.ledger.get(ownerId);
    if (owner?.noteId) {
      const byId = this.d.ledger.get(owner.noteId);
      if (byId && byId.kind === "route-note" && byId.state !== "deleted") return byId;
    }
    const cid = copyId ?? owner?.copyId;
    if (!cid) return undefined;
    return this.d.ledger.all().find((x) => x.kind === "route-note" && x.copyId === cid && x.state !== "deleted");
  }
  /**
   * Update both the owner-routed entry and its FIRSTMATE route-note entry when a routed item moves to another stack.
   * Clears stale jobId/jobState so the new job's setJob/jobSettled lifecycle binds cleanly to both entries.
   */
  rerouteEntry(
    ownerId: string,
    opts: { state: State; stack: string; copyId: string; copyUrl: string; copyOk: boolean; noteId?: string; oldCopyId?: string; copyPartIds?: string[] },
  ): { noteId?: string } {
    const owner = this.d.ledger.get(ownerId);
    const noteEntry = this.routeNoteFor(ownerId, opts.oldCopyId);
    const rawNoteId = opts.noteId ?? noteEntry?.id ?? owner?.noteId;
    const resolvedNoteId = rawNoteId && rawNoteId !== ownerId ? rawNoteId : undefined;
    this.update(ownerId, {
      state: opts.state,
      stack: opts.stack,
      copyUrl: opts.copyUrl,
      copyId: opts.copyId,
      copyOk: opts.copyOk,
      ...(resolvedNoteId ? { noteId: resolvedNoteId } : {}),
      copyPartIds: opts.copyPartIds?.length ? opts.copyPartIds : undefined,
      jobId: undefined,
      jobState: undefined,
    });
    if (noteEntry && noteEntry.id !== ownerId) {
      this.update(noteEntry.id, {
        stack: opts.stack,
        copyUrl: opts.copyUrl,
        copyId: opts.copyId,
        jobId: undefined,
        jobState: undefined,
      });
    } else if (resolvedNoteId && owner) {
      const existing = this.d.ledger.get(resolvedNoteId);
      if (existing && existing.state !== "deleted") {
        if (existing.kind === "route-note" || existing.kind === "system-note") {
          this.update(resolvedNoteId, {
            kind: "route-note",
            stack: opts.stack,
            copyUrl: opts.copyUrl,
            copyId: opts.copyId,
            pairId: undefined,
            dueAt: undefined,
            jobId: undefined,
            jobState: undefined,
          });
        }
      } else if (!existing) {
        this.track({
          id: resolvedNoteId,
          kind: "route-note",
          channelId: owner.channelId,
          stack: opts.stack,
          copyId: opts.copyId,
          copyUrl: opts.copyUrl,
        });
      }
    }
    return { noteId: resolvedNoteId };
  }
  lastRoutedLine(emojiOf?: (stack: string) => string | undefined, isFinished?: (e: Entry) => boolean, linkOf?: (e: Entry) => string | undefined): string {
    return lastRoutedLine(this.d.ledger.all(), 5, emojiOf, isFinished, linkOf);
  }

  /** Move every card src/q off this id; read back. false = a card still links it (retry next sweep). */
  private async relink(e: Entry): Promise<boolean> {
    const before = this.d.cardsLinking(e.id);
    if (before === null) return false;
    if (!e.copyUrl) return before.length === 0;
    for (const c of before) {
      const ok = await this.d.setCard(c, e.copyUrl).catch(() => false);
      this.d.log(`fm-clean: relink card=${c.id} ${c.field} ${e.id} -> ${e.copyUrl} ${ok ? "ok" : "failed"}`);
    }
    const after = this.d.cardsLinking(e.id);
    return after !== null && after.length === 0;
  }

  private async deleteOne(id0: string): Promise<boolean> {
    // Read the entry again: a reroute or job update may have changed it while earlier steps awaited.
    const cur = this.d.ledger.get(id0);
    if (!cur || (cur.state !== "tracked" && cur.state !== "pending")) return false;
    if (!this.put({ ...cur, state: "pending" })) return false;
    const e = this.d.ledger.get(id0)!;
    if (!(await this.relink(e))) {
      this.d.log(`fm-clean: hold cards-pending id=${e.id}`);
      return false;
    }
    for (const id of [e.id, ...(e.partIds ?? [])]) {
      if (this.d.world().voice) return false; // a call started mid-sweep: stop before the delete
      if (this.d.ledger.get(id0)?.state !== "pending") return false;
      const r = await this.d.deleteMessage(e.channelId, id);
      if (r === "error") {
        this.d.log(`fm-clean: delete failed id=${id}; retry next sweep`);
        return false;
      }
    }
    this.put({ ...this.d.ledger.get(e.id)!, state: "deleted", deletedAt: this.now() });
    this.d.log(`fm-clean: deleted kind=${e.kind} id=${e.id} copy=${e.copyUrl ?? "-"}`);
    return true;
  }

  /** One pass. Returns the number of deleted entries. Safe to call often; never runs twice at once. */
  async sweep(): Promise<number> {
    if (this.running || !this.d.enabled()) return 0;
    this.running = true;
    let n = 0;
    try {
      const done = new Set<string>();
      for (const e0 of this.d.ledger.all().sort((a, b) => a.at - b.at)) {
        const e = this.d.ledger.get(e0.id)!;
        if (done.has(e.id) || (e.state !== "tracked" && e.state !== "pending")) continue;
        const w: World = { ...this.d.world(), now: this.now() }; // fresh per entry (voice, menus, jobs)
        const local = e.kind === "owner-local" || e.kind === "quick-answer" || e.kind === "followup-note" || e.kind === "system-note";
        const group = local ? this.pair(e.pairId ?? e.id).filter((g) => g.state === "tracked" || g.state === "pending") : [e];
        for (const g of group) done.add(g.id);
        const verdict = deletable(e, w, group);
        if (!("ok" in verdict)) continue;
        if (local) {
          // Archive every pair member that has no verified copy yet (📁 FIRSTMATE archive thread), then delete.
          const missing = group.filter((g) => !g.copyOk || !g.copyUrl);
          if (missing.length) {
            const copy = await this.d.archive(missing).catch(() => null);
            if (!copy) {
              // Retry a few sweeps (Discord outage), then keep for good: one grouped alert.
              const tries = (e.tries ?? 0) + 1;
              if (tries < ARCHIVE_TRIES) {
                this.update(e.id, { tries });
                this.d.log(`fm-clean: archive failed pair=${e.pairId ?? e.id} (try ${tries}); retry next sweep`);
                continue;
              }
              for (const g of group) this.update(g.id, { state: "held", held: "archive-failed" });
              this.d.log(`fm-clean: archive failed pair=${e.pairId ?? e.id}; held`);
              this.alertOnce("archive", `🔔 A FIRSTMATE message could not be archived completely, so it stays here (id ${e.pairId ?? e.id}; later ones are logged only).`);
              continue;
            }
            for (const g of missing) if (!this.update(g.id, { copyUrl: copy.copyUrl, copyId: copy.copyId, copyOk: true })) return n;
          }
          for (const g of group) if (await this.deleteOne(g.id)) n++;
        } else if (await this.deleteOne(e.id)) n++;
      }
    } finally {
      this.running = false;
    }
    if (n) this.d.changed?.();
    return n;
  }
}

/** Write the 🗂️ page atomically. */
export function writeDeletedPage(file: string, entries: Entry[]): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, renderDeletedPage(entries));
  renameSync(`${file}.tmp`, file);
  try {
    chmodSync(file, 0o644);
  } catch {}
}
export interface OldCopyReply {
  bot?: boolean;
  replyTo?: string;
  delete: () => Promise<unknown>;
}

export interface OldCopyChannel {
  fetchMessage: (messageId: string) => Promise<{ delete: () => Promise<unknown> } | null>;
  fetchAfter?: (messageId: string) => Promise<OldCopyReply[]>;
}

export interface OldCopyRemover {
  fetchChannel: (channelId: string) => Promise<OldCopyChannel | null>;
}

/**
 * Delete the old stack-thread copy and any bot replies referencing it (e.g. "🛑 Stopped.")
 * after a routed message moves to another stack.
 * Best-effort (non-fatal if already deleted or missing); never deletes anything in FIRSTMATE.
 */
export async function deleteOldStackCopy(
  oldCopyUrl: string | undefined,
  firstmateChannelId: string | undefined,
  remover: OldCopyRemover,
): Promise<boolean> {
  if (!oldCopyUrl) return false;
  const parts = oldCopyUrl.split("/").filter(Boolean);
  if (parts.length < 2) return false;
  const [chId, msgId] = parts.slice(-2);
  if (!chId || !msgId || (firstmateChannelId && chId === firstmateChannelId)) return false;
  let ch: OldCopyChannel | null = null;
  try {
    ch = await remover.fetchChannel(chId);
  } catch {
    return false;
  }
  if (!ch) return false;
  let deleted = false;
  try {
    const old = await ch.fetchMessage(msgId);
    if (old) {
      await old.delete();
      deleted = true;
    }
  } catch {}
  if (ch.fetchAfter) {
    try {
      const after = await ch.fetchAfter(msgId);
      for (const m of after) {
        if (m.bot && m.replyTo === msgId) {
          try {
            await m.delete();
            deleted = true;
          } catch {}
        }
      }
    } catch {}
  }
  return deleted;
}

export type ReconcileNoteMessage = {
  id: string;
  authorId?: string;
  replyTo?: string;
  edit: (opts: { content: string }) => Promise<unknown>;
};

export type ReconcileResult = {
  checked: number;
  repaired: number;
  skipped: number;
  failed: number;
};

/**
 * Pure: return non-deleted FIRSTMATE route-note entries whose copyId does not match any
 * owner-routed entry's copyId (including deleted non-rerouted owners, which never need repair),
 * ordered newest first.
 */
export function staleRouteNotes(entries: readonly Entry[]): Entry[] {
  const ownerCopyIds = new Set<string>();
  for (const e of entries) {
    if (e.kind === "owner-routed" && e.copyId) {
      ownerCopyIds.add(e.copyId);
    }
  }
  return entries
    .filter((e) => e.kind === "route-note" && e.state !== "deleted" && (!e.copyId || !ownerCopyIds.has(e.copyId)))
    .sort((a, b) => b.at - a.at);
}

/**
 * Idempotent startup reconciliation for historical rerouted FIRSTMATE indicator notes:
 * finds stale route-notes whose copyId no longer matches an active owner-routed entry, fetches the
 * Discord indicator message to resolve its parent owner message id, edits the indicator in place,
 * remaps reply-inherit tracking, and updates both ledger entries so subsequent startups see zero
 * stale notes. Bounded and best-effort; never throws.
 */
export async function reconcileStaleRouteNotes(opts: {
  cleaner: FmCleaner;
  stackRouter: {
    stack: (name: string) => StackDef | undefined;
    editNote: (note: { id: string; edit: (opts: { content: string }) => Promise<unknown> }, content: string) => Promise<boolean>;
    remember: (ids: (string | null | undefined)[], stack: string) => void;
  };
  fetchMessage: (channelId: string, messageId: string) => Promise<ReconcileNoteMessage | null>;
  botUserId?: string;
  limit?: number;
  log?: (msg: string) => void;
}): Promise<ReconcileResult> {
  const limit = Math.max(0, opts.limit ?? 50);
  const candidates = staleRouteNotes(opts.cleaner.d.ledger.all()).slice(0, limit);
  const res: ReconcileResult = { checked: candidates.length, repaired: 0, skipped: 0, failed: 0 };
  for (const n of candidates) {
    const m = await Promise.resolve().then(() => opts.fetchMessage(n.channelId, n.id)).catch(() => null);
    if (!m) {
      res.skipped++;
      continue;
    }
    if (opts.botUserId && m.authorId !== opts.botUserId) {
      res.skipped++;
      continue;
    }
    const ownerId = m.replyTo;
    if (!ownerId || ownerId === n.id) {
      res.skipped++;
      continue;
    }
    const curNote = opts.cleaner.d.ledger.get(n.id);
    const owner = opts.cleaner.d.ledger.get(ownerId);
    if (
      !curNote ||
      curNote.kind !== "route-note" ||
      curNote.state === "deleted" ||
      !owner ||
      owner.kind !== "owner-routed" ||
      owner.state === "deleted" ||
      owner.state === "reroute-pending" ||
      !owner.stack ||
      !owner.copyId ||
      !owner.copyUrl ||
      (owner.stack === curNote.stack && owner.copyId === curNote.copyId)
    ) {
      res.skipped++;
      continue;
    }
    if (owner.noteId && owner.noteId !== n.id) {
      const otherNote = opts.cleaner.d.ledger.get(owner.noteId);
      if (otherNote && otherNote.kind === "route-note" && otherNote.state !== "deleted" && otherNote.copyId === owner.copyId) {
        res.skipped++;
        continue;
      }
    }
    const target = opts.stackRouter.stack(owner.stack);
    if (!target) {
      opts.log?.(`fm-clean: reconcile skip note=${n.id} owner=${ownerId} unknown stack=${owner.stack}`);
      res.skipped++;
      continue;
    }
    const from = curNote.stack && curNote.stack !== target.name ? curNote.stack : undefined;
    const decision: RouteDecision = {
      stack: target.name,
      by: "forced",
      confidence: 1,
      detail: from ? `moved from ${from}` : "moved",
    };
    const content = routeNote(target, decision, owner.jobState ?? "done", owner.copyUrl, "open the routed message");
    const edited = await opts.stackRouter.editNote(m, content);
    if (!edited) {
      opts.log?.(`fm-clean: reconcile edit failed note=${n.id} owner=${ownerId} stack=${target.name}`);
      res.failed++;
      continue;
    }
    // Re-read after awaiting Discord edit so concurrent live reroute, delete, or restoreQueue job updates are never clobbered.
    const latestNote = opts.cleaner.d.ledger.get(n.id);
    const latestOwner = opts.cleaner.d.ledger.get(ownerId);
    if (
      !latestNote ||
      latestNote.kind !== "route-note" ||
      latestNote.state === "deleted" ||
      !latestOwner ||
      latestOwner.kind !== "owner-routed" ||
      latestOwner.state === "deleted" ||
      latestOwner.state === "reroute-pending" ||
      !latestOwner.copyUrl ||
      latestOwner.copyId !== owner.copyId ||
      latestOwner.stack !== owner.stack
    ) {
      res.skipped++;
      continue;
    }
    if (latestOwner.noteId && latestOwner.noteId !== n.id) {
      const otherNote = opts.cleaner.d.ledger.get(latestOwner.noteId);
      if (otherNote && otherNote.kind === "route-note" && otherNote.state !== "deleted" && otherNote.copyId === latestOwner.copyId) {
        res.skipped++;
        continue;
      }
    }
    let commitOwner = latestOwner;
    if (latestOwner.jobState !== owner.jobState || latestOwner.copyUrl !== owner.copyUrl) {
      const refreshedContent = routeNote(target, decision, latestOwner.jobState ?? "done", latestOwner.copyUrl, "open the routed message");
      const refreshed = await opts.stackRouter.editNote(m, refreshedContent);
      if (!refreshed) {
        opts.log?.(`fm-clean: reconcile refresh edit failed note=${n.id} owner=${ownerId} stack=${target.name}`);
        res.failed++;
        continue;
      }
      const postNote = opts.cleaner.d.ledger.get(n.id);
      const postOwner = opts.cleaner.d.ledger.get(ownerId);
      if (
        !postNote ||
        postNote.kind !== "route-note" ||
        postNote.state === "deleted" ||
        !postOwner ||
        postOwner.kind !== "owner-routed" ||
        postOwner.state === "deleted" ||
        postOwner.state === "reroute-pending" ||
        !postOwner.copyUrl ||
        postOwner.copyId !== owner.copyId ||
        postOwner.stack !== owner.stack
      ) {
        res.skipped++;
        continue;
      }
      commitOwner = postOwner;
    }
    opts.stackRouter.remember([ownerId, n.id, curNote.copyId, commitOwner.copyId, ...(commitOwner.copyPartIds ?? [])], target.name);
    if (commitOwner.noteId !== n.id) {
      opts.cleaner.update(ownerId, { noteId: n.id });
    }
    const noteSaved = opts.cleaner.update(n.id, {
      stack: commitOwner.stack,
      copyId: commitOwner.copyId,
      copyUrl: commitOwner.copyUrl,
      jobId: commitOwner.jobId,
      jobState: commitOwner.jobState,
    });
    if (!noteSaved) {
      res.failed++;
      continue;
    }
    res.repaired++;
    opts.log?.(`fm-clean: reconciled route-note=${n.id} owner=${ownerId} ${curNote.stack ?? "-"} -> ${target.name} copy=${commitOwner.copyId}`);
  }
  return res;
}
