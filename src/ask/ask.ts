// Interactive questions for Discord runs (owner request 2026-10-13).
// Submodules (all re-exported here for backwards compatibility):
// - `src/ask-parse.ts`: types, fenced ```ask parser, answer formatting, recovery, TapBatcher
// - `src/ask-repeat.ts`: repeat-question keys, signatures, closed-set projection, deduplication
import { join } from "node:path";
import { Cause, Effect, Exit } from "effect";
import { atomicWriteJsonEffect, readJsonSafeEffect } from "../core/effect-runtime.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { isClarification, isOpenAnswer, leavesOpen, normQ, REASK_WINDOW_MS, saysNew, type AnsweredQuestion } from "./reask.ts";
import {
  ANSWER_ECHO_MS, ASK_PREFIX, ASK_TTL_MS, CLOSED_KEEP_MS, CLOSED_MAX_SETS, COPY_WINDOW_MS, isAutoQuestion, OLD_ASK_TTL_MS, setIdTime,
  type AnswerVia, type AskPointer, type AskQuestion, type AskRelay, type AskSet,
  type AskStatus, type ClosedSet, type LateKind, type OwnerWord,
} from "./ask-parse.ts";
import { addWord, answerCard, answerWord, askedBack, askSignature, cardsOn, closedFields, coversStood, repeatKey, sameAsk, setAnswerCard, staleAuto, type Repeated } from "./ask-repeat.ts";
import { isCardGateQuestion } from "./card-gate.ts";
import { askedBackSince, hasOwnAnswer, keepsResponses, mayRepeat, respondedHere, responseTime } from "./foldstate.ts";

export * from "./ask-parse.ts";
export * from "./ask-repeat.ts";

const FILE = "src/ask.ts";
/** Unanswered closed sets stay in asks.json this long (card needsyou-catch-all-questions). */
export const UNANSWERED_KEEP_MS = 14 * 24 * 3600_000;
/** A menu the owner deletes by hand comes back at most this often; its row stays. */
export const MAX_REPOSTS = 3;

/** The answer of the set that took over a folded menu; `applied`: the cards it already moved (AskSet.appliedCards). */
type FoldedAnswer = { setId: string; text: string; at: number; applied: Record<string, number> };
/** One card an answered set moves (queued.ts AnsweredSet). */
export type AnsweredCard = { setId: string; card: string; at: number; menuIds: string[]; folded?: string[]; held?: boolean; applied?: number };

export class AskStore {
  private sets = new Map<string, AskSet>();
  /** Channel ids that hold an open menu (owner 2026-10-24: the idle-thread sweep keeps those threads). */
  openChannels(): Set<string> {
    return new Set([...this.sets.values()].map((s) => s.channelId));
  }
  private closed = new Map<string, ClosedSet>();
  private n = 0;
  private file: string | null;
  private hub: TurboLogHub;
  private maxClosedSets: number;
  /** Non-null when asks.json was corrupt on startup and backed up instead of silently wiped. */
  corruptBackupPath: string | null = null;

  /** `dir`: where asks.json lives; omit for a memory-only store. */
  constructor(dir?: string, now = Date.now(), hub: TurboLogHub = turboHub, opts?: { maxClosedSets?: number }) {
    this.file = dir ? join(dir, "asks.json") : null;
    this.hub = hub;
    this.maxClosedSets = Math.max(0, Math.floor(opts?.maxClosedSets ?? CLOSED_MAX_SETS));
    if (!this.file) return;
    const loadExit = Effect.runSyncExit(
      readJsonSafeEffect<{ sets?: AskSet[]; closed?: ClosedSet[] }>(
        this.file,
        (raw) => {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("asks.json root must be an object");
          return raw as { sets?: AskSet[]; closed?: ClosedSet[] };
        },
        { backupCorrupt: true, label: "ask:asks-json", hub: this.hub },
      ),
    );
    if (Exit.isSuccess(loadExit)) {
      const raw = loadExit.value;
      for (const s of raw.sets ?? []) {
        if (s && typeof s.setId === "string" && typeof s.channelId === "string" && Array.isArray(s.questions) && typeof s.createdAt === "number")
          this.sets.set(s.setId, { ...s, answers: s.answers ?? {}, status: s.status ?? (s.answered ? "answered" : "open") });
      }
      for (const c of raw.closed ?? []) {
        if (c && typeof c.setId === "string" && typeof c.closedAt === "number" && Array.isArray(c.questions))
          this.closed.set(c.setId, c);
      }
    } else {
      const err = Cause.squash(loadExit.cause) as { code?: string; backupPath?: string; message?: string };
      if (err?.code !== "ENOENT") {
        this.corruptBackupPath = err?.backupPath ?? null;
        turboError(
          { file: FILE, line: 440, fn: "AskStore.constructor", label: "ask-store-corrupt" },
          "corruptAsksJson",
          { file: this.file, backupPath: this.corruptBackupPath, code: err?.code, message: err?.message },
          undefined,
          this.hub,
        );
      }
    }
    const before = this.sets.size + this.closed.size;
    this.prune(now);
    if (this.sets.size + this.closed.size !== before) this.save();
  }

