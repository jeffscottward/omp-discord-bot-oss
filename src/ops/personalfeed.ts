/**
 * Personal email + calendar feeds: the bot side (card personal-email-feed, docs/designs/personal-email-feed.md).
 * The only Discord writer for #📧-personal-email and #📅-personal-calendar. One single-flight loop posts rows the
 * job steps left `ready` in the SQLite store; POST /feed/flush only wakes it (owner choice 2026-11-14). It also
 * runs the 09:00 re-alert (cap), the daily drop line, retention, and the Done / Reply / Send / Cancel buttons.
 */
import { randomBytes } from "node:crypto";
import {
  ActionRowBuilder,
  type ButtonInteraction,
  type InteractionReplyOptions,
  MessageFlags,
  ModalBuilder,
  type ModalSubmitInteraction,
  TextInputBuilder,
  TextInputStyle,
} from "discord.js";
import type { PersonalFeedConfig } from "../config";
import { channelMention } from "../format/mention";
import { localParts, timeLabel } from "../pfeed/caljob";
import {
  BTN_PREFIX,
  MODAL_PREFIX,
  parseButtonId,
  type Payload,
  renderDraftPreview,
  renderDropLine,
  renderInvite,
  renderItem,
  renderMoreOpen,
  renderPlan,
  renderReminder,
  replyAllowed,
} from "../pfeed/render";
import { replySubject, sendReply, validAddress, type OutMail } from "../pfeed/send";
import { DRAFT_TTL_MS, type FeedStore, type Item, type ItemKind } from "../pfeed/store";

export { BTN_PREFIX as PFEED_BUTTON_PREFIX, MODAL_PREFIX as PFEED_MODAL_PREFIX };

export interface FeedChannel {
  send(p: Payload): Promise<{ id: string; url: string }>;
  edit(messageId: string, p: Partial<Payload>): Promise<void>;
}

export interface FeedDeps {
  store: FeedStore;
  cfg: PersonalFeedConfig;
  /** null = Discord says unknown channel / no access, or not a text channel. Throws on a passing failure. */
  channel: (id: string) => Promise<FeedChannel | null>;
  isOwner: (userId: string) => boolean;
  /** Guild id for jump links in the "+K more open" line. */
  guildId: string;
  log: (m: string) => void;
  send?: (m: OutMail) => Promise<{ ok: boolean; code: number | null }>;
  /**
   * Card personal-feed-reply-subject: the stored subject is redacted (‹NUM› placeholders), so Send reads the real
   * Subject header from Gmail at send time. The raw subject is used only for the outgoing mail; it is never stored
   * in SQLite or shown in Discord. Absent (or an item without gmail_id, or an empty header): the stored subject is used.
   */
  rawSubject?: (gmailId: string) => Promise<string>;
  /** One line to #omp-alerts (card personal-feed-postfail-alert); `quiet` = no notification. Absent: drops only log. */
  alert?: (text: string, quiet?: boolean) => void;
  now?: () => number;
}

export const FLUSH_LIMIT = 20;
export const POST_TRIES = 3;
/**
 * Discord codes that mean a feed channel cannot be used (card personal-feed-unreachable-alert): 10003 unknown channel,
 * 50001 missing access, 50035 invalid id (like THREAD_GONE in stackroute.ts, plus 50035: feed ids come from
 * hand-edited config). Any other fetch error is passing.
 */
export const FEED_CHANNEL_GONE = new Set([10003, 50001, 50035]);
export const feedFetchGone = (e: unknown): boolean => {
  const code = (e as { code?: unknown } | null | undefined)?.code;
  return typeof code === "number" && FEED_CHANNEL_GONE.has(code);
};

/** Config key of a feed channel; it keys the unreachable incident (card personal-feed-unreachable-alert). */
type Slot = "emailChannelId" | "calendarChannelId";

