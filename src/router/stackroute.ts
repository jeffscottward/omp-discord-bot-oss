/**
 * Discord side of the Chief router (src/router.ts): stack threads, routed message ids, router notes.
 *
 * Each stack gets ONE persistent thread under the Chief channel. The bridge's run registries
 * (src/omp.ts `active`/`heartbeats`, ❌ Stop, 🩺 Check) are keyed by channel/thread id, so giving every
 * stack its own thread keeps parallel stack runs apart without changing that lifecycle code.
 */
import { emojiKey } from "./stackemoji.ts";
import { channelMention } from "../format/mention.ts";
import { cardForPane } from "../jobs/runfeed.ts";
import type { FinalJobState, JobState } from "../jobs/jobstate.ts";
import { systemNoteKind } from "../channels/mcsystem.ts";
import { ChannelType, MessageFlags, type Message, type TextChannel, type ThreadChannel } from "discord.js";
import { archiveMinutes } from "../channels/threadfollow.ts";
import { join } from "node:path";
import { readCards } from "../board/masterqueue.ts";
import {
  cardIdsMentionedInText,
  cardRoutesFor,
  GENERAL,
  keywordScores,
  mergeStacks,
  loadRouterState,
  routeMessage,
  routeNote,
  saveRouterState,
  StackTracker,
  type CardRouteInfo,
  type Judge,
  type RouteContext,
  type RouteDecision,
  type RouterConfig,
  type RouterState,
  type StackDef,
} from "./router.ts";
import { type ReplyTarget, replyReportStack, type ReportPost, reportStack } from "./reportstack.ts";
import { catalogMtime, parseCatalog, readCatalogEntries } from "./stackcatalog.ts";

const QUIET = { flags: MessageFlags.SuppressNotifications as const, allowedMentions: { parse: [] as [] } };

export const stackSessionKey = (name: string) => `stack-${name}`;

export type NoteMessage = { id: string; edit: (opts: { content: string }) => Promise<unknown> };
export type Routed = { decision: RouteDecision; note?: NoteMessage; sourceUrl: string; copyUrl?: string };

export interface RouteNoteCandidate extends NoteMessage {
  content: string;
  authorId?: string;
  replyTo?: string;
}

export interface RouteNoteLookup {
  inMemory?: NoteMessage;
  noteId?: string;
  ownerId: string;
  botUserId?: string;
  fetchMessage: (id: string) => Promise<NoteMessage | null>;
  fetchAfter?: (ownerId: string) => Promise<RouteNoteCandidate[]>;
}

/**
 * Resolve the Chief indicator message ("🧭 → stack: ..." or "→ <emoji> <stack> · existing job ...")
 * for a routed owner message: prefers live in-memory ref, then ledger noteId fetch, then a bounded
 * fallback scan after the owner message (for historical routes lacking a route-note ledger row).
 */
export async function findRouteNote(opts: RouteNoteLookup): Promise<{ note?: NoteMessage; noteId?: string }> {
  if (opts.inMemory) return { note: opts.inMemory, noteId: opts.inMemory.id };
  if (opts.noteId) {
    const fetched = await opts.fetchMessage(opts.noteId).catch(() => null);
    return { note: fetched ?? undefined, noteId: opts.noteId };
  }
  if (!opts.fetchAfter) return {};
  const after = await opts.fetchAfter(opts.ownerId).catch(() => []);
  const found = after.find((m) => {
    if (opts.botUserId && m.authorId !== opts.botUserId) return false;
    if (m.replyTo !== opts.ownerId) return false;
    const kind = systemNoteKind(m.content);
    return kind === "route-note" || kind === "job-pick";
  });
  return found ? { note: found, noteId: found.id } : {};
}

/** Link to one message in a channel or thread (owner 2026-11-02: "→ stack" links open the routed copy itself). */
export function messageLink(guildId: string, channelId: string, messageId?: string): string {
  return `https://discord.com/channels/${guildId}/${channelId}${messageId ? `/${messageId}` : ""}`;
}