  private save(): void {
    if (!this.file) return;
    const writeExit = Effect.runSyncExit(
      atomicWriteJsonEffect(
        this.file,
        { sets: [...this.sets.values()], closed: [...this.closed.values()] },
        { mode: 0o600, pretty: false, hub: this.hub },
      ),
    );
    if (Exit.isFailure(writeExit)) {
      const err = Cause.squash(writeExit.cause);
      turboError({ file: FILE, line: 464, fn: "AskStore.save", label: "ask-save-failed" }, "error", err, undefined, this.hub);
      console.error(`asks.json save failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Single canonical answer transition shared by `answer()`, `markAnswered()`, and `answerAuto()` so
   * `answered`, `answeredAt`, `answerVia`, `answer`, `status`, and pending/notes cleanup never drift.
   */
  private applyAnswerTransition(
    target: AskSet | ClosedSet,
    opts: {
      via: AnswerVia;
      now: number;
      answerText?: string;
      answeredIndices?: string[];
      preserveExistingTime?: boolean;
      forceRefreshTime?: boolean;
      auto?: boolean;
      complete?: boolean;
    },
  ): void {
    if (opts.answeredIndices?.length && "answers" in target && target.answers !== undefined) {
      const openSet = target as AskSet;
      for (const idx of opts.answeredIndices) {
        if (openSet.pending) delete openSet.pending[idx];
        if (openSet.notes) delete openSet.notes[idx];
      }
    }
    const explicit = opts.answerText?.trim();
    const derived =
      explicit ||
      ("answers" in target && target.answers
        ? Object.values(target.answers)
            .flat()
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .join("; ")
        : "");
    if (derived) target.answer = derived;

    if (opts.complete === false) {
      if (!target.answered) target.status = "partial";
      return;
    }

    const answeredAt = opts.forceRefreshTime
      ? opts.now
      : opts.preserveExistingTime && target.answered && target.answeredAt
        ? target.answeredAt
        : opts.now;
    target.answered = true;
    target.answeredAt = answeredAt;
    target.answerVia = opts.via;
    target.status = opts.auto ? "autoAnswered" : "answered";
  }

  create(channelId: string, questions: AskQuestion[], now = Date.now(), sourceId?: string, relay?: AskRelay): AskSet {
    this.prune(now);
    const setId = `${now.toString(36)}${(this.n++).toString(36)}`;
    const set: AskSet = {
      setId,
      channelId,
      questions,
      answers: {},
      createdAt: now,
      status: "open",
      messageIds: {},
      pending: {},
      ...(sourceId ? { sourceId } : {}),
      ...(relay ? { relay } : {}),
    };
    this.sets.set(setId, set);
    this.save();
    turboLog(
      { file: FILE, line: 538, fn: "AskStore.create", channelId, label: "ask-create" },
      "create",
      { setId, channelId, questionCount: questions.length, sourceId, hasRelay: Boolean(relay) },
      `created ask ${setId}`,
      this.hub,
    );
    turboState(
      {
        file: FILE,
        line: 547,
        fn: "AskStore.create",
        machineId: "askApproval",
        actorId: `ask:${setId}`,
        channelId,
        prevState: "idle",
        nextState: "awaitingOwner",
        eventType: "SUBMIT",
        stateContext: { setId, questionCount: questions.length },
      },
      this.hub,
    );
    return set;
  }

  /** Card needsyou-no-dead-links: tie a posted set to its tracker card, so Needs you checks that card's state. */
  setCard(setId: string, card: string): void {
    const s = this.sets.get(setId);
    if (!s || s.card === card) return;
    s.card = card;
    this.save();
  }

  /**
   * Card ask-menu-stands-for-cards: question `qid` of the open set `setId` now also waits for these cards. A set with a
   * card stands only for that card, and an owner-gate question names its card in its text.
   */
  standFor(setId: string, qid: string, cards: string[]): void {
    const s = this.sets.get(setId);
    if (!s || s.card || s.questions.some((q) => q.id === qid && isCardGateQuestion(q.question))) return;
    const had = s.standsFor?.[qid] ?? [];
    const all = [...new Set([...had, ...cards])];
    if (all.length === had.length) return;
    (s.standsFor ??= {})[qid] = all;
    this.save();
  }

  /** Card ask-menu-stands-for-cards: `card` asked questions that were linked to open menus without a card. */
  noteStandIns(repeated: Repeated[], card?: string): void {
    if (card) for (const r of repeated) if (r.standIn) this.standFor(r.standIn.setId, r.standIn.questionId, [card]);
  }

  /**
   * Card ask-folded-card-moves-on-answer: the open set `setId` closes next because set `into` asks its questions. `into`
   * keeps its menu ids: a card can still link one of them, also after the closed record is forgotten.
   */
  fold(setId: string, into: string): void {
    const s = this.sets.get(setId), to = this.sets.get(into);
    if (!s || !to || s === to) return;
    to.folded = [...new Set([...(to.folded ?? []), ...Object.values(s.messageIds ?? {}), ...(s.folded ?? [])])];
    this.save();
  }
  /**
   * Card ask-fold-relinks-cards: the bot links `card` to message `to` of the open set `setId` in place of `from`, the link
   * a job gave it (foldrelink.ts). False when the set is no longer open.
   */
  noteRelinked(setId: string, card: string, from: string, to: string): boolean {
    const s = this.sets.get(setId);
    if (!s || s.answered) return false;
    (s.relinked ??= {})[card] = { from, to };
    this.save();
    return true;
  }
  /** The write of a relink failed: the card still links `to`. The record comes back also when the set closed meanwhile. */
  restoreRelink(setId: string, card: string, from: string, to: string): void {
    const s = this.sets.get(setId) ?? this.closed.get(setId);
    if (!s) return;
    (s.relinked ??= {})[card] = { from, to };
    this.save();
  }
  /** Forget the records of cards that no longer link `to` (`links`: card -> message id it links now): a job wrote a new link. */
  dropStaleRelinks(links: Map<string, string | null | undefined>): void {
    let dropped = false;
    for (const s of this.everySet())
      for (const [card, r] of Object.entries(s.relinked ?? {})) if (links.get(card) !== r.to) { delete s.relinked![card]; dropped = true; }
    if (dropped) this.save();
  }
  /** `card` moved on: its next question link is a new one, also when it names the same menu. */
  forgetRelinks(card: string): void {
    const had = this.everySet().filter((s) => s.relinked?.[card]);
    for (const s of had) delete s.relinked![card];
    if (had.length) this.save();
  }

  private everySet(): (AskSet | ClosedSet)[] {
    return [...this.sets.values(), ...this.closed.values()];
  }
  /** Card ask-folded-card-moves-on-answer: a set with a real answer to every question (not cancelled, not asked back). */
  private fullyAnswered(s: AskSet | ClosedSet): boolean {
    return Boolean(s.answered) && !("cancelled" in s && s.cancelled) && !s.questions.some((q) => askedBack(s, q));
  }
  /** The bot answered an owner-gate menu itself: mc-autoclear R20 moves an approved card. */
  private autoGate(s: AskSet | ClosedSet): boolean {
    return s.answerVia === "auto" && s.questions.some((q) => q.cardGate);
  }
  /** `card` got its own answer, in its own menu, to question `q` of a set that only stands for it. */
  ownAnswer(s: AskSet | ClosedSet, q: AskQuestion, card: string): boolean {
    return card !== s.card && this.everySet().some((a) => a.card === card && a.answered && !("cancelled" in a && a.cancelled) && (a.answeredAt ?? 0) >= s.createdAt
      && a.questions.some((x) => !askedBack(a, x) && normQ(x.question) === normQ(q.question)));
  }

  /**
   * Card ask-folded-card-moves-on-answer: the cards an open question waits for. Two questions no longer wait for a card:
   * one the owner only asked back about, after a later menu of the card, or one that stands for it, got its answer (also
   * through the menu it was folded into); and one of a menu that stands for the card, after the card got its own answer to it.
   */
  stillAsked(): Set<string> {
    const isOpen = (s: AskSet, q: AskQuestion, i: number) => askedBack(s, q) || (!s.answered && !s.answers[q.id]?.length && !s.responded?.[String(i)]);
    const taken = this.foldedAnswerSets();
    const answeredAt = (a: AskSet | ClosedSet) => Math.max(this.fullyAnswered(a) ? (a.answeredAt ?? 0) : 0, ...Object.values(a.messageIds ?? {}).map((id) => taken.get(id)?.at ?? 0));
    const followed = (s: AskSet, card: string) => s.answered === true && this.everySet().some((a) => a.questions.some((q) => cardsOn(a, q.id).includes(card)) && a.createdAt > s.createdAt && answeredAt(a) > (s.answeredAt ?? 0));
    return new Set([...this.sets.values()].flatMap((s) => s.questions.flatMap((q, i) => (isOpen(s, q, i) ? cardsOn(s, q.id).filter((c) => !followed(s, c) && !this.ownAnswer(s, q, c)) : []))));
  }

  /**
   * Folded menu message id -> the completely answered set that took it over (`setIds`: only these). A duplicate the owner
   * answered itself keeps its own answer, and mc-autoclear R20 moves the card of an auto-answered gate (answeredCards).
   */
  private foldedAnswerSets(setIds?: string[]): Map<string, FoldedAnswer> {
    const out = new Map<string, FoldedAnswer>();
    const self = this.answeredMenus();
    for (const s of this.everySet())
      if (s.folded && this.fullyAnswered(s) && !this.autoGate(s) && (!setIds || setIds.includes(s.setId)))
        for (const id of s.folded) if (!self.has(id)) out.set(id, { setId: s.setId, text: s.answer ?? "", at: s.answeredAt ?? s.createdAt, applied: { ...s.appliedCards } });
    return out;
  }
  /** Folded menu message id -> the answer of the set that took it over. */
  foldedAnswers(setIds?: string[]): Map<string, string> {
    return new Map([...this.foldedAnswerSets(setIds)].map(([id, a]) => [id, a.text]));
  }
  /** Menu message ids of the fully answered sets. */
  private answeredMenus(): Set<string> {
    return new Set(this.everySet().filter((s) => this.fullyAnswered(s)).flatMap((s) => Object.values(s.messageIds ?? {})));
  }
  /** Folded menu message ids that still wait for the owner's answer on their kept set: a card that links one waits. */
  openFolded(): string[] {
    const self = this.answeredMenus();
    return [...this.sets.values()].flatMap((s) => (s.answered ? [] : (s.folded ?? []))).filter((id) => !self.has(id));
  }
  /** What queued.ts needs to move cards that link a folded duplicate (its FoldState). */
  foldState(): { stillAsked: Set<string>; answers: Map<string, FoldedAnswer>; dead: Set<string>; relinked: { card: string; from: string; to: string }[]; moved: (card: string) => void } {
    const open = new Set(this.openFolded());
    const dead = new Set(this.everySet().flatMap((s) => s.folded ?? []).filter((id) => !open.has(id)));
    const relinked = this.everySet().flatMap((s) => Object.entries(s.relinked ?? {}).map(([card, r]) => ({ card, ...r })));
    return { stillAsked: this.stillAsked(), answers: this.foldedAnswerSets(), dead, relinked, moved: (card) => this.forgetRelinks(card) };
  }
  /** Card ask-fold-relinks-cards: folded duplicates no answer comes for: the kept menu was cancelled, or closed unanswered. */
  lostFolds(): string[] {
    const lost = (s: AskSet | ClosedSet) => this.closed.has(s.setId) && !s.answered;
    const live = new Set(this.everySet().filter((s) => !lost(s)).flatMap((s) => [...Object.values(s.messageIds ?? {}), ...(s.folded ?? [])]));
    return this.everySet().filter(lost).flatMap((s) => s.folded ?? []).filter((id) => !live.has(id));
  }

  /** Whether the set was asked in a trading channel: its text never moves to another kind of channel. */
  setTrading(setId: string, trading: boolean): void {
    const s = this.sets.get(setId);
    if (!s || s.trading === trading) return;
    s.trading = trading;
    this.save();
  }

  /**
   * Card autogrind-release-link-cleared: the owner wrote to these menus without answering them (deferred, asked back).
   * `text`: his words, kept in `ownerSaid` ("Park it" leaves a menu open).
   */
  touch(messageIds: (string | null | undefined)[], now = Date.now(), text?: string): void {
    const mids = new Set(messageIds.filter((x): x is string => Boolean(x)));
    let hit = false;
    for (const s of [...this.sets.values(), ...this.closed.values()])
      if (this.refersTo(s, mids)) {
        s.ownerAt = now;
        this.noteWords(s, mids, text, now);
        hit = true;
      }
    if (hit) this.save();
  }

  /** Index of the question that menu message `messageId` (or a leading part of a long question) belongs to. */
  private questionAt(s: AskSet | ClosedSet, messageId: string): number | undefined {
    const byQ = Object.entries(s.messageIds ?? {}).map(([k, v]) => [Number(k), v] as const).sort((a, b) => a[0] - b[0]);
    const qi = byQ.find(([, v]) => v === messageId)?.[0];
    if (qi !== undefined || !s.partIds?.includes(messageId)) return qi;
    // Parts are recorded in order; the question's own id is its last part.
    const pi = s.partIds.indexOf(messageId);
    return byQ.find(([, v]) => s.partIds!.indexOf(v) >= pi)?.[0];
  }

  /**
   * Card menu-park-answer-times: keep the owner's words `text` when they point at one question: its menu, or the request
   * of a set with one question. Words about several questions at once are not kept: nobody can tell which card he meant.
   * A question back ("why is this parked") is no word on the question either. A late tap comes as the number of its option:
   * its label is kept. `answer`: these words answer the question. True when the words were kept.
   */
  private noteWords(s: AskSet | ClosedSet, mids: Set<string>, text: string | undefined, at: number, via?: AnswerVia, answer = false): boolean {
    if (!text?.trim() || isClarification(text)) return false;
    const src = s.sourceId ?? s.relay?.messageId;
    // A menu is a reply to the request or to the menu before it, so main.ts passes both messages: the first menu decides.
    const menu = [...mids].find((m) => this.everySet().some((x) => this.questionAt(x, m) !== undefined));
    if (menu !== undefined && this.questionAt(s, menu) === undefined) return false;
    let qis = [...new Set([...mids].map((m) => this.questionAt(s, m)).filter((i) => i !== undefined))];
    if (!qis.length && src !== undefined && mids.has(src)) qis = s.questions.map((_q, i) => i);
    const q = qis.length === 1 ? s.questions[qis[0]!] : undefined;
    const label = via === "late" && /^\d+$/.test(text) ? q?.options[Number(text) - 1] : undefined;
    // Words on a question that has its answer already are a comment, also while another question of the set is open.
    const answers = answer && !(q && s.answers?.[q.id]?.length);
    const open = isOpenAnswer([label ?? `Other: ${text}`]);
    if (q) addWord(s, q.id, { at, text: label ?? text, ...(answers ? { answer: true, ...(open ? { open: true } : {}) } : {}) });
    return Boolean(q);
  }
  /** Card menu-park-answer-times: the owner's reply to a menu (also a spoken one, and on a closed menu), words only. */
  heard(messageId: string, text: string, now = Date.now()): void {
    const mids = new Set([messageId]);
    if ([...this.everySet()].map((s) => this.noteWords(s, mids, text, now)).some(Boolean)) this.save();
  }

  /** One of these messages is a menu of the set, a leading part of it, the bot answer it hangs on, or its request. */
  private refersTo(s: AskSet | ClosedSet, mids: Set<string>): boolean {
    return [...Object.values(s.messageIds ?? {}), ...(s.partIds ?? []), ...(s.answerIds ?? []), s.sourceId, s.relay?.messageId].some((m) => m !== undefined && mids.has(m));
  }

  /** Card fm-asks-never-in-firstmate: the relay of an open or closed set (undefined: answer where the menu is). */
  relayOf(setId: string): AskRelay | undefined {
    return (this.sets.get(setId) ?? this.closed.get(setId))?.relay;
  }
  /** Card fm-route-ask-answers-to-stack: read-only lookup of an open or closed set by id for relay routing metadata. */
  setById(setId: string): AskSet | ClosedSet | null {
    return this.sets.get(setId) ?? this.closed.get(setId) ?? null;
  }

  /** Card ux-reask-loop-break: these questions of the set were posted by the re-ask loop breaker (see AskSet.reposted). */
  markReposted(setId: string, questionIds: string[]): void {
    const s = this.sets.get(setId);
    if (!s || !questionIds.length) return;
    s.reposted = [...new Set([...(s.reposted ?? []), ...questionIds])];
    this.save();
  }

  /** Remember the message id of the menu posted for question `qi`. */
  recordMessage(setId: string, qi: number, messageId: string): void {
    const s = this.sets.get(setId);
    if (!s) return;
    (s.messageIds ??= {})[String(qi)] = messageId;
    this.save();
  }

  /** Remember the bot answer messages this set's menus follow (see answerIdsFor). */
  recordAnswers(setId: string, messageIds: string[]): void {
    const s = this.sets.get(setId);
    if (!s || !messageIds.length) return;
    s.answerIds = [...new Set([...(s.answerIds ?? []), ...messageIds])];
    this.save();
  }

  /** Channels that hold ask menus (open or closed sets). */
  channelIds(): string[] {
    return [...new Set([...this.sets.values(), ...this.closed.values()].map((s) => s.channelId))];
  }

  /** Card delete-answered-pointers: remember a bot message that points at set `setId` (open or closed). */
  recordPointer(setId: string, channelId: string, messageId: string): void {
    const s = this.sets.get(setId) ?? this.closed.get(setId);
    if (!s) return;
    const list = (s.pointers ??= []);
    if (!list.some((p) => p.messageId === messageId)) list.push({ channelId, messageId });
    this.save();
  }

  /** The set (open or closed) that owns menu message `messageId` (any question or part), or null. */
  setForMessage(messageId: string): { setId: string; open: boolean } | null {
    for (const [open, list] of [[true, this.sets.values()], [false, this.closed.values()]] as const)
      for (const s of list) if (Object.values(s.messageIds ?? {}).includes(messageId) || s.partIds?.includes(messageId)) return { setId: s.setId, open };
    return null;
  }

  /**
   * Card delete-answered-pointers: true when a pointer to this set is stale. Answered (any route), cancelled,
   * closed by the sweep, or asked again. An expired set that was never answered keeps its pointer (🔁 Ask again).
   */
  pointerStale(setId: string): boolean {
    const o = this.sets.get(setId);
    if (o) return Boolean(o.answered);
    const c = this.closed.get(setId);
    if (!c) return true; // forgotten (pruned after 30 days or re-asked): nothing to point at
    return Boolean(c.answered || c.cancelled || c.reason !== "expired");
  }

  /** Card fm-mark-answered-pointers: how a stale pointer's set ended ("answered" vs "closed"), or null if still open. */
  pointerResolution(setId: string): "answered" | "closed" | null {
    const o = this.sets.get(setId);
    if (o) return o.answered ? "answered" : null;
    const c = this.closed.get(setId);
    if (!c) return "closed";
    if (c.answered) return "answered";
    return c.cancelled || c.reason !== "expired" ? "closed" : null;
  }

  /** Sets whose recorded pointers are stale now. */
  stalePointers(): { setId: string; pointers: AskPointer[] }[] {
    const out = [...this.sets.values(), ...this.closed.values()]
      .filter((s) => s.pointers?.length && this.pointerStale(s.setId))
      .map((s) => ({ setId: s.setId, pointers: [...s.pointers!] }));
    if (out.length) {
      turboLog(
        { file: FILE, line: 521, fn: "AskStore.stalePointers", label: "ask-pointer-sweep" },
        "stalePointers",
        { staleSetCount: out.length, pointerCount: out.reduce((n, x) => n + x.pointers.length, 0) },
        undefined,
        this.hub,
      );
    }
    return out;
  }

  /** Forget pointers that were deleted (or are gone). */
  dropPointers(setId: string, messageIds: string[]): void {
    const s = this.sets.get(setId) ?? this.closed.get(setId);
    if (!s?.pointers) return;
    const before = s.pointers.length;
    const gone = new Set(messageIds);
    s.pointers = s.pointers.filter((p) => !gone.has(p.messageId));
    const dropped = before - s.pointers.length;
    if (!s.pointers.length) delete s.pointers;
    this.save();
    turboLog(
      { file: FILE, line: 542, fn: "AskStore.dropPointers", channelId: s.channelId, label: "ask-pointer-sweep" },
      "dropPointers",
      { setId, dropped, remaining: s.pointers?.length ?? 0 },
      undefined,
      this.hub,
    );
  }

  /** Remember one posted menu message (any part), for 🗑️ Delete. */
  recordPart(setId: string, messageId: string): void {
    const s = this.sets.get(setId);
    if (!s) return;
    (s.partIds ??= []).push(messageId);
    this.save();
  }

  /**
   * Owner 2026-10-25 (card ask-cancel-button): 🚫 Cancel closes an open set without an answer. The boards drop it
   * (they list only open sets). Returns the closed record, or null when the set is not open.
   */
  cancel(setId: string, now = Date.now()): ClosedSet | null {
    this.prune(now);
    const s = this.sets.get(setId);
    if (!s) return null;
    this.sets.delete(setId);
    const c: ClosedSet = {
      ...closedFields(s),
      answered: false,
      status: "cancelled",
      closedAt: now,
      reason: "cancelled",
      cancelled: true,
      cancelledAt: now,
      ownerAt: now,
      edited: true,
    };
    delete c.answeredAt;
    delete c.answerVia;
    delete c.answer;
    // He took his answers back. A reply that was no answer ("Park it") stays his word.
    if (c.ownerSaid) c.ownerSaid = Object.fromEntries(Object.entries(c.ownerSaid).map(([k, ws]) => [k, ws.filter((w) => !w.answer)]));
    this.closed.set(setId, c);
    this.prune(now, false);
    this.save();
    turboLog(
      { file: FILE, line: 583, fn: "AskStore.cancel", channelId: s.channelId, cardId: s.card, label: "ask-cancel" },
      "cancel",
      { setId, channelId: s.channelId, card: s.card },
      `cancelled ask ${setId}`,
      this.hub,
    );
    turboState(
      {
        file: FILE,
        line: 591,
        fn: "AskStore.cancel",
        machineId: "askApproval",
        actorId: `ask:${setId}`,
        channelId: s.channelId,
        cardId: s.card,
        prevState: "awaitingOwner",
        nextState: "cancelled",
        eventType: "CANCEL",
      },
      this.hub,
    );
    return c;
  }

  /** 🗑️ Delete message: record that the menu messages were deleted. The record stays. */
  markDeleted(setId: string, now = Date.now()): void {
    const c = this.closed.get(setId);
    if (!c) return;
    c.deletedAt = now;
    this.save();
  }

  private parse(customId: string): { set: AskSet; qi: number } | null {
    const m = customId.slice(ASK_PREFIX.length).match(/^([a-z0-9]+):(\d+)$/);
    const set = m ? this.sets.get(m[1]!) : undefined;
    return set && set.questions[Number(m![2])] ? { set, qi: Number(m![2]) } : null;
  }

  /** Multi-select picks ticked so far (persisted). */
  picks(customId: string): Set<number> {
    const p = this.parse(customId);
    return new Set(p?.set.pending?.[String(p.qi)] ?? []);
  }

  setPicks(customId: string, picks: Set<number> | null): void {
    const p = this.parse(customId);
    if (!p) return;
    const pend = (p.set.pending ??= {});
    if (picks?.size) pend[String(p.qi)] = [...picks];
    else delete pend[String(p.qi)];
    if (picks) p.set.ownerAt = Date.now();
    this.save();
  }

  /** Owner 2026-11-03 (card bot-ask-multi-other): the pending ✏️ Other note of a multi-select question ("" when none). */
  note(customId: string): string {
    const p = this.parse(customId);
    return p?.set.notes?.[String(p.qi)] ?? "";
  }

  setNote(customId: string, text: string | null): void {
    const p = this.parse(customId);
    if (!p) return;
    const notes = (p.set.notes ??= {});
    const t = text?.trim();
    if (t) notes[String(p.qi)] = t;
    else delete notes[String(p.qi)];
    if (text !== null) p.set.ownerAt = Date.now();
    this.save();
  }

  /** True when that question of an open set already has an answer (a late modal must not reopen it). */
  isAnswered(customId: string): boolean {
    const p = this.parse(customId);
    return !!p && !!p.set.answers[p.set.questions[p.qi]!.id]?.length;
  }

  /** customId for question index `qi` of a set. */
  static customId(setId: string, qi: number): string {
    return `${ASK_PREFIX}${setId}:${qi}`;
  }

  /**
   * Record a pick. Returns the set when this pick completed it (it is then removed), "partial"
   * while questions remain, or "unknown" for an expired/unknown set or bad index/values. `words` (card
   * owner-answer-condition-dropped): what he typed or said beside the option it was matched to. It is stored behind the label
   * as "Other: <words>", so no reader takes the pick for a plain one.
   */
  answer(customId: string, values: string[], now = Date.now(), freeText?: string, words = ""): AskSet | "partial" | "unknown" {
    this.prune(now);
    const m = customId.slice(ASK_PREFIX.length).match(/^([a-z0-9]+):(\d+)$/);
    const set = m ? this.sets.get(m[1]!) : undefined;
    const q = set?.questions[Number(m?.[2])];
    if (!set || !q) return "unknown";
    const qiKey = String(Number(m![2]));
    const picked = values.map((v) => q.options[Number(v)]).filter((x): x is string => x !== undefined);
    // Card bot-ask-multi-other: a pending ✏️ Other note goes with every answer path (Done, reply, voice, typed numbers).
    const kept = q.multi ? set.notes?.[qiKey] : undefined;
    const typed = freeText?.trim() ?? "";
    if (kept && kept !== typed) freeText = typed ? `${kept}\n\n${typed}` : kept;
    else freeText = typed;
    if (freeText) picked.push(`Other: ${freeText}`);
    if (!picked.length || (!q.multi && picked.length > 1)) return "unknown";
    if (words.trim()) picked.push(`Other: ${words.trim()}`);
    // Card ux-answer-moves-card: was this question of an already answered set only asked back (clarify, or an "Other"
    // that asks back)? Then a real pick is the set's new answer time (its card moves on it).
    const wasBack = set.answered === true && askedBack(set, q);
    set.ownerAt = now;
    set.answers[q.id] = picked;
    addWord(set, q.id, { at: now, text: picked.join("; "), answer: true, ...(isOpenAnswer(picked) ? { open: true } : {}) });
    setAnswerCard(set, q);
    const real = !isOpenAnswer(picked);
    // A real answer ends an earlier ask-back on this question (a later stray comment is no new answer).
    if (real && set.clarify?.[q.id]) delete set.clarify[q.id];
    const refreshed = wasBack && real && !set.questions.some((x) => askedBack(set, x));
    if (refreshed) set.answeredAt = now;
    const via: AnswerVia = freeText?.trim() || words.trim() ? "other" : "pick";
    (set.responded ??= {})[qiKey] = { at: now, via };
    if (set.responseTimes) delete set.responseTimes[qiKey];

    const complete = set.questions.every((x) => set.answers[x.id]?.length);
    this.applyAnswerTransition(set, {
      via,
      now,
      answeredIndices: [qiKey],
      preserveExistingTime: true,
      forceRefreshTime: refreshed,
      complete,
    });

    if (complete) {
      this.sets.delete(set.setId);
      // Owner 2026-10-31 (card no-reask-answered): keep the answered set, so a later menu that asks the same is stopped.
      // A set already answered (every menu responded to) keeps that answer time: its card may have moved on it.
      this.closed.set(set.setId, {
        ...closedFields(set),
        answered: true,
        answeredAt: set.answeredAt ?? now,
        answerVia: via,
        answer: set.answer,
        status: "answered",
        answers: structuredClone(set.answers),
        closedAt: now,
        reason: "closed",
        edited: true,
      });
      this.prune(now, false);
      this.save();
      turboLog(
        { file: FILE, line: 670, fn: "AskStore.answer", channelId: set.channelId, cardId: set.card, label: "ask-answer" },
        "answer",
        { setId: set.setId, qid: q.id, via, complete: true, status: "answered", pointerCount: set.pointers?.length ?? 0 },
        `answered ask ${set.setId}`,
        this.hub,
      );
      turboState(
        {
          file: FILE,
          line: 679,
          fn: "AskStore.answer",
          machineId: "askApproval",
          actorId: `ask:${set.setId}`,
          channelId: set.channelId,
          cardId: set.card,
          prevState: "awaitingOwner",
          nextState: "answered",
          eventType: "OWNER_ANSWER",
        },
        this.hub,
      );
      return set;
    }
    this.save();
    turboLog(
      { file: FILE, line: 696, fn: "AskStore.answer", channelId: set.channelId, cardId: set.card, label: "ask-answer-partial" },
      "answerPartial",
      { setId: set.setId, qid: q.id, via, complete: false, status: set.status },
      undefined,
      this.hub,
    );
    return "partial";
  }

  /** The open question behind a customId prefix ("ask:<set>:<qi>"), or null. */
  question(customId: string, now = Date.now()): AskQuestion | null {
    this.prune(now);
    const m = customId.slice(ASK_PREFIX.length).match(/^([a-z0-9]+):(\d+)$/);
    return (m && this.sets.get(m[1]!)?.questions[Number(m[2])]) || null;
  }

  /**
   * Owner 2026-10-31 (card reply-answers-menu): a Discord reply to a menu message (or to any part of a long question)
   * answers that question like "✏️ Other". Returns its customId ("ask:<set>:<qi>") when the set is open and that
   * question has no answer yet; else null (the reply is then a normal message).
   */
  questionForReply(messageId: string, now = Date.now()): string | null {
    this.prune(now);
    for (const s of this.sets.values()) {
      const qi = this.questionAt(s, messageId);
      if (qi === undefined) continue;
      const q = s.questions[qi];
      if (!q || s.answers[q.id]?.length) return null;
      return AskStore.customId(s.setId, qi);
    }
    return null;
  }

  /** Open sets (newest first), optionally for one channel. Read-only copies. */
  openSets(channelId?: string, now = Date.now()): AskSet[] {
    this.prune(now);
    return [...this.sets.values()].filter((s) => !channelId || s.channelId === channelId).sort((a, b) => b.createdAt - a.createdAt).map((s) => structuredClone(s));
  }

  /** Owner 2026-10-27: sets answered in this channel in the last `withinMs` (for the no-re-ask check). */
  recentlyAnswered(channelId: string, withinMs = 24 * 3_600_000, now = Date.now()): ClosedSet[] {
    return [...this.closed.values()].filter((c) => c.channelId === channelId && c.answered && now - (c.answeredAt ?? c.closedAt) < withinMs);
  }

  /**
   * Owner 2026-10-31 (card no-reask-answered): every question the owner answered in the last `withinMs`, in any
   * channel: answered closed sets, and answered questions of sets that are still open.
   */
  answeredQuestions(withinMs = REASK_WINDOW_MS, now = Date.now()): AnsweredQuestion[] {
    this.prune(now);
    const out: AnsweredQuestion[] = [];
    const add = (s: AskSet | ClosedSet, q: AskQuestion, qi: number, answer: string[], at: number) => {
      if (now - at > withinMs) return;
      const messageId = s.messageIds?.[String(qi)] ?? Object.values(s.messageIds ?? {})[0];
      const card = answerCard(s, q.id);
      out.push({ id: q.id, question: q.question, options: q.options, ...(q.descriptions ? { descriptions: q.descriptions } : {}), answer, channelId: s.channelId, ...(messageId ? { messageId } : {}), answeredAt: at, ...(card ? { card } : {}) });
    };
    for (const c of this.closed.values()) {
      // Card autogrind-auto-decider (review): a bot auto-answer is no owner answer; a re-ask goes through the decider.
      if (!c.answered || c.cancelled || c.answerVia === "auto") continue;
      c.questions.forEach((q, qi) => add(c, q, qi, c.answers?.[q.id] ?? [], c.answeredAt ?? c.closedAt));
    }
    for (const s of this.sets.values())
      s.questions.forEach((q, qi) => {
        const r = s.responded?.[String(qi)];
        const picked = s.answers[q.id] ?? [];
        if (picked.length || r) add(s, q, qi, picked, r?.at ?? s.answeredAt ?? s.createdAt);
      });
    return out;
  }

  /** A closed/expired set, or null. */
  closedSet(setId: string): ClosedSet | null {
    return this.closed.get(setId) ?? null;
  }

  /** Card ux-button-janitor: every remembered closed/expired set (read-only copies), for the hourly button sweep. */
  closedSets(now = Date.now()): ClosedSet[] {
    this.prune(now);
    return [...this.closed.values()].map((c) => structuredClone(c));
  }

  /**
   * Owner 2026-10-31 (card needs-you-route-answered): ids of the bot answer messages that belong to the sets owning
   * these menu message ids. A card whose `q` links the answer text (not the menu itself) is then queued too.
   */
  answerIdsFor(menuIds: (string | null | undefined)[]): string[] {
    const ids = new Set(menuIds.filter((x): x is string => Boolean(x)));
    if (!ids.size) return [];
    const out = new Set<string>();
    for (const s of [...this.sets.values(), ...this.closed.values()]) {
      const mine = [...Object.values(s.messageIds ?? {}), ...(s.partIds ?? [])];
      if (mine.some((m) => ids.has(m))) for (const a of s.answerIds ?? []) out.add(a);
    }
    return [...out];
  }

  /**
   * Card ux-answer-moves-card (owner 2026-11-12): completely answered sets that name a tracker card, optionally only
   * those owning one of these message ids (menus, split parts, or the request they reply to). Cancelled sets and sets
   * with a question only asked back (clarify without a stored answer, or an "Other" that asks back) are not answers.
   * Card ask-folded-card-moves-on-answer: one row per card, also for each card the set stands for (standsFor). `held`:
   * another open question still waits for that card; it moves when the last of them is answered or closed.
   */
  answeredCards(messageIds?: (string | null | undefined)[]): AnsweredCard[] {
    const ids = messageIds ? new Set(messageIds.filter((x): x is string => Boolean(x))) : null;
    if (ids && !ids.size) return [];
    const out: AnsweredCard[] = [];
    const stillAsked = this.stillAsked();
    for (const s of [...this.sets.values(), ...this.closed.values()]) {
      // A card that got its own answer to every question it stood on here does not take this answer.
      const stood = [...new Set(s.questions.flatMap((q) => (s.standsFor?.[q.id] ?? []).filter((c) => !this.ownAnswer(s, q, c))))].filter((c) => c !== s.card);
      if (!(s.card || stood.length) || !s.answered || ("cancelled" in s && s.cancelled) || s.questions.some((q) => askedBack(s, q))) continue;
      if (this.autoGate(s)) continue;
      const menuIds = Object.values(s.messageIds ?? {});
      const src = s.sourceId ?? s.relay?.messageId; // card fm-asks-never-in-firstmate: a moved menu's request is its relay message
      if (ids && ![...menuIds, ...(s.folded ?? []), ...(s.partIds ?? []), ...(src ? [src] : [])].some((m) => ids.has(m))) continue;
      const at = s.answeredAt ?? ("closedAt" in s ? s.closedAt : s.createdAt);
      // An applied mark older than the answer (a real answer after an ask-back) belongs to the earlier answer.
      const row = (card: string, applied?: number, held = false) => out.push({ setId: s.setId, card, at, menuIds, ...(s.folded ? { folded: [...s.folded] } : {}), ...(held ? { held } : {}), ...(applied && applied >= at ? { applied } : {}) });
      if (s.card) row(s.card, s.applied);
      for (const c of stood) row(c, s.appliedCards?.[c], stillAsked.has(c));
    }
    return out;
  }

  /** Card ux-answer-moves-card: the bot moved this set's card, or `card` it stands for, on its answer at `at`. */
  markApplied(setId: string, at: number, card?: string): void {
    const s = this.sets.get(setId) ?? this.closed.get(setId);
    if (!s) return;
    const stood = card !== undefined && card !== s.card;
    if (((stood ? s.appliedCards?.[card] : s.applied) ?? 0) >= at) return;
    if (stood) (s.appliedCards ??= {})[card] = at;
    else s.applied = at;
    this.save();
  }

  /** Why a set id is unknown, and how old it is (for the late-tap label). Null when the set is still open. */
  lateKind(setId: string, now = Date.now()): { kind: LateKind; ageMs?: number } | null {
    this.prune(now);
    if (this.sets.has(setId)) return null;
    const c = this.closed.get(setId);
    const t = c?.createdAt ?? setIdTime(setId, now);
    const ageMs = t !== null && t !== undefined ? now - t : undefined;
    if (c) return { kind: c.reason === "expired" ? "expired" : "closed", ageMs };
    // Not remembered: older than the TTL in force when it was posted → it expired; else it was lost.
    return { kind: ageMs !== undefined && ageMs > OLD_ASK_TTL_MS ? "expired" : "lost", ageMs };
  }

  /** Card sweep (POST /asks/close): close open sets; the caller edits their messages. Returns the ids closed. */
  close(setIds: string[], reason: ClosedSet["reason"] = "closed", now = Date.now()): string[] {
    const done: string[] = [];
    for (const id of setIds) {
      const s = this.sets.get(id);
      if (!s) continue;
      this.sets.delete(id);
      const status: AskStatus = s.answered
        ? (s.status ?? "answered")
        : reason === "cancelled"
          ? "cancelled"
          : reason === "expired"
            ? "expired"
            : reason === "asked-again"
              ? "superseded"
              : "closed";
      this.closed.set(id, { ...closedFields(s), status, closedAt: now, reason, edited: true });
      done.push(id);
      turboLog(
        { file: FILE, line: 808, fn: "AskStore.close", channelId: s.channelId, cardId: s.card, label: "ask-close" },
        "close",
        { setId: id, reason, status, answered: Boolean(s.answered), pointerCount: s.pointers?.length ?? 0 },
        undefined,
        this.hub,
      );
      turboState(
        {
          file: FILE,
          line: 816,
          fn: "AskStore.close",
          machineId: "askApproval",
          actorId: `ask:${id}`,
          channelId: s.channelId,
          cardId: s.card,
          prevState: "awaitingOwner",
          nextState: status,
          eventType: reason === "asked-again" ? "SUPERSEDE" : reason === "cancelled" ? "CANCEL" : reason === "expired" ? "EXPIRE" : "CHROME_FINALIZED",
        },
        this.hub,
      );
    }
    if (done.length) {
      this.prune(now, false);
      this.save();
    }
    return done;
  }

  /**
   * Owner 2026-10-25 (card answered-clears-needs): ANY owner response to a menu closes it for the boards at once, even
   * when the work is not done: a Discord reply to the menu or to the request it answers (`messageIds`), a ✅ reaction,
   * a late tap. Closed/expired sets count too (late answers). `saidAt`: when he wrote it, if that was before now. Only messages that point at the menu count; unrelated
   * text in the same channel does not (one channel holds menus of many topics). Returns the set ids marked.
   */
  markAnswered(messageIds: (string | null | undefined)[], via: AnswerVia, now = Date.now(), text?: string, reanswered?: string[], saidAt = now): string[] {
    // Card noreask-clarify: a reply that asks back or defers still clears the boards (Chief owes the next step), but its
    // questions are not "answered" for the no-re-ask filters: the follow-up menu that asks them again must post.
    const asksBack = text !== undefined && leavesOpen(text);
    this.prune(now);
    const mids = new Set(messageIds.filter((x): x is string => Boolean(x)));
    const marked: string[] = [];
    let touched = false;
    const visit = (s: AskSet | ClosedSet, open: boolean) => {
      const qmids = Object.entries(s.messageIds ?? {});
      const src = s.sourceId ?? s.relay?.messageId; // card fm-asks-never-in-firstmate (review F6)
      // A spoken or typed text that the judge matched to an option: answer() stored the option he meant.
      if (via !== "voice" && via !== "text" && this.noteWords(s, mids, text, saidAt, via, !asksBack && (open || !s.answered))) touched = true;
      const all = src !== undefined && mids.has(src);
      const hit = all ? qmids.map(([k]) => k) : qmids.filter(([, v]) => mids.has(v)).map(([k]) => k);
      if (!hit.length && !all && !this.refersTo(s, mids)) return;
      // The bot's own turn for an answer just recorded is no new owner action: main.ts sends those with via late, voice
      // and text (a real late tap calls touch() itself), or right after the answer.
      const answeredMs = Math.max(s.answeredAt ?? 0, "closedAt" in s ? s.closedAt : 0);
      const echo = !open && s.answered === true && (via === "late" || via === "voice" || via === "text" || now - answeredMs <= ANSWER_ECHO_MS);
      if (!echo && s.ownerAt !== now) {
        s.ownerAt = now;
        touched = true;
      }
      if (!hit.length && !all) return;
      // Card voice-answer-closes-menu (owner 2026-10-31): one answer per set. A set already closed as answered is not
      // answered again by a later free-text comment or a later late tap; only the bot's own turn for that same answer
      // (via "late", within ANSWER_ECHO_MS) still counts, so its cards are queued once. A set closed only by asking back
      // (card noreask-clarify) still takes the real answer.
      if (!open && s.answered && !Object.keys(s.clarify ?? {}).length && !((via === "late" || via === "voice" || via === "text") && now - (s.answeredAt ?? 0) <= ANSWER_ECHO_MS)) return;
      // Asked back: flag the questions without a stored answer. Any later response that does not ask back clears it.
      let cleared = false;
      const turned: string[] = []; // an ask-back starts or ends: the response has a new time (card ask-fold-newer-answer-wins)
      for (const k of hit) {
        const q = s.questions[Number(k)];
        if (!q) continue;
        const stored = open ? (s as AskSet).answers[q.id] : (s as ClosedSet).answers?.[q.id];
        if (asksBack && !stored?.length) {
          (s.clarify ??= {})[q.id] = text!.trim().slice(0, 500);
          turned.push(k);
        }
        // A late batch carries no text (its ✏️ text was checked in useLostTap); it does not clear the flag.
        else if (!asksBack && !(via === "late" && text === undefined) && s.clarify?.[q.id]) {
          delete s.clarify[q.id];
          if (!stored?.length) setAnswerCard(s, q); // a copied pick stays stored, and so does its source card
          cleared = true;
          turned.push(k);
        }
      }
      for (const k of turned) (s.responseTimes ??= {})[k] = { at: now };
      if (open) {
        const o = s as AskSet;
        for (const k of hit) (o.responded ??= {})[k] ??= { at: now, via };
        const allResponded = o.questions.every((q, i) => o.answers[q.id]?.length || o.responded?.[String(i)]);
        if (!allResponded) {
          this.applyAnswerTransition(o, {
            via,
            now,
            answerText: asksBack ? undefined : text,
            answeredIndices: hit,
            complete: false,
          });
          marked.push(s.setId);
          return;
        }
      }
      // Card ux-answer-moves-card: the real answer after an ask-back is the answer time (the card moves on it), and the
      // caller learns about it (`reanswered`): the set was already logged as answered by the ask-back.
      const re = s.answered === true && cleared && !Object.keys(s.clarify ?? {}).length;
      if (!s.answered || re) {
        this.applyAnswerTransition(s, {
          via,
          now,
          answerText: asksBack ? undefined : text,
          answeredIndices: hit,
          preserveExistingTime: !re,
          forceRefreshTime: re,
          complete: true,
        });
      } else if (!asksBack && text?.trim() && !s.answer) {
        s.answer = text.trim();
      }
      if (re) reanswered?.push(s.setId);
      marked.push(s.setId);
    };
    for (const s of this.sets.values()) visit(s, true);
    for (const c of this.closed.values()) visit(c, false);
    if (touched && !marked.length) this.save();
    if (marked.length) {
      this.save();
      turboLog(
        { file: FILE, line: 910, fn: "AskStore.markAnswered", label: "ask-mark-answered" },
        "markAnswered",
        { setIds: marked, via, asksBack, reanswered: reanswered?.length ?? 0 },
        `marked ${marked.length} ask set(s) answered via ${via}`,
        this.hub,
      );
      for (const setId of marked) {
        const rec = this.sets.get(setId) ?? this.closed.get(setId);
        if (rec) {
          turboState(
            {
              file: FILE,
              line: 922,
              fn: "AskStore.markAnswered",
              machineId: "askApproval",
              actorId: `ask:${setId}`,
              channelId: rec.channelId,
              cardId: rec.card,
              prevState: "awaitingOwner",
              nextState: rec.status ?? (rec.answered ? "answered" : "partial"),
              eventType: "OWNER_ANSWER",
              stateContext: { via, answered: Boolean(rec.answered), pointerStale: this.pointerStale(setId) },
            },
            this.hub,
          );
        }
      }
    }
    return marked;
  }

  /**
   * Card voice-answer-closes-menu (owner 2026-10-31): one ask posted as copies in several channels (same questions and
   * options, created within COPY_WINDOW_MS) closes together. When set `setId` is answered, every open copy is closed as
   * answered with the same answers. Returns the copies closed (their menus need the edit).
   */
  closeCopies(setId: string, now = Date.now()): ClosedSet[] {
    const src = this.sets.get(setId) ?? this.closed.get(setId);
    if (!src?.answered) return []; // half open: answerRepeats fills its answers, the rest is still a question
    const sig = askSignature(src.questions);
    const answers = "answers" in src ? structuredClone(src.answers ?? {}) : {};
    const srcAnswerText = src.answer;
    const out: ClosedSet[] = [];
    for (const s of [...this.sets.values()]) {
      if (s.setId === setId || Math.abs(s.createdAt - src.createdAt) > COPY_WINDOW_MS || askSignature(s.questions) !== sig) continue;
      if (s.channelId !== src.channelId && !s.card && s.questions.every((q) => isAutoQuestion(q.id))) continue;
      // Card reask-card-gate-cross-card: the same text on two cards is two decisions; the text of an owner-gate menu names its card.
      if (s.card && src.questions.some((q) => !isCardGateQuestion(q.question) && (answerCard(src, q.id) ?? s.card) !== s.card)) continue;
      // Card ask-menu-stands-for-cards: this copy also waits for another card.
      if (s.questions.some((q, i) => !coversStood(answerCard(src, src.questions[i]!.id), s, q.id))) continue;
      // Card ask-fold-newer-answer-wins: the owner answered differently on this copy; answerRepeats fills only its open questions.
      if (hasOwnAnswer(s, src) || s.questions.some((_q, i) => askedBackSince(s, i, responseTime(src, i)?.at ?? src.answeredAt ?? now))) continue;
      this.sets.delete(s.setId);
      const copyAnswers = structuredClone(answers);
      const c: ClosedSet = { ...closedFields(s), answers: copyAnswers, closedAt: now, reason: "closed", edited: true };
      s.questions.forEach((q, i) => {
        const from = src.questions[i]!, word = src.ownerSaid?.[from.id]?.some((w) => w.answer) ? null : answerWord(src, from);
        setAnswerCard(c, q, answerCard(src, from.id));
        for (const w of [...(word ? [word] : []), ...(src.ownerSaid?.[from.id] ?? [])]) addWord(c, q.id, w);
        const time = responseTime(src, i);
        if (time && copyAnswers[q.id]?.length) (c.responseTimes ??= {})[String(i)] = { at: time.at, copy: true };
      });
      const auto = "answerVia" in src && src.answerVia === "auto"; // the copy of the bot's answer is no answer of his
      this.applyAnswerTransition(c, {
        via: auto ? "auto" : "copy",
        auto,
        now,
        answerText: Object.keys(copyAnswers).length ? undefined : srcAnswerText,
        complete: true,
      });
      this.closed.set(s.setId, c);
      out.push(c);
    }
    if (out.length) {
      this.prune(now, false);
      this.save();
    }
    return out;
  }

  /**
   * Owner 2026-11-10: one answer covers every open repeat of the same question (repeatKey), whenever it was asked.
   * Open sets get the answer filled in; a set whose questions are then all answered closes as answered ("copy").
   * Returns the sets closed (their menus need the edit) and the sets only filled in. `unsent`: the closed ones with an
   * answer of their own (hasOwnAnswer), which the job that asked has not seen: a half-open menu sends no turn.
   */
  answerRepeats(setId: string, now = Date.now()): { closed: ClosedSet[]; filled: AskSet[]; unsent: ClosedSet[] } {
    const src = this.sets.get(setId) ?? this.closed.get(setId);
    // Card autogrind-auto-decider (review): a bot auto-answer never fills another (maybe owner-gated) menu.
    if (!src || ("answerVia" in src && src.answerVia === "auto")) return { closed: [], filled: [], unsent: [] };
    const given = new Map<string, { answer: string[]; card?: string; at: number; word: OwnerWord | null }>();
    const ans = ("answers" in src ? src.answers : undefined) ?? {};
    // Card ux-reask-loop-break: an answer that only asks back, defers or complains answers no repeat either.
    for (const [i, q] of src.questions.entries())
      if (ans[q.id]?.length && !isOpenAnswer(ans[q.id]!)) given.set(repeatKey(q, src.card, src.channelId), { answer: ans[q.id]!, card: answerCard(src, q.id), at: responseTime(src, i)?.at ?? src.answeredAt ?? src.createdAt, word: answerWord(src, q) });
    if (!given.size) return { closed: [], filled: [], unsent: [] };
    const closed: ClosedSet[] = [];
    const filled: AskSet[] = [];
    for (const s of [...this.sets.values()]) {
      if (s.setId === setId) continue;
      let hit = false;
      for (const [qi, q] of s.questions.entries()) {
        // Card ux-reask-loop-break: a menu the loop breaker reposted, or a marked-new question reached only by the stable
        // id key, is a fresh decision; the earlier answer does not fill it.
        if (s.reposted?.includes(q.id) || (saysNew(q.question) && !src.questions.some((x) => x.question === q.question))) continue;
        if (staleAuto(src, q, s.createdAt)) continue;
        const key = repeatKey(q, s.card, s.channelId);
        const a = given.get(key);
        // Card ask-fold-newer-answer-wins: the owner asked back here after that answer, so the question stays open.
        if (a && askedBackSince(s, qi, a.at)) continue;
        // Card ask-menu-stands-for-cards: the owner answered for one card; this menu also waits for another.
        if (a && sameAsk(key, a.card, s.card) && coversStood(a.card, s, q.id) && !s.answers[q.id]?.length) {
          s.answers[q.id] = structuredClone(a.answer);
          if (a.word) addWord(s, q.id, a.word);
          setAnswerCard(s, q, a.card);
          (s.responseTimes ??= {})[String(qi)] = { at: a.at, copy: true };
          hit = true;
        }
      }
      if (!hit) continue;
      if (s.questions.every((x) => s.answers[x.id]?.length)) {
        this.sets.delete(s.setId);
        const c: ClosedSet = { ...closedFields(s), answers: structuredClone(s.answers), closedAt: now, reason: "closed", edited: true };
        this.applyAnswerTransition(c, { via: "copy", now, complete: true });
        this.closed.set(s.setId, c);
        closed.push(c);
      } else filled.push(structuredClone(s));
    }
    if (closed.length) this.prune(now, false);
    if (closed.length || filled.length) this.save();
    return { closed, filled, unsent: closed.filter((c) => hasOwnAnswer(c, src)) };
  }

  /** Owner 2026-11-10: every answered set (any channel, any age), for the never-re-ask check. */
  answeredSets(): ClosedSet[] {
    // Card autogrind-auto-decider (review): auto-answered sets are no owner answers (a re-ask meets the decider again).
    return [...this.closed.values()].filter((c) => c.answered && !c.cancelled && c.answerVia !== "auto");
  }

  /**
   * Owner 2026-11-10 (card ask-answer-once): close duplicate open copies already in the store. Answered questions fill
   * their open repeats (answerRepeats); open sets that ask the very same questions keep the oldest, the rest close.
   * Card ask-fold-newer-answer-wins: a later one stays instead when only it holds the owner's newest responses. When both
   * hold a response the other one lacks, both stay (keepsResponses).
   */
  sweepRepeats(now = Date.now()): { closed: ClosedSet[]; duplicates: ClosedSet[]; filled: AskSet[]; unsent: ClosedSet[] } {
    const closed: ClosedSet[] = [];
    const unsent: ClosedSet[] = [];
    const filledById = new Map<string, AskSet>();
    const record = (r: { closed: ClosedSet[]; filled: AskSet[]; unsent: ClosedSet[] }) => {
      closed.push(...r.closed);
      unsent.push(...r.unsent);
      for (const f of r.filled) filledById.set(f.setId, f);
    };
    for (const c of [...this.closed.values()]) if (c.answered && !c.cancelled) record(this.answerRepeats(c.setId, now));
    for (const s of [...this.sets.values()]) if (Object.values(s.answers).some((a) => a?.length) && this.sets.has(s.setId)) record(this.answerRepeats(s.setId, now));
    const seen: { set: AskSet; keys: string[] }[] = []; // the sets kept
    const duplicates: ClosedSet[] = [];
    // A set without a posted menu (failed send, unread voice offer) never wins over one the owner can tap.
    const posted = (s: AskSet) => (Object.keys(s.messageIds ?? {}).length ? 0 : 1);
    const openOf = (s: AskSet) => s.questions.filter((q) => !s.answers[q.id]?.length);
    const keyOf = (s: AskSet, q: AskQuestion) => repeatKey(q, s.card, s.channelId);
    const foldInto = (s: AskSet, keep: AskSet) => {
      for (const q of s.questions)
        for (const x of keep.questions) if (keyOf(keep, x) === keyOf(s, q)) this.standFor(keep.setId, x.id, cardsOn(s, q.id).filter((c) => !this.ownAnswer(s, q, c)));
      this.fold(s.setId, keep.setId);
      this.sets.delete(s.setId);
      const c: ClosedSet = { ...closedFields(s), answered: false, closedAt: now, reason: "asked-again", edited: true };
      this.closed.set(s.setId, c);
      duplicates.push(c);
    };
    const sameIn = (s: AskSet, keep: AskSet) => (q: AskQuestion, p: AskQuestion) => keyOf(s, q) === keyOf(keep, p) && mayRepeat(q, p);
    const repeats = (s: AskSet, keep: AskSet) => {
      const same = sameIn(s, keep);
      // Card ask-menu-stands-for-cards: a menu that also waits for another card is no duplicate of one card's menu.
      return s.questions.every((q) => coversStood(keep.card, s, q.id)) && openOf(s).every((q) => sameAsk(keyOf(s, q), keep.card, s.card) && keep.questions.some((p) => same(q, p)))
        && openOf(keep).every((p) => s.questions.some((q) => same(q, p)));
    };
    // The menu the owner works on goes before a copy that only got its answers from there.
    const inUse = (s: AskSet) => (respondedHere(s) ? 0 : 1);
    for (const s of [...this.sets.values()].sort((a, b) => posted(a) - posted(b) || inUse(a) - inUse(b) || a.createdAt - b.createdAt)) {
      const open = openOf(s);
      if (!open.length || s.answered) continue; // answered by a reaction or reply: it holds no pick, but it is not open
      // A question with a typed ask-back holds no answer, but the other menu can hold one: also match without it.
      const keys = [open, open.filter((q) => !s.clarify?.[q.id])].filter((qs) => qs.length).map((qs) => qs.map((q) => keyOf(s, q)).sort().join("|"));
      const kept = seen.filter((k) => k.keys.some((x) => keys.includes(x)) && repeats(s, k.set));
      const keep = kept.find((k) => keepsResponses(s, k.set, sameIn(s, k.set)));
      if (keep) { foldInto(s, keep.set); continue; }
      for (const k of posted(s) ? [] : kept) if (repeats(k.set, s) && keepsResponses(k.set, s, sameIn(k.set, s))) { foldInto(k.set, s); seen.splice(seen.indexOf(k), 1); }
      seen.push({ set: s, keys });
    }
    if (duplicates.length) {
      this.prune(now, false);
      this.save();
    }
    const closedIds = new Set([...closed, ...duplicates].map((c) => c.setId));
    const filled = [...filledById.values()].filter((f) => !closedIds.has(f.setId) && this.sets.has(f.setId));
    return { closed, duplicates, filled, unsent };
  }

  /**
   * Card needsyou-catch-all-questions: the set's menus cannot be reached (channel gone, message deleted, send failed).
   * The same set moves to `channelId`; the caller posts the returned questions and records them. In the same channel only
   * questions without a message are posted again. Returns the question indexes and the old message ids, or null when the set is closed, answered or already posted again MAX_REPOSTS times.
   */
  rehome(setId: string, channelId: string): { set: AskSet; open: number[]; old: string[] } | null {
    const s = this.sets.get(setId);
    if (!s || s.answered || (s.reposts ?? 0) >= MAX_REPOSTS) return null;
    const open = s.questions.flatMap((q, i) => (s.answers[q.id]?.length || s.responded?.[String(i)] || (s.channelId === channelId && s.messageIds?.[String(i)]) ? [] : [i]));
    if (!open.length) return null;
    const old = open.map((i) => s.messageIds?.[String(i)]).filter((x): x is string => !!x);
    for (const i of open) {
      const mid = s.messageIds?.[String(i)];
      if (mid) this.dropId(s, mid, s.questions[i]!);
      delete s.messageIds?.[String(i)];
    }
    if (s.channelId !== channelId) { delete s.sourceId; delete s.relay; s.partIds = []; }
    s.channelId = channelId;
    this.save();
    return { set: s, open, old };
  }
  /** The set's menus were posted again (a failed send does not count toward MAX_REPOSTS). */
  countRepost(setId: string): void {
    const s = this.sets.get(setId);
    if (!s) return;
    s.reposts = (s.reposts ?? 0) + 1;
    this.save();
  }

  /** Card ask-fold-relinks-cards: the cards that link the lost message `mid` get the link of its next one (foldrelink.ts). */
  private dropId(s: AskSet, mid: string, q: AskQuestion): void {
    s.folded = [...new Set([...(s.folded ?? []), mid])];
    (s.dropped ??= {})[mid] = q.id;
  }

  /** A menu message was deleted in Discord: the open question loses its message id, so the audit posts it again. */
  dropMessage(messageId: string): string | null {
    for (const s of this.sets.values())
      for (const [qi, mid] of Object.entries(s.messageIds ?? {})) if (mid === messageId && !s.answered) {
        delete s.messageIds![qi];
        this.dropId(s, mid, s.questions[Number(qi)]!);
        this.save();
        return s.setId;
      }
    return null;
  }

  /** Expired sets whose menus still need the "⌛ Expired · 🔁 Ask again" edit. */
  unedited(now = Date.now()): ClosedSet[] {
    this.prune(now);
    return [...this.closed.values()].filter((c) => c.reason === "expired" && !c.edited);
  }

  markEdited(setId: string): void {
    const c = this.closed.get(setId);
    if (!c || c.edited) return;
    c.edited = true;
    this.save();
  }

  /** Card ux-one-menu-per-card: old menu message `messageId` now links to `url` (see ClosedSet.moved). */
  markMoved(setId: string, messageId: string, url: string): void {
    const c = this.closed.get(setId);
    if (!c) return;
    (c.moved ??= {})[messageId] = url;
    this.save();
  }

  /** Card ux-one-menu-per-card: closed sets of one card asked since `since` (read-only copies), for each ask post. */
  closedForCard(card: string, since: number): ClosedSet[] {
    return [...this.closed.values()].filter((c) => c.card === card && c.createdAt >= since).map((c) => structuredClone(c));
  }

  /** 🔁 Ask again: forget the closed set (its menus get re-posted as a new set). */
  forgetClosed(setId: string): void {
    if (this.closed.delete(setId)) this.save();
  }

  /**
   * Card autogrind-auto-decider: the bot answers every question of an open set itself (answers by question id). The
   * set closes as answered with answerVia "auto" and autoTurn "pending". Returns the closed set, or null when the set
   * is unknown or an answer is missing.
   */
  answerAuto(setId: string, answers: Record<string, string[]>, now = Date.now()): ClosedSet | null {
    const set = this.sets.get(setId);
    if (!set || !set.questions.every((q) => answers[q.id]?.length)) return null;
    set.answers = structuredClone(answers);
    this.applyAnswerTransition(set, {
      via: "auto",
      now,
      answeredIndices: set.questions.map((_q, i) => String(i)),
      auto: true,
      complete: true,
    });
    this.sets.delete(setId);
    const c: ClosedSet = {
      ...closedFields(set),
      answered: true,
      answeredAt: now,
      answerVia: "auto",
      answer: set.answer,
      status: "autoAnswered",
      answers: structuredClone(answers),
      closedAt: now,
      reason: "closed",
      edited: true,
      autoTurn: "pending",
    };
    this.closed.set(setId, c);
    this.prune(now, false);
    this.save();
    turboLog(
      { file: FILE, line: 1014, fn: "AskStore.answerAuto", channelId: set.channelId, cardId: set.card, label: "ask-answer-auto" },
      "answerAuto",
      { setId, channelId: set.channelId, card: set.card, status: "autoAnswered" },
      undefined,
      this.hub,
    );
    turboState(
      {
        file: FILE,
        line: 1022,
        fn: "AskStore.answerAuto",
        machineId: "askApproval",
        actorId: `ask:${setId}`,
        channelId: set.channelId,
        cardId: set.card,
        prevState: "evaluating",
        nextState: "autoAnswered",
        eventType: "AUTO_DECIDE_PICK",
      },
      this.hub,
    );
    return c;
  }

  /** Card autogrind-auto-decider: the auto answer turn of this set was handed over ("sent"), or failed ("pending"). */
  markAutoTurnSent(setId: string, sent = true): void {
    const c = this.closed.get(setId);
    if (!c?.autoTurn || c.autoTurn === (sent ? "sent" : "pending")) return;
    c.autoTurn = sent ? "sent" : "pending";
    this.save();
  }

  /** Card autogrind-auto-decider: auto-answered sets whose turn was not handed over yet (closed within `maxAgeMs`). */
  pendingAutoTurns(now = Date.now(), maxAgeMs = 60 * 60_000): ClosedSet[] {
    return [...this.closed.values()].filter((c) => c.autoTurn === "pending" && now - c.closedAt <= maxAgeMs);
  }

  private isProtectedClosed(c: ClosedSet, now: number): boolean {
    if (c.reason === "expired" && !c.edited) return true;
    if (c.autoTurn === "pending") return true;
    if ((c.pointers?.length ?? 0) > 0) return true;
    // Keep sets closed within OLD_ASK_TTL_MS (24h) so buttonjanitor retries, ONE_MENU_WINDOW_MS, and lateKind stay intact.
    if (now - c.closedAt < OLD_ASK_TTL_MS) return true;
    // Keep owner-answered sets within REASK_WINDOW_MS (7d) so no-reask-answered and answeredQuestions never drop recent answers.
    const isOwnerAnswered = Boolean(c.answered && !c.cancelled && c.answerVia !== "auto");
    if (isOwnerAnswered && now - (c.answeredAt ?? c.closedAt) < REASK_WINDOW_MS) return true;
    if ((c.cancelled || c.ownerSaid) && now - c.closedAt < REASK_WINDOW_MS) return true; // his no (card gate-menu-auto-approve)
    // Card needsyou-catch-all-questions: a question that ended without an answer stays traceable for 14 days.
    if (!c.answered && !c.cancelled && now - c.closedAt < UNANSWERED_KEEP_MS) return true;
    return false;
  }

  private prune(now: number, saveOnChange = true): void {
    let changed = false;
    for (const [k, s] of this.sets)
      // Card needsyou-catch-all-questions (owner 2026-12-23): an unanswered question never expires.
      if (s.answered && now - (s.answeredAt ?? s.createdAt) > ASK_TTL_MS) {
        this.sets.delete(k);
        const status: AskStatus = s.answered ? (s.status ?? "answered") : "expired";
        this.closed.set(k, { ...closedFields(s), status, closedAt: now, reason: "closed", edited: true });
        changed = true;
        turboWarn(
          { file: FILE, line: 1061, fn: "AskStore.prune", channelId: s.channelId, cardId: s.card, label: "ask-expire" },
          "expire",
          { setId: k, channelId: s.channelId, card: s.card, ageMs: now - s.createdAt, status },
          `expired ask ${k}`,
          this.hub,
        );
        turboState(
          {
            file: FILE,
            line: 1069,
            fn: "AskStore.prune",
            machineId: "askApproval",
            actorId: `ask:${k}`,
            channelId: s.channelId,
            cardId: s.card,
            prevState: "awaitingOwner",
            nextState: status,
            eventType: "EXPIRE",
          },
          this.hub,
        );
      }
    for (const [k, c] of this.closed)
      if (now - c.closedAt > CLOSED_KEEP_MS) {
        this.closed.delete(k);
        changed = true;
      }
    if (this.closed.size > this.maxClosedSets) {
      const evictable: Array<{ key: string; tier: number; closedAt: number }> = [];
      for (const [k, c] of this.closed) {
        if (this.isProtectedClosed(c, now)) continue;
        const isOwnerAnswered = Boolean(c.answered && !c.cancelled && c.answerVia !== "auto");
        // Tier 0: auto-answered, superseded, or unanswered expired; Tier 1: owner-answered (>7d old) or cancelled by the
        // owner (his no: mc-autoclear _refused reads both, card gate-menu-auto-approve).
        evictable.push({ key: k, tier: isOwnerAnswered || c.cancelled ? 1 : 0, closedAt: c.closedAt });
      }
      evictable.sort((a, b) => a.tier - b.tier || a.closedAt - b.closedAt);
      const toDrop = Math.min(this.closed.size - this.maxClosedSets, evictable.length);
      for (let i = 0; i < toDrop; i++) {
        this.closed.delete(evictable[i]!.key);
        changed = true;
      }
    }
    if (changed && saveOnChange && this.file) this.save();
  }
}