export class PersonalFeed {
  private running = false;
  private again = false;
  /** Slots whose channel was opened (or answered null) at least once since start: the startup probe is done there. */
  private readonly probed = new Set<Slot>();
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly d: FeedDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  start(intervalMs = 60_000): void {
    this.timer ??= setInterval(() => void this.wake(), intervalMs);
    void this.wake();
  }

  stop(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  /** Single-flight: a wake during a run schedules exactly one more run. */
  async wake(): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = true;
    try {
      do {
        this.again = false;
        await this.cycle();
      } while (this.again);
    } catch (e) {
      this.d.log(`personal-feed: cycle error ${e instanceof Error ? e.message.slice(0, 160) : "?"}`);
    } finally {
      this.running = false;
    }
  }

  private async cycle(): Promise<void> {
    await this.postReady();
    const here = localParts(this.now(), this.d.cfg.timeZone);
    if (here.hour < this.d.cfg.realertHour) return;
    // Card personal-feed-unreachable-hold: each step has its own day key, and a step's day is marked only when it did
    // not throw. One failure must not skip the others, and a failed drop line is retried even when the re-alert had
    // nothing to post.
    const steps: [key: string, name: string, run: () => unknown][] = [
      ["dropline_day", "drop line", () => this.dropLine()],
      ["prune_day", "prune", () => this.d.store.prune(this.now())],
      ["realert_day", "realert", () => this.realert(here.day)],
    ];
    for (const [k, name, run] of steps) {
      if (this.d.store.meta(k) === here.day) continue;
      try {
        await run();
        this.d.store.setMeta(k, here.day);
      } catch (e) {
        this.d.log(`personal-feed: ${name} failed ${e instanceof Error ? e.message.slice(0, 120) : "?"}`);
      }
    }
  }

  private payload(it: Item): Payload {
    const tz = this.d.cfg.timeZone;
    if (it.kind === "reminder") return renderReminder(it, it.starts_at ? timeLabel(it.starts_at, tz) : "soon");
    if (it.kind === "invite") return renderInvite(it, it.starts_at ? timeLabel(it.starts_at, tz, true) : "");
    if (it.kind === "plan") return renderPlan(`Today ${it.date ?? ""}`, (it.summary ?? "").split("\n").filter(Boolean));
    const reopened = JSON.parse(it.msg_ids).length > 0;
    return renderItem(it, this.d.cfg.account, { again: reopened });
  }

  /** The two feed channels by config key, with the row kinds each one posts. */
  private slots(): { slot: Slot; id: string; kinds: ItemKind[] }[] {
    return [
      { slot: "emailChannelId", id: this.d.cfg.emailChannelId, kinds: ["mail"] },
      { slot: "calendarChannelId", id: this.d.cfg.calendarChannelId, kinds: ["reminder", "invite", "plan"] },
    ];
  }

  /**
   * Each feed channel claims its own batch (card personal-feed-unreachable-alert), so a channel the bot cannot open
   * never holds the other channel's cards. The first cycle after start opens both channels even with no rows, so a
   * wrong id in config shows at once.
   */
  private async postReady(): Promise<void> {
    const day = localParts(this.now(), this.d.cfg.timeZone).day;
    this.d.store.unclaimStale(5 * 60_000, this.now());
    for (const c of this.slots()) {
      const rows = this.d.store.claimReady(FLUSH_LIMIT, this.now(), c.kinds);
      if (!rows.length && this.probed.has(c.slot)) continue;
      let ch: FeedChannel | null;
      try {
        ch = await this.d.channel(c.id);
      } catch (e) {
        // A passing failure (network, 5xx, rate limit): the rows wait, no incident.
        for (const r of rows) this.d.store.unclaim(r.key);
        this.d.log(`personal-feed: channel ${c.id} fetch deferred: ${e instanceof Error ? e.message.slice(0, 120) : "?"}`);
        continue;
      }
      this.probed.add(c.slot);
      if (!ch) {
        for (const r of rows) this.d.store.unclaim(r.key);
        this.d.log(`personal-feed: channel ${c.id} not reachable (${c.slot})`);
        this.noteUnreachable(c.slot, c.id);
        continue;
      }
      await this.postRows(ch, c, rows, day);
    }
  }