/** A stack thread's name with the stack's current emoji: replaces the leading emoji, keeps the rest. */
export function stackThreadName(current: string, s: { name: string; emoji: string }): string {
  const tail = ` ${s.name} stack`;
  const at = current.indexOf(tail);
  const rest = at >= 0 ? current.slice(at) : tail;
  return `${s.emoji}${rest}`.slice(0, 100);
}

/** Discord API codes that mean a saved stack thread can no longer be used: Unknown Channel, Missing Access. */
const THREAD_GONE = new Set([10003, 50001]);

export class StackRouter {
  readonly tracker: StackTracker;
  private readonly st: RouterState;
  private readonly creating = new Map<string, Promise<ThreadChannel>>();
  /** Copy message id in a stack thread → the decision and the Chief note to edit. In memory only. */
  private readonly routed = new Map<string, Routed>();
  /** Copy message ids whose noteState edits are suppressed while their queued job is cancelled for a reroute. */
  private readonly suppressedNotes = new Set<string>();
  /** Per-note-id latest-wins serialization so concurrent edits to the same indicator never land out of order. */
  private readonly noteEditSeq = new Map<string, number>();
  private readonly noteEditChain = new Map<string, Promise<unknown>>();

  constructor(
    readonly cfg: RouterConfig,
    private readonly opts: {
      stateFile: string;
      statusFile: string;
      itemsFile: string;
      guildId: string;
      judge?: Judge;
      log: (s: string) => void;
      /** The stack catalog (src/stackcatalog.ts): re-read by refresh() when it changes. */
      catalogFile?: string;
      /** Legacy config.json `router.stacks`, merged under the catalog. */
      legacyStacks?: Partial<StackDef>[];
      /**
       * Card ux-stable-threads-links: the 📋 Master queue shows a running, queued or blocked card job for this stack
       * (src/threadfollow.ts activeStacks). Such a thread is never archived and gets the 1-week auto-archive.
       */
      busy?: (stack: string) => boolean;
      /** Called after a stack thread is newly created or unarchived (e.g. to attach the sticky Channel Guide). */
      onThreadReady?: (threadId: string) => void;
      /** Called when the stack catalog reloads after initial startup (new stacks/channels added). */
      onCatalogReload?: (stacks: readonly StackDef[]) => void;
    },
  ) {
    this.st = loadRouterState(opts.stateFile);
    this.tracker = new StackTracker(cfg, opts.statusFile);
    this.tracker.threads = this.st.threads;
    this.refresh();
  }

  private catalogAt = -1;
  /**
   * Owner 2026-10-28: re-read the stack catalog when its file changed (scripts/stack-add.ts or mc-spawn's
   * auto-create added a stack), so a new stack routes at once without a bot restart. Mutates cfg.stacks in place
   * (StackTracker and main share this cfg object). Returns true when the stacks were reloaded.
   */
  refresh(): boolean {
    const file = this.opts.catalogFile;
    if (!file) return false;
    const at = catalogMtime(file);
    if (at === this.catalogAt) return false;
    const hadLoaded = this.catalogAt !== -1;
    this.catalogAt = at;
    const before = this.cfg.stacks.length;
    let entries: Record<string, unknown>[];
    try {
      entries = readCatalogEntries(file);
    } catch (e) {
      // A broken hand-edit must not drop the routing to the code defaults: keep the stacks we have.
      this.opts.log(`router: stack catalog ${file} unreadable, keeping ${before} stacks: ${(e as Error).message}`);
      return false;
    }
    this.cfg.stacks = mergeStacks([...(this.opts.legacyStacks ?? []), ...parseCatalog(entries).stacks]);
    this.opts.log(`router: stack catalog loaded: ${this.cfg.stacks.length} stacks (was ${before})`);
    if (hadLoaded) this.opts.onCatalogReload?.(this.cfg.stacks);
    return true;
  }

