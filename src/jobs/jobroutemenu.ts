/**
 * The menu under an owner message when the router is unsure: a follow-up to an open job, a new job, or another stack.
 *
 * Card bot-tap-no-response-0101 (2027-01-01): the data behind the menu was only in memory. A bot restart lost it, the
 * buttons stayed, and the owner's message never ran. Now the menu is saved before it is posted, and it leaves the file
 * only after the message was handed over. So a restart, a failed hand-over or a crash leaves a menu that works again.
 *
 * Card discord-router-job-match-misroute (2027-01-01): a menu that nobody tapped kept the request forever (10 of 41
 * menus). Now `expire()` starts such a message as a new job, the choice in 25 of the owner's 29 taps.
 */
import { ActionRowBuilder, ButtonBuilder, type ButtonInteraction, ButtonStyle, type Message, MessageFlags } from "discord.js";
import { clearStaleButtonTap } from "../ask/stalebutton.ts";
import { SavedMap, type SavedMapDeps } from "../board/savedmap.ts";
import type { RouteDecision, StackDef } from "../router/router.ts";
import { jobRouteClickAllowed, jobRouteId, type OpenJob, parseJobRouteId } from "./jobmatch.ts";

interface MessageIds {
  channelId: string;
  id: string;
}
type RoutePick = Parameters<typeof jobRouteId>[1];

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
  /** The posted menu and the warning under it. Plain ids, so that a tap never waits for them. */
  menu?: MessageIds;
  warning?: MessageIds;
  /** The owner's tap, when its hand-over failed. */
  picked?: RoutePick;
}

export interface JobRouteDeps<Turn> extends SavedMapDeps {
  ownerId: string;
  botId: () => string | undefined;
  stack: (name: string) => StackDef | undefined;
  mention: (channelId: string) => string;
  /** The menu is closed: its message can be tidied up. */
  closed: (menu: Message) => void;
  /** True: the message went to a stack or a job after `at`. */
  routedAfter: (msgId: string, at: number) => boolean;
  /**
   * Hand the message over to the picked place. False: it was not handed over. `to` undefined: a new job of `p.s`.
   * `untapped`: the time limit does it, so it is no sign of where the owner is.
   */
  route: (p: PendingRoute<Turn>, to: { job: OpenJob } | { stack: StackDef } | undefined, untapped: boolean) => Promise<boolean>;
}

export const JOB_MENU_WAIT_MS = 10 * 60_000;
const WAIT_LINE = "\n-# No tap in 10 min: I start it as a new job.";
/** Failed automatic starts before the owner gets a warning. */
const WARN_AFTER = 3;
const HANDED_OVER = "⌛ Your message was already handed over. If no job runs, send it again.";
const STATUS_LINE = /\n\n(?:⏳ Moving to|⚠️ Not moved)[^\n]*$/;

export class JobRouteMenus<Turn extends object> {
  private readonly pending: SavedMap<PendingRoute<Turn>>;
  /** Failed automatic starts per owner message. */
  private readonly failed = new Map<string, { n: number; next: number }>();
  private readonly now: () => number;

  constructor(private readonly d: JobRouteDeps<Turn>) {
    this.pending = new SavedMap(d);
    this.now = d.now ?? Date.now;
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
    const button = (pick: RoutePick, label: string, style = ButtonStyle.Secondary) =>
      new ButtonBuilder().setCustomId(jobRouteId(msg.id, pick)).setLabel(label.slice(0, 80)).setStyle(style);
    const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
      button("job", `Existing job: ${job.title}`, alts.length ? ButtonStyle.Secondary : ButtonStyle.Primary).setEmoji("📨"),
      button("new", `New ${s.name} job`).setEmoji("🆕"),
      ...alts.map((a) => button(`stack:${a.name}`, `${a.emoji} ${a.name} stack instead`)),
    );
    const why = alts.length ? ` (routed by ${d.detail}; also ${alts.map((a) => `${a.emoji} ${a.name}`).join(", ")})` : "";
    const asOwner = p.asOwner && ({ ...p.asOwner, callState: undefined, dispatch: undefined } as Turn); // the call is over when the owner taps
    this.pending.set(msg.id, { ...p, asOwner });
    const content = `${s.emoji} ${s.name}${why}: is this a follow-up to \`${job.id}\` (${this.d.mention(job.channelId)}) or a new job?${WAIT_LINE}`;
    try {
      const menu = await msg.reply({ content, components: [row], allowedMentions: { parse: [], repliedUser: false } });
      this.pending.patch(msg.id, { menu: { channelId: menu.channelId, id: menu.id } });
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
    const picked: RoutePick = pick?.pick === "stack" ? `stack:${pick.stack}` : (pick?.pick ?? "new");
    const { warning } = this.refs(msgId);
    const menu = i.message.content.replace(STATUS_LINE, "");
    let chosen = "";
    await i.deferUpdate(); // from now on editReply() changes the menu
    try {
      this.pending.patch(msgId, { picked }); // first: when anything from here on fails, the time limit uses the owner's choice
      const r = await this.pending.take(msgId, async (p) => {
        const to = this.destination(p, picked);
        chosen = to.chosen;
        // The buttons stay until the message is handed over, so a restart in between leaves a menu that works.
        await i.editReply({ content: `${menu}\n\n⏳ Moving to ${chosen}…`.slice(0, 2000) }).catch(() => {}); // the guard has logged it
        await this.handOver(p, to.to, false);
      });
      if (r === "busy") {
        await i.reply({ content: "⏳ This message is already being handed over. The menu shows the result.", flags: MessageFlags.Ephemeral });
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
        const notice = this.d.routedAfter(msgId, 0) ? "This menu is closed: your message was already handed over. If no job runs, send it again." : "This menu is closed or too old. Send the message again.";
        await clearStaleButtonTap(i, { notice, content: (c) => c.includes("-# ⌛ Closed.") ? c : `${c.replace(WAIT_LINE, "")}\n-# ⌛ Closed.` });
      } else {
        void this.closeWarning(warning, `✅ ${chosen}`);
        await i.editReply({ content: closedMenu(menu, `✅ ${chosen}`), components: [] });
      }
      this.d.closed(i.message); // its buttons are gone
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.d.log(`jobroute: ${i.customId} failed: ${why}`);
      if (!this.pending.knows(msgId)) return; // handed over; only the menu text is old
      await i.editReply({ content: `${menu}\n\n⚠️ Not moved: ${why.replace(/\s+/g, " ").slice(0, 200)}. Tap a button to try again.`.slice(0, 2000) });
    }
  }