  /** Post one channel's claimed rows. A passing send failure leaves the rest waiting for the next cycle. */
  private async postRows(ch: FeedChannel, c: { slot: Slot; id: string }, rows: Item[], day: string): Promise<void> {
    for (const [n, it] of rows.entries()) {
      const prevIds = JSON.parse(it.msg_ids) as string[];
      let m: { id: string; url: string };
      try {
        m = await ch.send(this.payload(it));
      } catch (e) {
        // Only a permanent rejection (400/403/404) counts toward dropping the row; outages keep it for later.
        const status = e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : 0;
        if (![400, 403, 404].includes(status)) {
          for (const r of rows.slice(n)) this.d.store.unclaim(r.key);
          this.d.log(`personal-feed: post deferred (status ${status || "none"}): ${e instanceof Error ? e.message.slice(0, 120) : "?"}`);
          return;
        }
        // Card personal-feed-postfail-subject-gaps: a row closed (done) or re-opened during the send keeps that state.
        const { dropped, kept } = this.d.store.postFailed(it.key, POST_TRIES, this.now());
        const why = e instanceof Error ? e.message.slice(0, 120) : "?";
        if (kept) this.d.log(`personal-feed: kept ${kept} ${it.key.slice(0, 14)} (changed during the post)`);
        this.d.log(`personal-feed: post failed ${it.key.slice(0, 14)}${dropped ? ` (dropped after ${POST_TRIES} tries)` : ""}: ${why}`);
        if (dropped) this.noteDrop(c.slot, c.id, status, why);
        continue;
      }
      // Card personal-feed-realert-race-doc: a row closed (done) during the send keeps that state.
      const kept = this.d.store.markPosted(it.key, m.id, day, this.now(), "posting");
      if (kept) this.d.log(`personal-feed: kept ${kept} ${it.key.slice(0, 14)} (changed during the post)`);
      this.noteRecovered(c.slot, c.id);
      if (prevIds.length) await this.stripOld(ch, prevIds, m.url);
      this.d.log(`personal-feed: posted ${it.kind} ${it.key.slice(0, 14)} bucket=${it.bucket ?? "-"}`);
    }
  }

  /**
   * Card personal-feed-postfail-alert. HTTP 400 is one bad card: one #omp-alerts line per dropped card, no incident.
   * HTTP 403/404 means the channel refuses every card: the first drop opens an access incident and sends one line;
   * later drops only count. The next good post there closes it with one recovery line. State lives in `meta`, so a
   * restart neither repeats the alert nor loses the recovery. Card personal-feed-unreachable-hold: the incident is keyed
   * by config key and keeps the first channel id, so a new id in config still closes it.
   */
  private noteDrop(slot: Slot, channelId: string, status: number, why: string): void {
    const err = `HTTP ${status}: ${why.replace(/\s+/g, " ").slice(0, 80)}`;
    const head = `⚠️ Personal feed: Discord rejected a card for ${this.mention(channelId)} ${POST_TRIES} times (${err}), so the bot dropped it`;
    if (status === 400) return this.sendAlert(`${head}: Discord refused the card content. Other cards still post.`);
    const k = `postfail_incident:${slot}`;
    const open = this.incident(k);
    this.d.store.setMeta(k, JSON.stringify({ since: open?.since ?? this.now(), drops: (open?.drops ?? 0) + 1, channelId: open?.channelId ?? channelId }));
    if (open) return;
    this.sendAlert(
      `${head}: the bot may have lost access to the channel, so new cards there are dropped until a post works again. ` +
        "Check that the bot has View Channel and Send Messages there; dropped cards stay in Gmail or the calendar. " +
        "One alert per incident; a recovery line follows when a post there works again.",
    );
  }