  stack(name: string): StackDef | undefined {
    this.refresh();
    return this.cfg.stacks.find((s) => s.name === name);
  }
  stackByThread(threadId: string | null | undefined): StackDef | undefined {
    if (!threadId) return undefined;
    const name = Object.entries(this.st.threads).find(([, id]) => id === threadId)?.[0];
    return name ? this.stack(name) : undefined;
  }
  /** Stack of a mapped topic channel (its messages keep their own queue; the board tags them). */
  stackByChannel(channelId: string, parentId: string | null): StackDef | undefined {
    return this.cfg.stacks.find((s) => s.channelIds.includes(channelId) || (parentId !== null && s.channelIds.includes(parentId)));
  }
  /**
   * Owner 2026-11-03 (card stack-coverage): every job has a stack. Mapped channel first, then the best keyword
   * match on the channel name and message text, else the general Chief stack. Never undefined while a
   * general stack exists.
   */
  stackForJob(channelId: string, parentId: string | null, channelName = "", text = ""): StackDef | undefined {
    const mapped = this.stackByChannel(channelId, parentId);
    if (mapped) return mapped;
    // A clear winner only (no tie): a tie or no hit goes to the general stack (review finding, card stack-coverage).
    const clear = (t: string) => {
      const sc = keywordScores(t, this.cfg.stacks);
      return sc[0] && sc[0].score > (sc[1]?.score ?? 0) ? sc[0].stack : undefined;
    };
    const name = clear(channelName.replace(/[-_]+/g, " ")) ?? clear(text.slice(0, 2000));
    return (name && this.cfg.stacks.find((s) => s.name === name)) || this.cfg.stacks.find((s) => s.name === GENERAL);
  }
  /** First routed stack among these message ids (a reply's target, a menu's source message). */
  inherited(ids: (string | null | undefined)[]): string | undefined {
    for (const id of ids) if (id && this.st.msgs[id]) return this.st.msgs[id]!.stack;
    // Card mc-clean-channel: a deleted Chief message still routes through the clean-up ledger.
    for (const id of ids) {
      const r = id ? this.resolveDeleted?.(id) : undefined;
      if (r?.stack) return r.stack;
    }
    return undefined;
  }
  /** Card mc-clean-channel: deleted id → its copy and stack (set by main.ts from src/mcclean.ts). */
  resolveDeleted?: (id: string) => { stack?: string; copyId?: string } | undefined;
  remember(ids: (string | null | undefined)[], stack: string): void {
    const at = Date.now();
    for (const id of ids) {
      if (!id) continue;
      this.st.msgs[id] = { stack, at };
      delete this.st.kept?.[id];
    }
    saveRouterState(this.opts.stateFile, this.st);
  }
  /** True: this message was routed after `at` (also before a restart). */
  routedAfter(id: string, at: number): boolean {
    return (this.st.msgs[id]?.at ?? 0) > at;
  }
  /** Texts Chief itself posted (answers, run notices): a reply to one is never taken for a reply to a report. */
  keep(ids: string[]): void {
    if (!ids.length) return;
    const at = Date.now();
    const kept = (this.st.kept ??= {});
    for (const id of ids) kept[id] = at;
    saveRouterState(this.opts.stateFile, this.st);
  }
  /** Card fm-reply-to-report-stack-route: remember the stack of a report posted in Chief; returns it. */
  noteReport(ids: string[], o: ReportPost): string | undefined {
    this.refresh();
    if (o.stack && !this.cfg.stacks.some((s) => s.name === o.stack)) this.opts.log(`router: report names unknown stack ${o.stack}`);
    const card = o.card ?? (o.pane ? cardForPane(this.opts.itemsFile, o.pane) : null);
    if (o.stack === GENERAL) this.keep(ids); // the poster wants the replies in Chief: no text fallback either
    const stack = reportStack(o, card ? this.cardRoutes([card], []) : null, this.cfg);
    if (!stack || !ids.length) return undefined;
    this.remember(ids, stack);
    this.opts.log(`router: report ${ids[0]} belongs to ${stack}`);
    return stack;
  }
  /** Fallback for a reply to a bot message without a record: the stack its text names (src/router/reportstack.ts). */
  replyStack(ref: ReplyTarget): string | undefined {
    if (this.st.kept?.[ref.id]) return undefined;
    this.refresh();
    return replyReportStack(ref, this.cfg);
  }

