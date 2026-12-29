/**
 * Card needsyou-catch-all-questions (owner 2026-12-23: "Nothing should ever be missing from needs you"): what the bot does
 * itself so every open owner question can be answered: posts a menu for a card step without one, posts an unreachable
 * menu again, asks about an expired secret form, watches sign-ins, and guards POST /asks/close.
 * Extracted from src/main.ts with explicit dependencies, so each path is tested without Discord.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AskQuestion, type AskSet, type AskStore, askedBack, type ClosedSet, isAutoQuestion, MAX_REPOSTS } from "../ask/ask.ts";
import { autoQuestionText, sameQuestion, withOwnerMenu } from "../ask/askgate.ts";
import { cardsOn } from "../ask/ask-repeat.ts";
import { closeRefusal, handedOver, replacedBy } from "../ask/closeguard.ts";
import { ONE_MENU_MIN_SIMILARITY, questionSimilarity } from "../ask/onemenu.ts";
import { expiredQuestion, PostLimiter, stepQuestion } from "../ask/stepmenu.ts";
import { messageIdOf, OWNER_STATES } from "../board/queued.ts";
import { type ChanInfo, type McItem, isTradingCard, type OwnerStep, stepId } from "../board/needsyou.ts";
import { LOCKS_CMD, ownerStepRows, parseLocks, shownChannels, type SignInLock, SignInWatch, type StepSources } from "../board/ownersteps.ts";
import { foldTargets } from "../board/foldrelink.ts";

export { cancelLinks, relinkFolded } from "../board/foldrelink.ts"; // main.ts is at its import limit

export type OwnerQuestionDeps = {
  asks: AskStore;
  guildId: string;
  chiefId: string;
  authDropsId: string;
  /** Channel for trading menus whose own channel is gone: trading text never moves to another kind of channel. */
  tradingId?: string;
  mcDir: string;
  stateDir: string;
  items: () => McItem[];
  chanInfo: (id: string) => Promise<ChanInfo>;
  /** The card's job channel, else its stack thread. */
  cardChannel: (card: string) => string | null;
  /** Post a new menu past the auto-decider and the repeat filters; the message id, or null. */
  ask: (channelId: string, q: AskQuestion, card?: string) => Promise<string | null>;
  /** Post question `qi` of an existing set again; its menu message id. */
  resend: (channelId: string, set: AskSet, qi: number) => Promise<string>;
  /** Remove the buttons of closed sets and add one line. */
  strip: (setIds: string[], line: string) => Promise<void>;
  /** `mc q <card> <url>`. */
  link: (card: string, url: string) => Promise<void>;
  /** Link the cards of folded duplicates to the kept menus (foldrelink.ts); the card ids written. */
  relinkFolded: (beforeMove?: boolean) => Promise<string[]>;
  /** An owner message by link: its text and time, or null when it is not the owner's. */
  ownerMessage: (url: string) => Promise<{ text: string; at: number } | null>;
  /** True when the text answers the set's question (textanswer.ts matchMenuAnswer). */
  answers: (text: string, set: AskSet) => Promise<boolean>;
  /** A set that is being read out in a voice call. */
  voiceSet: () => string | undefined;
  /** One shell command per host; null when the host did not answer. */
  hosts: { machine: string; run: (cmd: string) => Promise<string | null> }[];
  say: (channelId: string, text: string) => Promise<{ channelId: string; messageId: string; link: string } | null>;
  edit: (r: { channelId: string; messageId: string }, text: string) => Promise<void>;
  changed: () => void;
  /** Chief, a stack thread or a job channel: its posts talk to the owner. */
  jobChannel: (id: string) => boolean;
  /** Channels of detached local models: plain chats without menus. */
  chatOnly: (id: string) => boolean;
  /** Sets were closed: their pointer lines go. */
  closed: () => void;
  /** Discord says the message does not exist (10008). */
  messageGone: (channelId: string, messageId: string) => Promise<boolean>;
  log: (s: string) => void;
  now?: () => number;
};