  /**
   * Call it each minute: a message whose menu is JOB_MENU_WAIT_MS old starts as a new job, or where the owner's failed
   * tap sent it. Never throws.
   */
  async expire(): Promise<void> {
    for (const [msgId, at] of this.pending.olderThan(JOB_MENU_WAIT_MS)) {
      const last = this.failed.get(msgId);
      if (last && this.now() < last.next) continue;
      const { menu, warning } = this.refs(msgId);
      try {
        const line = await this.startUntapped(msgId, at);
        if (!line) continue; // a tap has it now
        this.failed.delete(msgId);
        void this.closeWarning(warning, line);
        this.d.log(`jobroute: ${msgId}: ${line}`);
        await this.editMenu(menu, async (m) => {
          await m.edit({ content: closedMenu(m.content.replace(STATUS_LINE, ""), line), components: [] });
          if (line !== HANDED_OVER) this.d.closed(m); // a closed menu is soon tidied up, but this line asks for something
        });
      } catch (e) {
        const why = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 200);
        const n = (last?.n ?? 0) + 1;
        // 1, 2, 4 … 60 minutes: a long message that fails halfway leaves its first part in the thread each time.
        this.failed.set(msgId, { n, next: this.now() + Math.min(60, 2 ** (n - 1)) * 60_000 });
        this.d.log(`jobroute: ${msgId}: automatic start failed (${n}): ${why}`);
        if (n < WARN_AFTER || warning) continue;
        await this.editMenu(menu, async (m) => {
          const w = await m.reply({ content: `⚠️ Your message did not start yet: ${why}. I keep trying. You can also tap a button of this menu.`, allowedMentions: { parse: [] } });
          this.pending.patch(msgId, { warning: { channelId: w.channelId, id: w.id } });
        });
      }
    }
  }

  /** The closing line of the menu, or undefined when a tap has the message now. Throws when the message stays saved. */
  private async startUntapped(msgId: string, at: number): Promise<string | undefined> {
    const deleted = "⌛ Closed: your message was deleted, so nothing started.";
    // The copy was posted, but the bot stopped (or a later step failed) before the entry left the file.
    const before = this.d.routedAfter(msgId, at) && HANDED_OVER;
    let line = "";
    const r = await this.pending.take(msgId, async (p) => {
      if (before) line = before;
      else if (!(await this.d.fetchMessage(p.msg.channelId, msgId))) line = deleted;
      else {
        const { picked } = p; // a tap in the meantime changes `p`
        const { to, chosen } = this.destination(p, picked);
        await this.handOver(p, to, !picked);
        line = picked ? `✅ ${chosen}` : `⌛ No tap in 10 min: new ${p.s.name} job`;
      }
    });
    if (r === "busy") return undefined;
    if (r === "done") return line;
    if (!this.pending.delete(msgId)) return undefined; // a tap finished it in the meantime
    return before || deleted; // a handed-over message can be tidied up, so it can be gone too
  }

  private async handOver(p: PendingRoute<Turn>, to: Parameters<JobRouteDeps<Turn>["route"]>[1], untapped: boolean): Promise<void> {
    if (!(await this.d.route({ ...p, s: this.d.stack(p.s.name) ?? p.s }, to, untapped))) throw new Error("the copy could not be posted");
  }

  private destination(p: PendingRoute<Turn>, picked: RoutePick = "new"): { to: Parameters<JobRouteDeps<Turn>["route"]>[1]; chosen: string } {
    if (picked === "job") return { to: { job: p.job }, chosen: `existing job \`${p.job.id}\`` };
    if (picked === "new") return { to: undefined, chosen: "new job" };
    const name = picked.slice("stack:".length);
    const stack = this.d.stack(name);
    return stack ? { to: { stack }, chosen: `${stack.emoji} ${stack.name} stack` } : { to: undefined, chosen: `new job (stack ${name} is gone: new ${p.s.name} job)` };
  }

  private refs(msgId: string): Pick<PendingRoute<Turn>, "menu" | "warning"> {
    return this.pending.peek(msgId) ?? {};
  }

  /** The warning says "I keep trying": the result replaces it. */
  private async closeWarning(warning: MessageIds | undefined, line: string): Promise<void> {
    await this.editMenu(warning, async (m) => void (await m.edit({ content: line })));
  }

  /** A failure here never starts a message again: it is only logged. */
  private async editMenu(ref: MessageIds | undefined, work: (menu: Message) => Promise<void>): Promise<void> {
    if (!ref) return;
    try {
      const menu = await this.d.fetchMessage(ref.channelId, ref.id);
      if (menu) await work(menu);
    } catch (e) {
      this.d.log(`jobroute: message ${ref.id} not changed: ${(e as Error).message}`);
    }
  }
}

const closedMenu = (menu: string, line: string): string => `${menu.replace(WAIT_LINE, "")}\n\n${line}`.slice(0, 2000);