  private noteRecovered(slot: Slot, channelId: string): void {
    const gone = this.unreachable(slot);
    if (gone) {
      this.d.store.delMeta(`unreachable_incident:${slot}`);
      const moved = gone.channelId !== channelId ? ` The channel id changed from \`${gone.channelId}\`.` : "";
      const n = gone.checks;
      this.sendAlert(`✅ Personal feed: posting to ${this.mention(channelId)} works again (the bot could not open it since <t:${Math.floor(gone.since / 1000)}:f>, ${n} failed check${n === 1 ? "" : "s"}).${moved}`, true);
    }
    const k = `postfail_incident:${slot}`;
    const open = this.incident(k);
    if (!open) return;
    this.d.store.delMeta(k);
    const n = open.drops;
    const moved = open.channelId !== channelId ? ` The channel id changed from \`${open.channelId}\`.` : "";
    this.sendAlert(`✅ Personal feed: posting to ${this.mention(channelId)} works again. ${n} card${n === 1 ? " was" : "s were"} dropped for lost access since <t:${Math.floor(open.since / 1000)}:f>.${moved}`, true);
  }

  /**
   * Card personal-feed-unreachable-alert. `channel(id)` gives null only when Discord says the channel is unknown or the
   * bot has no access, or when it is not a text channel (a passing failure throws instead). No row is dropped then, so
   * the drop alert never fires. The first such check opens an incident and sends one #omp-alerts line; later checks
   * only count. The next good post to that config key's channel closes it with one quiet line. The incident is keyed
   * by config key, so a fixed config id (a new channel) still closes it. State lives in `meta`.
   */
  private noteUnreachable(slot: Slot, channelId: string): void {
    const k = `unreachable_incident:${slot}`;
    const open = this.unreachable(slot);
    if (open) return this.d.store.setMeta(k, JSON.stringify({ ...open, checks: open.checks + 1 }));
    this.d.store.setMeta(k, JSON.stringify({ since: this.now(), checks: 1, channelId }));
    this.sendAlert(
      `⚠️ Personal feed: the bot cannot open ${this.mention(channelId)} (id \`${channelId}\`, config.personalFeed.${slot}). ` +
        "Discord says the channel is unknown or not a text channel, or the bot has no access: the channel may be deleted, the bot may have lost View Channel, or the id is wrong. " +
        "Its new cards wait and are not dropped; the other feed channel still posts. " +
        "One alert per incident; a quiet recovery line follows when a post there works again.",
    );
  }