export class OwnerQuestions {
  private stepLimit = new PostLimiter(90_000);
  private repostLimit = new PostLimiter(0);
  private signIns: SignInWatch;
  constructor(private d: OwnerQuestionDeps) {
    this.signIns = new SignInWatch({
      file: join(d.stateDir, "signins.json"),
      read: async () => {
        const out = new Map<string, SignInLock[]>();
        await Promise.all(d.hosts.map(async (h) => { const t = await h.run(LOCKS_CMD); if (t !== null) out.set(h.machine, parseLocks(h.machine, t)); }));
        return out;
      },
      send: (text) => d.say(d.authDropsId, text),
      edit: d.edit,
      log: d.log,
      now: d.now,
    });
  }
  private now(): number { return (this.d.now ?? Date.now)(); }
  private url(channelId: string, messageId: string): string { return `https://discord.com/channels/${this.d.guildId}/${channelId}/${messageId}`; }

  /** Live owner steps that are no ask menu. */
  steps(s: Omit<StepSources, "guildId" | "signins">): OwnerStep[] {
    return ownerStepRows({ ...s, guildId: this.d.guildId, signins: this.signIns.steps() });
  }
  /** The same steps with the text of every channel `canShow` allows. */
  async shownSteps(s: Omit<StepSources, "guildId" | "signins" | "hidden">, canShow: (channelId: string) => Promise<boolean>): Promise<OwnerStep[]> {
    const shown = await shownChannels(s, canShow);
    return this.steps({ ...s, hidden: (id) => !shown.has(id) });
  }
  async syncSignIns(): Promise<void> {
    if (await this.signIns.sync()) this.d.changed();
  }

  /** The first of these channels that exists and is not archived (`tradingOnly`: and is a trading channel). */
  private async liveChannel(ids: (string | null | undefined)[], tradingOnly = false): Promise<string | null> {
    for (const id of ids) {
      const info = id ? await this.d.chanInfo(id) : null;
      if (info && !info.gone && !info.archived && (info.trading || !tradingOnly)) return id!;
    }
    return null;
  }

  /** Kill switch: this file turns off the checks added on 2026-12-23 (bot-run answers, posts without pane/card). */
  private plainOff(): boolean { return existsSync(join(this.d.stateDir, "plain-questions.off")); }
  isJobTalk(id: string, parentId?: string | null): boolean {
    return !this.plainOff() && [id, parentId].some((x) => !!x && this.d.jobChannel(x));
  }
  /**
   * The final answer of a bot run in a channel (`ids`: the channel and its parent), with a menu when it asks the owner in
   * plain text. In a chat channel only the owner knows the answer, so the auto-decider does not get the question.
   */
  runAnswer(ids: [string, string | null], text: string): string {
    return this.plainOff() || ids.some((x) => !!x && this.d.chatOnly(x)) ? text : withOwnerMenu(text, { ownerFact: !this.isJobTalk(...ids) }).text;
  }
  /**
   * Open menus the bot built from a plain question that this job's own questions (of `card`) ask again with better
   * choices. A menu that belongs to or also waits for another card stays (card ask-menu-stands-for-cards): the new menu
   * is not its question.
   */
  basicMenusReplaced(channelId: string, questions: AskQuestion[], card?: string): string[] {
    const own = questions.filter((q) => !isAutoQuestion(q.id));
    return this.d.asks.openSets(channelId).filter((s) => !s.answered && !(card && s.card && s.card !== card) && s.questions.every((x) => isAutoQuestion(x.id)
      && (s.standsFor?.[x.id] ?? []).every((c) => c === card)
      && own.some((q) => questionSimilarity(q.question, autoQuestionText(x.question)) >= ONE_MENU_MIN_SIMILARITY))).map((s) => s.setId);
  }

  /** The job already asked this plain question here: its menu is open, or the owner answered it within a day. */
  alreadyAsked(channelId: string, question: string): boolean {
    const same = (s: { questions: AskQuestion[] }) => s.questions.some((q) => sameQuestion(autoQuestionText(q.question), question));
    const settled = (s: AskSet | ClosedSet) => s.answerVia !== "auto" && !("cancelled" in s && s.cancelled) && this.now() - (s.answeredAt ?? 0) < 24 * 3600_000 && !s.questions.some((q) => askedBack(s, q));
    return this.d.asks.openSets(channelId).some((s) => same(s) && (!s.answered || settled(s))) || this.d.asks.recentlyAnswered(channelId, undefined, this.now()).some((c) => settled(c) && same(c));
  }