  cardRoutes(itemIds: string[], messageIds: string[], fallbackText?: string): CardRouteInfo {
    if (!itemIds.length && !messageIds.length && !fallbackText?.trim()) return { cardIds: [], stacks: [], areas: [] };
    const cards = readCards(this.opts.itemsFile) ?? [];
    // Cards re-pointed to a copy still match a reply that cites the deleted original (card mc-clean-channel).
    const ids = [...messageIds, ...messageIds.map((m) => this.resolveDeleted?.(m)?.copyId).filter((x): x is string => Boolean(x))];
    const direct = cardRoutesFor(cards, itemIds, ids);
    if (direct.cardIds.length || !fallbackText?.trim()) return direct;
    const mentioned = cardIdsMentionedInText(cards, fallbackText);
    if (!mentioned.length) return direct;
    const active = mentioned.filter((id) => cards.find((c) => c.id === id)?.s !== "done");
    return cardRoutesFor(cards, active.length ? active : mentioned, []);
  }

  cardAreas(itemIds: string[], messageIds: string[]): string[] {
    return this.cardRoutes(itemIds, messageIds).areas;
  }

  async decide(text: string, ctx: RouteContext): Promise<RouteDecision> {
    this.refresh();
    const t0 = Date.now();
    const d = await routeMessage(text, ctx, this.cfg, this.opts.judge);
    this.opts.log(`router: → ${d.stack} by=${d.by} conf=${d.confidence.toFixed(2)} (${d.detail}) ms=${Date.now() - t0}`);
    return d;
  }

  /** The stack's persistent thread under the Chief channel: reused, unarchived, or created once. */
  async thread(parent: TextChannel, s: StackDef): Promise<ThreadChannel> {
    const busy = this.creating.get(s.name);
    if (busy) return busy;
    const p = (async () => {
      const id = this.st.threads[s.name];
      // Only "gone" (Unknown Channel / Missing Access) makes a new thread. A network blip or a 5xx must not create a
      // duplicate stack thread and drop the old one from the state (the caller then keeps the message in Chief).
      const old = id
        ? await parent.threads.fetch(id).catch((e: unknown) => {
            if (THREAD_GONE.has((e as { code?: unknown })?.code as number)) return null;
            throw e;
          })
        : null;
      // Card ux-stable-threads-links: 1-week auto-archive while the stack has a card job, 1 hour when it has none.
      const minutes = archiveMinutes(this.opts.busy?.(s.name) ?? false);
      if (old) {
        this.live.set(s.name, old);
        const wasArchived = Boolean(old.archived);
        // Unarchive first: Discord refuses other edits of an archived thread (same order as mirror.ts openThread).
        if (wasArchived) await old.setArchived(false).catch((e) => this.opts.log(`router: unarchive ${s.name}: ${(e as Error).message}`));
        if (old.autoArchiveDuration !== minutes)
          await old.setAutoArchiveDuration?.(minutes).catch((e: Error) => this.opts.log(`router: ${s.name} auto-archive ${minutes} min: ${e.message}`));
        if (wasArchived && !old.archived) this.opts.onThreadReady?.(old.id);
        return old;
      }
      const t = await parent.threads.create({ name: `${s.emoji} ${s.name} stack`, autoArchiveDuration: minutes, type: ChannelType.PublicThread, reason: "Chief router stack" });
      this.st.threads[s.name] = t.id;
      this.live.set(s.name, t);
      this.tracker.threads = this.st.threads;
      saveRouterState(this.opts.stateFile, this.st);
      this.opts.log(`router: created thread ${t.id} for stack ${s.name}`);
      this.opts.onThreadReady?.(t.id);
      return t;
    })().finally(() => this.creating.delete(s.name));
    this.creating.set(s.name, p);
    return p;
  }

