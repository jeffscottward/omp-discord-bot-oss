/**
 * The menu under an owner message when the router is unsure: a follow-up to an open job, a new job, or another stack.
 *
 * Card bot-tap-no-response-0101 (2027-01-01): the data behind the menu was only in memory. A bot restart lost it, the
 * buttons stayed, and the owner's message never ran. Now the menu is saved before it is posted, and it leaves the file
 * only after the message was handed over. So a restart, a failed hand-over or a crash leaves a menu that works again.
 */
import { ActionRowBuilder, ButtonBuilder, type ButtonInteraction, ButtonStyle, type Message, MessageFlags } from "discord.js";
import { clearStaleButtonTap } from "../ask/stalebutton.ts";
import { SavedMap, type SavedMapDeps } from "../board/savedmap.ts";
import type { RouteDecision, StackDef } from "../router/router.ts";
import { jobRouteClickAllowed, jobRouteId, type OpenJob, parseJobRouteId } from "./jobmatch.ts";

/** An owner message that waits for the owner's choice. `Turn`: main.ts OwnerTurn, without its live call parts. */
export interface PendingRoute<Turn> {
  msg: Message;
  /** Who wrote it: the message of a voice note is the bot's own transcript. */
  author: string;
  s: StackDef;
  d: RouteDecision;
  job: OpenJob;
  body: string;
  attachments: { name: string; url: string }[];
  asOwner: Turn | undefined;
  replyRef: string | undefined;
  /** The quote block of the message that the owner replied to. */
  quote?: string;
}

export interface JobRouteDeps<Turn> extends SavedMapDeps {
  ownerId: string;
  botId: () => string | undefined;
  stack: (name: string) => StackDef | undefined;
  mention: (channelId: string) => string;
  /** The menu is closed: its message can be tidied up. */
  closed: (menu: Message) => void;
  /** Hand the message over to the picked place. False: it was not handed over. `to` undefined: a new job of `p.s`. */
  route: (p: PendingRoute<Turn>, to: { job: OpenJob } | { stack: StackDef } | undefined) => Promise<boolean>;
}

const STATUS_LINE = /\n\n(?:⏳ Moving to|⚠️ Not moved)[^\n]*$/;

export class JobRouteMenus<Turn extends object> {
  private readonly pending: SavedMap<PendingRoute<Turn>>;

  constructor(private readonly d: JobRouteDeps<Turn>) {
    this.pending = new SavedMap(d);
  }

  /** True while the menu of this owner message waits for a tap, also after a restart. */
  waits(msgId: string): boolean {
    return this.pending.knows(msgId);
  }

  /**
   * One menu under the owner's message. A weak stack route (d.alternatives, card router-misfile-unsure-match) shows why
   * it picked this stack and adds one button per other evidenced stack. False: the menu could not be posted.
   */
  async ask(p: PendingRoute<Turn>): Promise<boolean> {
    const { msg, s, d, job } = p;
    // Discord customIds are at most 100 characters; the stack emoji goes into the label (a free-form catalog string
    // that setEmoji could reject, which would drop the whole menu).
    const alts = (d.alternatives ?? [])
      .map((n) => this.d.stack(n))
      .filter((x): x is StackDef => x !== undefined && x.name !== s.name && jobRouteId(msg.id, `stack:${x.name}`).length <= 100);
    const button = (pick: Parameters<typeof jobRouteId>[1], label: string, style = ButtonStyle.Secondary) =>
      new ButtonBuilder().setCustomId(jobRouteId(msg.id, pick)).setLabel(label.slice(0, 80)).setStyle(style);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("job", `Existing job: ${job.title}`, alts.length ? ButtonStyle.Secondary : ButtonStyle.Primary).setEmoji("📨"),
      button("new", `New ${s.name} job`).setEmoji("🆕"),
      ...alts.map((a) => button(`stack:${a.name}`, `${a.emoji} ${a.name} stack instead`)),
    );
    const why = alts.length ? ` (routed by ${d.detail}; also ${alts.map((a) => `${a.emoji} ${a.name}`).join(", ")})` : "";
    const asOwner = p.asOwner && ({ ...p.asOwner, callState: undefined, dispatch: undefined } as Turn); // the call is over when the owner taps
    this.pending.set(msg.id, { ...p, asOwner });
    const content = `${s.emoji} ${s.name}${why}: is this a follow-up to \`${job.id}\` (${this.d.mention(job.channelId)}) or a new job?`;
    try {
      await msg.reply({ content, components: [row], allowedMentions: { parse: [], repliedUser: false } });
      return true;
    } catch (e) {
      this.d.log(`jobroute: menu for ${msg.id} not posted: ${(e as Error).message}`);
      this.pending.delete(msg.id);
      return false;
    }
  }

  async tap(i: ButtonInteraction): Promise<void> {
    if (!jobRouteClickAllowed(i.user.id, this.d.ownerId, i.message.author.id, this.d.botId())) {
      await i.reply({ content: "Only the owner can pick where this message goes.", flags: MessageFlags.Ephemeral });
      return;
    }
    const pick = parseJobRouteId(i.customId);
    const msgId = pick?.msgId ?? "";
    const menu = i.message.content.replace(STATUS_LINE, "");
    let chosen = "";
    await i.deferUpdate(); // from now on editReply() changes the menu
    try {
      const r = await this.pending.take(msgId, async (p) => {
        const alt = pick?.pick === "stack" ? this.d.stack(pick.stack) : undefined;
        const gone = pick?.pick === "stack" && !alt ? ` (stack ${pick.stack} is gone: new ${p.s.name} job)` : "";
        chosen = pick?.pick === "job" ? `existing job \`${p.job.id}\`` : alt ? `${alt.emoji} ${alt.name} stack` : `new job${gone}`;
        // The buttons stay until the message is handed over, so a restart in between leaves a menu that works.
        await i.editReply({ content: `${menu}\n\n⏳ Moving to ${chosen}…`.slice(0, 2000) }).catch(() => {}); // the guard has logged it
        if (!(await this.d.route({ ...p, s: this.d.stack(p.s.name) ?? p.s }, pick?.pick === "job" ? { job: p.job } : alt && { stack: alt }))) throw new Error("the copy could not be posted");
      });
      if (r === "busy") {
        await i.reply({ content: "⏳ Your first tap is still being handled.", flags: MessageFlags.Ephemeral });
        return;
      }
      if (r === "gone") {
        const text = this.pending.peek(msgId)?.body;
        if (typeof text === "string") {
          // Shown first, then deleted: a failed send keeps the text and the menu.
          const said = `Your message is no longer in Discord, so I cannot move it. It said:\n${text}`;
          for (let at = 0; at < said.length; at += 1900) await i.followUp({ content: said.slice(at, at + 1900), flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] } });
          this.pending.delete(msgId);
        }
        await clearStaleButtonTap(i, { notice: "This menu is closed or too old. Send the message again.", line: "-# ⌛ Closed." });
      } else await i.editReply({ content: `${menu}\n\n✅ ${chosen}`.slice(0, 2000), components: [] });
      this.d.closed(i.message); // its buttons are gone
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.d.log(`jobroute: ${i.customId} failed: ${why}`);
      if (!this.pending.knows(msgId)) return; // handed over; only the menu text is old
      await i.editReply({ content: `${menu}\n\n⚠️ Not moved: ${why.replace(/\s+/g, " ").slice(0, 200)}. Tap a button to try again.`.slice(0, 2000) });
    }
  }
}