  private doneFile(): string { return join(this.d.stateDir, "resolved-steps.json"); }
  /** Owner steps that are no menu (Approve, copy page, pane question) and are done: message id -> time. */
  resolved(): Record<string, number> {
    try { return JSON.parse(readFileSync(this.doneFile(), "utf8")) as Record<string, number>; } catch { return {}; }
  }
  /** The owner did this step, so a card that links it is not asked again. */
  stepDone(messageId: string | undefined): void {
    if (!messageId || messageId in this.resolved()) return;
    this.remember([messageId]);
    this.d.changed();
  }
  /** Keep message ids and step ids of finished steps for 30 days. */
  remember(ids: string[]): void {
    if (!ids.length) return;
    const had = this.resolved(), now = this.now();
    const keep = Object.entries(had).filter(([, at]) => now - at < 30 * 24 * 3600_000);
    writeFileSync(`${this.doneFile()}.tmp`, JSON.stringify({ ...Object.fromEntries(keep), ...Object.fromEntries(ids.map((id) => [id, now])) }));
    renameSync(`${this.doneFile()}.tmp`, this.doneFile());
  }

  /** Card fm-ask-close-and-stale-host: close sets whose decision the owner answered in another menu (supersededSets). */
  async closeAnswered(setIds: string[]): Promise<string[]> {
    // The owner may have answered (or started to: multi-select picks, an "Other" note) since the audit loaded asks.json:
    // close only sets still open with no answer and no input in progress.
    const any = (r?: object) => Object.keys(r ?? {}).length > 0;
    const open = new Set(this.d.asks.openSets().filter((x) => !x.answered && ![x.responded, x.clarify, x.pending, x.notes].some(any) && !Object.values(x.answers ?? {}).some((v) => v.length)).map((x) => x.setId));
    const done = this.d.asks.close(setIds.filter((id) => open.has(id)), "closed");
    await this.d.strip(done, "-# ⌛ Closed: you answered this in another menu.");
    if (done.length) { this.d.changed(); this.d.closed(); }
    return done;
  }

  /** A menu message was deleted in Discord: the audit posts the open question again. */
  menuDeleted(messageId: string): void {
    const set = this.d.asks.dropMessage(messageId);
    if (!set) return;
    this.d.log(`ask ${set}: its menu message ${messageId} was deleted`);
    this.d.changed();
  }
  /** At startup: menus deleted while the bot was down. */
  async checkMenus(): Promise<void> {
    for (const s of this.d.asks.openSets()) {
      const info = s.trading === undefined ? await this.d.chanInfo(s.channelId) : null; // sets from before this field
      const card = this.d.items().find((it) => it.id === s.card);
      if (info && !info.gone) this.d.asks.setTrading(s.setId, info.trading || (!!card && isTradingCard(card)));
      for (const id of Object.values(s.messageIds ?? {})) if (await this.d.messageGone(s.channelId, id)) this.menuDeleted(id);
    }
  }

  /** Post the open questions of unreachable sets again: the same set, in a channel the owner can open. */
  async repost(setIds: string[]): Promise<void> {
    this.repostLimit.keep(setIds);
    for (const s of this.d.asks.openSets().filter((x) => setIds.includes(x.setId) && x.setId !== this.d.voiceSet())) {
      if (!this.repostLimit.take(s.setId, this.now())) continue;
      if (!(await this.d.chanInfo(s.channelId))) continue; // the lookup failed: nothing is known about its channel
      const card = s.card ? this.d.cardChannel(s.card) : null;
      const item = this.d.items().find((it) => it.id === s.card);
      const plain = s.trading === false && (!s.card || (!!item && !isTradingCard(item)));
      const ch = (await this.liveChannel([s.channelId]))
        // Trading text, or text of unknown origin, moves only to a trading channel; without one the row stays without a link.
        ?? (plain ? await this.liveChannel([card, this.d.chiefId]) : await this.liveChannel([card, this.d.tradingId], true));
      const moved = ch ? this.d.asks.rehome(s.setId, ch) : null;
      if (!ch || !moved) continue;
      let first = "";
      try {
        for (const qi of moved.open) {
          const id = await this.d.resend(ch, moved.set, qi);
          this.d.asks.recordMessage(s.setId, qi, id);
          first ||= id;
        }
      } catch (e) { this.d.log(`needs-you: menu ${s.setId} not posted in ${ch}: ${(e as Error).message}`); }
      if (!first) continue; // nothing was sent: the limiter tries again later
      this.d.asks.countRepost(s.setId);
      this.d.log(`needs-you: menu ${s.setId} posted again in ${ch} (its message could not be opened)`);
      await this.relinkFolded(); // the cards that link the old messages
      // A card in another state (partial with a blocked receipt) follows its lost message too: a half answer can move it.
      const to = foldTargets(this.d.asks, this.d.guildId);
      for (const it of this.d.items()) {
        const url = OWNER_STATES[it.s ?? ""] ? undefined : to.get(moved.old.find((id) => it.q?.endsWith(`/${id}`)) ?? "")?.url;
        if (url) await this.d.link(it.id, url);
      }
      this.d.changed();
    }
  }