  /**
   * Owner 2026-11-07 (card heal-failed-finished): every stack thread under Chief carries its stack's current
   * unique emoji (same source as the categories). Renames only threads whose name is off; returns the renames.
   */
  async renameThreads(parent: TextChannel): Promise<string[]> {
    this.refresh();
    const done: string[] = [];
    for (const s of this.cfg.stacks) {
      const id = this.st.threads[s.name];
      if (!id) continue;
      const t = this.live.get(s.name) ?? (await parent.threads.fetch(id).catch(() => null));
      if (!t) continue;
      const want = stackThreadName(t.name, s);
      // FE0F-insensitive (emojiKey): Discord may store the name without the variation selector; no rename loop.
      if (emojiKey(want) === emojiKey(t.name)) continue;
      const before = t.name;
      const wasArchived = t.archived === true;
      try {
        // An archived thread cannot be renamed: unarchive in the same edit, archive it again after.
        await t.edit({ name: want, ...(wasArchived ? { archived: false } : {}), reason: "unique stack emoji" });
        if (wasArchived) await t.setArchived(true).catch(() => {});
        done.push(`${before} -> ${want}`);
        this.opts.log(`router: renamed thread ${before} -> ${want}`);
      } catch (e) {
        this.opts.log(`router: rename thread ${s.name}: ${(e as Error).message}`);
      }
    }
    return done;
  }

  /**
   * Route one Chief message to a stack thread: post the silent router note under the owner's message,
   * post the message copy in the thread and return it. The caller runs that copy as an owner turn.
   */
  async forward(msg: Message, parent: TextChannel, s: StackDef, d: RouteDecision, text: string, post?: (t: ThreadChannel) => Promise<Message>): Promise<Message> {
    const t = await this.thread(parent, s);
    const body = text.length > 1800 ? `${text.slice(0, 1800)}…` : text;
    // The copy posts first so the Chief note links the exact routed message, not the thread top.
    // Card mc-clean-channel: `post` writes a complete copy (src/copypost.ts) so the Chief original can be deleted.
    const copy = post ? await post(t) : await t.send({ content: `📨 **From Chief** · [source](<${msg.url}>)\n${body || "(attachment)"}`, ...QUIET });
    const copyUrl = messageLink(this.opts.guildId, t.id, copy.id);
    this.remember([msg.id, copy.id], s.name); // before the next wait: after a crash, routedAfter() knows that the copy exists
    const note = await msg.reply({ content: routeNote(s, d, "queued", copyUrl), ...QUIET }).catch(() => null);
    if (note) this.remember([note.id], s.name);
    this.routed.set(copy.id, { decision: d, note: note ?? undefined, sourceUrl: msg.url, copyUrl });
    return copy;
  }

  routedFor(copyId: string): Routed | undefined {
    return this.routed.get(copyId);
  }

  /** Queue job id → routed copy message id (to edit its Chief note). */
  private readonly jobCopy = new Map<number, string>();