  /** The open unreachable incident in `meta`, or null (none, or a value that does not parse). */
  private unreachable(slot: Slot): { since: number; checks: number; channelId: string } | null {
    const raw = this.d.store.meta(`unreachable_incident:${slot}`);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { since?: unknown; checks?: unknown; channelId?: unknown };
      return typeof v.since === "number" && typeof v.checks === "number" && typeof v.channelId === "string"
        ? { since: v.since, checks: v.checks, channelId: v.channelId }
        : null;
    } catch {
      return null;
    }
  }

  /** The open rejected-post incident in `meta`, or null (none, or a value that does not parse). */
  private incident(k: string): { since: number; drops: number; channelId: string } | null {
    const raw = this.d.store.meta(k);
    if (!raw) return null;
    try {
      const v = JSON.parse(raw) as { since?: unknown; drops?: unknown; channelId?: unknown };
      return typeof v.since === "number" && typeof v.drops === "number" && typeof v.channelId === "string"
        ? { since: v.since, drops: v.drops, channelId: v.channelId }
        : null;
    } catch {
      return null;
    }
  }

  /** The channel name stays readable when the bot can no longer see the channel (the usual 403 case). */
  private mention(channelId: string): string {
    return channelMention(channelId, channelId === this.d.cfg.emailChannelId ? "#📧-personal-email" : "#📅-personal-calendar");
  }

  private sendAlert(text: string, quiet = false): void {
    try {
      this.d.alert?.(text, quiet);
    } catch (e) {
      this.d.log(`personal-feed: alert failed: ${(e as Error).message}`);
    }
  }

  private async stripOld(ch: FeedChannel, ids: string[], newUrl: string): Promise<void> {
    for (const id of ids) await ch.edit(id, { content: `↪️ Newer copy: ${newUrl}`, components: [] }).catch(() => {});
  }

  /**
   * Daily: re-post open items (cap), strip the old copies, one "+K more open" line. Card personal-feed-unreachable-hold:
   * an unreachable email channel throws (after noting the unreachable incident), so the cycle keeps the day open.
   */
  async realert(day: string): Promise<number> {
    const open = this.d.store.openForRealert(day);
    if (!open.length) return 0;
    const ch = await this.emailChannel();
    const cap = Math.max(0, this.d.cfg.realertCap);
    for (const it of open.slice(0, cap)) {
      const prev = JSON.parse(it.msg_ids) as string[];
      const m = await ch.send(renderItem(it, this.d.cfg.account, { again: true }));
      // Card personal-feed-realert-race-doc: a row re-opened (ready) or closed (done) during the send keeps that state.
      const kept = this.d.store.markPosted(it.key, m.id, day, this.now(), "posted");
      if (kept) this.d.log(`personal-feed: kept ${kept} ${it.key.slice(0, 14)} (changed during the post)`);
      await this.stripOld(ch, prev, m.url);
    }
    const rest = open.slice(cap);
    if (rest.length) {
      const base = `https://discord.com/channels/${this.d.guildId}/${this.d.cfg.emailChannelId}`;
      const links = rest.map((it) => (JSON.parse(it.msg_ids) as string[]).at(-1)).filter(Boolean).map((id) => `${base}/${id}`);
      await ch.send({ content: renderMoreOpen(rest.length, links), embeds: [], components: [] });
    }
    this.noteRecovered("emailChannelId", this.d.cfg.emailChannelId);
    return Math.min(open.length, cap);
  }

  /**
   * Daily: one line with the noise and secret drops since the last line (`dropline_since`; first time: 24 h). Card
   * personal-feed-unreachable-hold: the start time moves only when the step completes, so a late or failed line never
   * loses or repeats a drop.
   */
  private async dropLine(): Promise<void> {
    const now = this.now();
    const stored = Number(this.d.store.meta("dropline_since"));
    const since = Number.isFinite(stored) && stored > 0 && stored <= now ? stored : now - 86_400_000;
    const c = this.d.store.dropCounts(since, now);
    if (!c.noise && !c.secret) return this.d.store.setMeta("dropline_since", String(now));
    const ch = await this.emailChannel();
    await ch.send({ content: renderDropLine(c, since), embeds: [], components: [] });
    this.d.store.setMeta("dropline_since", String(now));
    this.noteRecovered("emailChannelId", this.d.cfg.emailChannelId);
  }

  /** The email feed channel. Unreachable: note the incident (one alert) and throw; a passing fetch error throws too. */
  private async emailChannel(): Promise<FeedChannel> {
    const id = this.d.cfg.emailChannelId;
    const ch = await this.d.channel(id);
    if (ch) return ch;
    this.noteUnreachable("emailChannelId", id);
    throw new Error(`email channel not reachable ${id}`);
  }

  async onButton(i: ButtonInteraction): Promise<void> {
    const b = parseButtonId(i.customId);
    if (!b) return;
    if (!this.d.isOwner(i.user.id)) return void i.reply({ content: "Only the owner can use this.", flags: MessageFlags.Ephemeral });
    if (b.action === "done") {
      const it = this.d.store.markDone(b.key, this.now());
      if (!it) return void i.reply({ content: "This card expired.", flags: MessageFlags.Ephemeral });
      return void i.update({ content: "✅ Done · reminders stopped (Gmail unchanged)", components: [] });
    }
    if (b.action === "reply") {
      const it = this.d.store.get(b.key);
      if (!it || !replyAllowed(it)) return void i.reply({ content: "Reply is not available for this card.", flags: MessageFlags.Ephemeral });
      const input = new TextInputBuilder().setCustomId("body").setLabel(`Reply to ${(it.sender ?? "").slice(0, 30)}`).setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true);
      const modal = new ModalBuilder()
        .setCustomId(`${MODAL_PREFIX}${b.key}`.slice(0, 100))
        .setTitle("Reply (preview before sending)")
        .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
      return void i.showModal(modal);
    }
    if (b.action === "cancel") {
      this.d.store.deleteDraft(b.key);
      return void i.update({ content: "✖ Cancelled · nothing sent", embeds: [], components: [] });
    }
    // send: single use, owner only, before expiry
    const draft = this.d.store.claimDraft(b.key, this.now());
    if (!draft) return void i.reply({ content: "This draft was already sent, cancelled or expired.", flags: MessageFlags.Ephemeral });
    await i.update({ content: "📤 Sending…", components: [] });
    let subject = draft.subject;
    // Card personal-feed-postfail-subject-gaps: the mail the owner previewed, not the row's current (follow-up) mail.
    // A draft made before `drafts.gmail_id` uses the row's id only while the row still holds the previewed mail.
    const row = draft.gmail_id ? null : this.d.store.get(draft.item_key);
    const gid = draft.gmail_id ?? (row && draft.in_reply_to && row.message_id === draft.in_reply_to ? row.gmail_id : null);
    if (gid && this.d.rawSubject) {
      const raw = await this.d.rawSubject(gid).catch(() => null);
      if (raw === null) {
        this.d.store.finishDraft(draft.id, false);
        this.d.log(`personal-feed: send skipped, subject read failed item=${draft.item_key.slice(0, 14)}`);
        return void (await i.editReply({ content: "❌ Could not read the original subject from Gmail; nothing sent" }));
      }
      if (raw.trim()) subject = replySubject(raw);
    }
    const r = await (this.d.send ?? sendReply)({ to: draft.to_addr, subject, inReplyTo: draft.in_reply_to, body: draft.body }).catch(() => ({ ok: false, code: null }));
    this.d.store.finishDraft(draft.id, r.ok);
    this.d.log(`personal-feed: send ${r.ok ? "ok" : `failed exit=${r.code}`} item=${draft.item_key.slice(0, 14)}`);
    await i.editReply({ content: r.ok ? "✅ Sent" : `❌ Failed (neomutt exit ${r.code ?? "?"}); nothing retried` });
  }

  async onModal(i: ModalSubmitInteraction): Promise<void> {
    if (!i.customId.startsWith(MODAL_PREFIX)) return;
    if (!this.d.isOwner(i.user.id)) return void i.reply({ content: "Only the owner can use this.", flags: MessageFlags.Ephemeral });
    const it = this.d.store.get(i.customId.slice(MODAL_PREFIX.length));
    const body = i.fields.getTextInputValue("body").trim();
    if (!it || !it.reply_to || !validAddress(it.reply_to) || !body) return void i.reply({ content: "Cannot reply to this card.", flags: MessageFlags.Ephemeral });
    const id = randomBytes(8).toString("hex");
    const draft = { id, item_key: it.key, to_addr: it.reply_to, subject: replySubject(it.subject ?? ""), in_reply_to: it.message_id, body, expires_at: this.now() + DRAFT_TTL_MS, gmail_id: it.gmail_id };
    this.d.store.createDraft(draft);
    const p = renderDraftPreview({ ...draft, state: "draft", msg_id: null });
    // Raw API payloads from render.ts; discord.js accepts API JSON for embeds and components.
    const reply = { embeds: p.embeds, components: p.components } as unknown as InteractionReplyOptions;
    await i.reply(reply);
  }
}