  /** The bot's own step menus end when the card is done, is gone, or names another step now. */
  private async closeOldSteps(): Promise<void> {
    const items = this.d.items();
    if (!items.length) return; // half-written tracker file
    const old = this.d.asks.openSets().filter((s) => {
      if (s.answered || !s.card || !s.questions.every((q) => q.id.startsWith("step-"))) return false;
      const it = items.find((x) => x.id === s.card);
      return !it || it.s === "done" || s.questions.every((q) => q.id !== stepId(it));
    }).map((s) => s.setId);
    if (!old.length) return;
    await this.d.strip(this.d.asks.close(old, "asked-again"), "-# ⌛ Closed: the card no longer asks for this step.");
    this.d.changed();
  }

  /** Card ask-fold-relinks-cards: the cards of a folded duplicate link the kept menu. */
  async relinkFolded(beforeMove = false): Promise<void> {
    if ((await this.d.relinkFolded(beforeMove)).length) this.d.changed();
  }

  /** Post a menu for card steps that have none. A card that links a folded duplicate has one: the kept menu. */
  async postSteps(all: McItem[]): Promise<void> {
    await this.relinkFolded();
    // A card whose kept menu is done can wait for another open question, which it does not link: its own, or one that stands for it.
    // A menu without a message that can not be posted again keeps no step menu away.
    const { dead } = this.d.asks.foldState(), canPost = (s: AskSet) => (s.reposts ?? 0) < MAX_REPOSTS;
    const asked = new Set(this.d.asks.openSets().filter((s) => !s.answered).flatMap((s) => s.questions.flatMap((q, i) => (q.id.startsWith("step-") || s.answers[q.id]?.length || s.responded?.[String(i)] || !(s.messageIds?.[String(i)] || canPost(s)) ? [] : cardsOn(s, q.id).filter((c) => !this.d.asks.ownAnswer(s, q, c))))));
    // `all` can be older than a relink: a card whose link changed since then is for the next audit.
    const waits = new Set(this.d.asks.openSets().flatMap((s) => (canPost(s) ? (s.folded ?? []) : [])));
    const folded = new Set([...foldTargets(this.d.asks, this.d.guildId).keys(), ...this.d.asks.openFolded().filter((id) => waits.has(id))]), fresh = new Map(this.d.items().map((it) => [it.id, it]));
    const cards = all.filter((it) => !folded.has(messageIdOf(it.q) ?? "") && !(asked.has(it.id) && dead.has(messageIdOf(it.q) ?? "")) && (!fresh.has(it.id) || fresh.get(it.id)!.q === it.q));
    const key = (it: McItem) => `${it.id}|${it.action ?? ""}`;
    this.stepLimit.keep(cards.map(key));
    await this.closeOldSteps();
    for (const it of cards) {
      const q = stepQuestion(it);
      const open = this.d.asks.openSets().find((x) => x.card === it.id && !x.answered && x.questions.some((y) => y.id === q.id));
      const mid = open && Object.values(open.messageIds ?? {})[0];
      if (open) { if (mid) await this.d.link(it.id, this.url(open.channelId, mid)); continue; }
      if (!this.stepLimit.take(key(it), this.now())) continue;
      const ch = await this.liveChannel([this.d.cardChannel(it.id), this.d.chiefId]);
      const id = ch ? await this.d.ask(ch, q, it.id) : null;
      if (!ch || !id) continue;
      await this.d.link(it.id, this.url(ch, id));
      this.d.log(`needs-you: posted the step menu of card ${it.id} in ${ch}`);
    }
  }