  /** A queued bot job that belongs to a stack (routed, a stack thread, a mapped channel, or Chief general). */
  track(id: number, s: StackDef, preview: string, link: string, copyId: string, running: boolean): void {
    const r = this.routed.get(copyId);
    if (r) this.jobCopy.set(id, copyId);
    this.tracker.add({ id: String(id), stack: s.name, preview, link: r?.sourceUrl ?? link, by: r?.decision.by ?? "channel", detail: r?.decision.detail ?? "" });
    if (running) this.started(id);
  }
  private started(id: number): void {
    const j = this.tracker.get(String(id));
    if (!j || j.state !== "queued") return;
    this.tracker.start(String(id));
    const c = this.jobCopy.get(id);
    if (c) void this.noteState(c, "running");
  }
  /** After each queue change: start running jobs; queued jobs that left without starting were cancelled ("stopped"). */
  sync(running: number[], queued: number[]): void {
    for (const id of running) this.started(id);
    const waiting = new Set(queued);
    for (const s of this.tracker.status())
      for (const j of s.queued) {
        const id = Number(j.id);
        if (waiting.has(id) || running.includes(id)) continue;
        this.ended(id, "stopped"); // jobTransition("queued", cancel)
      }
  }
  /** Stack threads seen this process (to archive them when the stack is empty). */
  private readonly live = new Map<string, ThreadChannel>();
  private readonly closing = new Map<string, NodeJS.Timeout>();
  /** Grace before an empty stack's thread is archived (the last answer must post first). */
  archiveGraceMs = 90_000;
  /**
   * Owner 2026-10-23: stack threads are transient. When a stack has no running or queued jobs, archive its thread
   * (it leaves the channel list); the next routed message reopens it. Card ux-stable-threads-links: card jobs on the
   * board count too (opts.busy). Before, this archived a thread whose stack still had a running or blocked card, and
   * the board reopened it ~25 s later: the thread left and came back in the owner's sidebar. Called after a routed
   * job ends and by main.ts when the stack's last card job leaves the board; main.ts passes the cached thread, because
   * after a restart `live` holds only threads this process opened. The 90 s grace is longer than the board's 60 s poll,
   * so `busy` is re-read from a refresh after the call (a card that comes back in time keeps the thread).
   */
  closeIfEmpty(stack: string, thread?: ThreadChannel): void {
    if (thread) this.live.set(stack, thread);
    clearTimeout(this.closing.get(stack));
    this.closing.set(stack, setTimeout(() => {
      this.closing.delete(stack);
      const st = this.tracker.status().find((x) => x.stack === stack);
      if (st && (st.running.length || st.queued.length)) return;
      if (this.opts.busy?.(stack)) return;
      const t = this.live.get(stack);
      if (!t || t.archived) return;
      void t.setArchived(true, "stack empty").then(() => this.opts.log(`router: archived empty ${stack} thread`), (e) => this.opts.log(`router: archive ${stack}: ${(e as Error).message}`));
    }, this.archiveGraceMs));
  }

  /** The job reached a final state (src/jobstate.ts): the queue's onSettled state, or "stopped" for a cancelled waiting job. */
  ended(id: number, state: FinalJobState): void {
    const job = this.tracker.get(String(id));
    if (!job) return;
    this.tracker.finish(String(id), state);
    this.closeIfEmpty(job.stack);
    const c = this.jobCopy.get(id);
    this.jobCopy.delete(id);
    if (c) void this.noteState(c, state);
  }

  /** Temporarily suppress noteState edits for a copy while its queued job is cancelled during a reroute. */
  suppressNote(copyId: string): () => void {
    this.suppressedNotes.add(copyId);
    return () => {
      this.suppressedNotes.delete(copyId);
    };
  }

  /** Latest-wins serialized edit for a Chief indicator note; returns true if the edit landed. */
  editNote(note: NoteMessage, content: string): Promise<boolean> {
    const seq = (this.noteEditSeq.get(note.id) ?? 0) + 1;
    this.noteEditSeq.set(note.id, seq);
    const prev = this.noteEditChain.get(note.id);
    let done = false;
    let next!: Promise<boolean>;
    const clearIfCurrent = () => {
      if (this.noteEditChain.get(note.id) === next) {
        this.noteEditChain.delete(note.id);
        this.noteEditSeq.delete(note.id);
      }
    };
    const run = async (): Promise<boolean> => {
      if (this.noteEditSeq.get(note.id) !== seq) return false;
      try {
        await note.edit({ content });
        return true;
      } catch (e) {
        this.opts.log(`router: note edit: ${(e as Error).message}`);
        return false;
      } finally {
        done = true;
        clearIfCurrent();
      }
    };
    next = prev ? prev.then(run) : run();
    if (!done) this.noteEditChain.set(note.id, next);
    else if (this.noteEditSeq.get(note.id) === seq) this.noteEditSeq.delete(note.id);
    return next;
  }