  /** A secret form expired unused: ask whether the owner still wants to give the secret. */
  async formExpired(name: string, channelId: string, card?: string): Promise<void> {
    const q = expiredQuestion(name);
    if (this.d.asks.openSets().some((s) => s.questions.some((x) => x.id === q.id))) return;
    const ch = await this.liveChannel([card ? this.d.cardChannel(card) : null, channelId, this.d.chiefId]);
    const id = ch ? await this.d.ask(ch, q, card) : null;
    if (ch && id && card) await this.d.link(card, this.url(ch, id));
    this.d.changed();
  }
  /** A new form for the same secret replaces the "expired" question. */
  async formPosted(name: string): Promise<void> {
    const old = this.expiredMenus(name).map((s) => s.setId);
    if (old.length) await this.d.strip(this.d.asks.close(old, "asked-again"), "-# ⌛ Closed: a new secret form replaces it.");
  }
  /** The sign-in finished without the expired form: close its question. Returns the message ids of the closed menus. */
  async formDone(name: string): Promise<string[]> {
    const old = this.expiredMenus(name).filter((s) => !s.answered);
    if (!old.length) return [];
    const done = this.d.asks.close(old.map((s) => s.setId), "closed");
    this.d.changed();
    await this.d.strip(done, "-# ✅ Closed: the sign-in is done.");
    return old.filter((s) => done.includes(s.setId)).flatMap((s) => Object.values(s.messageIds ?? {}));
  }
  private expiredMenus(name: string): AskSet[] {
    const id = expiredQuestion(name).id;
    return this.d.asks.openSets().filter((s) => s.questions.some((q) => q.id === id));
  }

  /** mc records every destroyed card here before it asks the bot to close the card's menus. */
  private cardDestroyed(id: string): boolean {
    try {
      return readFileSync(join(this.d.mcDir, "destroyed.jsonl"), "utf8").split("\n").some((l) => l.includes(`"${id}"`) && (JSON.parse(l) as { id?: string }).id === id);
    } catch { return false; }
  }

  /** Unfinished cards that wait on this set: an answer to it moves them (queued.ts matchCards). */
  private linkedBy(s: AskSet): string[] {
    const own = new Set(Object.values(s.messageIds ?? {})), all = new Set([...own, ...(s.folded ?? [])]);
    return this.d.items().filter((c) => (c.s !== "done" && all.has(messageIdOf(c.q) ?? "")) || (OWNER_STATES[c.s ?? ""] && own.has(messageIdOf(c.src) ?? ""))).map((c) => c.id);
  }

  /** POST /asks/close: which of these sets may close (src/ask/closeguard.ts). `answeredBy`: the owner's message. */
  async closable(setIds: string[], reason: string, answeredBy?: string): Promise<{ close: string[]; refused: { setId: string; why: string }[] }> {
    const asks = this.d.asks;
    const answered = new Set<string>();
    const msg = answeredBy ? await this.d.ownerMessage(answeredBy) : null;
    if (msg) for (const s of asks.openSets().filter((x) => setIds.includes(x.setId))) {
      if (msg.at <= s.createdAt || !(await this.d.answers(msg.text, s))) continue;
      asks.markAnswered(Object.values(s.messageIds ?? {}), "reply", this.now(), msg.text, undefined, msg.at);
      answered.add(s.setId);
    }
    const facts = { now: this.now(), cardDestroyed: (id: string) => this.cardDestroyed(id), linkedBy: (s: AskSet) => this.linkedBy(s), ownerAnswered: (s: AskSet) => answered.has(s.setId) };
    const refused: { setId: string; why: string }[] = [];
    const closing = new Set<string>();
    // Oldest first: a menu that takes over a card here is then checked with that card. A menu that closes in this call
    // replaces no other one (two menus of the same millisecond would close each other).
    for (const { setId } of asks.openSets().filter((s) => setIds.includes(s.setId)).reverse()) {
      const open = asks.openSets().filter((x) => !closing.has(x.setId)), s = open.find((x) => x.setId === setId)!;
      const why = closeRefusal(s, reason, open, facts);
      if (why) { refused.push({ setId, why }); continue; }
      closing.add(setId);
      const next = s.answered ? undefined : replacedBy(s, open);
      if (!next) continue;
      asks.fold(setId, next.setId);
      for (const h of handedOver(s, next)) asks.standFor(next.setId, h.questionId, h.cards.filter((c) => !facts.cardDestroyed(c)));
    }
    if (refused.length) this.d.log(`asks close refused (${reason}): ${refused.map((x) => x.setId).join(", ")} still unanswered`);
    return { close: setIds.filter((id) => !refused.some((x) => x.setId === id)), refused };
  }
}