  /**
   * Move a routed item to a new stack: detach old copy/job tracking, re-map reply-inherit state for the
   * owner message + indicator note + old/new copies, re-bind the new copy for live job updates, and edit
   * the Chief indicator note in place to show the target stack, queued state, and new routed copy URL.
   */
  async reroute(opts: {
    ownerId: string;
    oldCopyId: string;
    newCopyId: string;
    target: StackDef;
    fromStack?: string;
    sourceUrl: string;
    copyUrl: string;
    note?: NoteMessage;
    noteId?: string;
    extraIds?: (string | null | undefined)[];
  }): Promise<boolean> {
    const old = this.routed.get(opts.oldCopyId);
    this.routed.delete(opts.oldCopyId);
    for (const [jid, cid] of this.jobCopy) if (cid === opts.oldCopyId) this.jobCopy.delete(jid);
    const note = opts.note ?? old?.note;
    const noteId = note?.id ?? opts.noteId;
    const from = opts.fromStack && opts.fromStack !== opts.target.name ? opts.fromStack : undefined;
    const decision: RouteDecision = {
      stack: opts.target.name,
      by: "forced",
      confidence: 1,
      detail: from ? `moved from ${from}` : "moved",
    };
    this.remember([opts.ownerId, noteId, opts.oldCopyId, opts.newCopyId, ...(opts.extraIds ?? [])], opts.target.name);
    this.routed.set(opts.newCopyId, {
      decision,
      note,
      sourceUrl: opts.sourceUrl || old?.sourceUrl || "",
      copyUrl: opts.copyUrl,
    });
    if (!note) return false;
    return this.editNote(note, routeNote(opts.target, decision, "queued", opts.copyUrl, "open the routed message"));
  }

  /** Edit the Chief note as the job moves; the job's tracker state follows. */
  async noteState(copyId: string, state: JobState): Promise<void> {
    if (this.suppressedNotes.has(copyId)) return;
    const r = this.routed.get(copyId);
    const s = r ? this.stack(r.decision.stack) : undefined;
    if (state !== "running") this.routed.delete(copyId);
    if (!r?.note || !s) return;
    // Link audit 2026-11-15 (owner msg 1450000000859832320): without the copy's own message the link opens the stack
    // thread and says so; without a thread id there is no link (never a broken /channels/<guild>/ URL).
    const thread = this.st.threads[s.name];
    const url = r.copyUrl ?? (thread ? messageLink(this.opts.guildId, thread) : "");
    await this.editNote(r.note, routeNote(s, r.decision, state, url, r.copyUrl ? "open the routed message" : "open the stack thread"));
  }

  /**
   * Owner 2026-10-26 (no-unknown-channel): forget stack thread ids that Discord reports gone (Unknown Channel /
   * Missing Access). Other errors keep the id. Returns the stacks whose id was dropped.
   */
  async pruneGone(fetch: (id: string) => Promise<unknown>, log: (s: string) => void = () => {}): Promise<string[]> {
    const dropped: string[] = [];
    for (const [name, id] of Object.entries(this.st.threads)) {
      const gone = await fetch(id).then((c) => !c, (e: unknown) => THREAD_GONE.has((e as { code?: unknown })?.code as number));
      if (!gone) continue;
      delete this.st.threads[name];
      this.live.delete(name);
      dropped.push(name);
      log(`router: stack ${name} thread ${id} is gone; dropped (recreated on the next routed message)`);
    }
    if (dropped.length) {
      this.tracker.threads = this.st.threads;
      saveRouterState(this.opts.stateFile, this.st);
    }
    return dropped;
  }

  /** Plain-text status for `!stacks`. */
  statusText(): string {
    const lines = [`🧭 **Stacks** — router ${this.cfg.enabled ? "on" : "off"}, at most ${this.cfg.maxParallelStacks} in parallel`];
    for (const s of this.tracker.status()) {
      const thread = s.threadId ? ` · ${channelMention(s.threadId, "thread closed")}` : "";
      lines.push(`${s.emoji} **${s.stack}**: ⚙️ ${s.running.length} · ⏳ ${s.queued.length} · ✅ ${s.done} · ❌ ${s.failed}${thread}`);
    }
    return lines.join("\n");
  }
}

export function stackRouterFiles(stateDir: string) {
  return { stateFile: join(stateDir, "router", "state.json"), statusFile: join(stateDir, "router", "stacks.json") };
}

export { GENERAL };
