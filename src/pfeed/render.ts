/** Discord rendering for the personal feed (card personal-email-feed). Pure: returns raw API message payloads. */
import type { Draft, Item } from "./store";
import { safeField } from "./mailredact";
import { bucket } from "./rules";
import { isNoReply } from "./rules";

export const BTN_PREFIX = "pf1:";
export const MODAL_PREFIX = "pf1m:";

export type FeedAction = "done" | "reply" | "send" | "cancel";

export interface Payload {
  content?: string;
  embeds: Record<string, unknown>[];
  components: Record<string, unknown>[];
}

export function buttonId(action: FeedAction, key: string): string {
  const id = `${BTN_PREFIX}${action}:${key}`;
  if (id.length > 100) throw new Error("button id too long");
  return id;
}

export function parseButtonId(id: string): { action: FeedAction; key: string } | null {
  const m = /^pf1:(done|reply|send|cancel):(.+)$/.exec(id);
  return m ? { action: m[1] as FeedAction, key: m[2]! } : null;
}

export function gmailLink(account: string, threadId: string): string {
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(account)}#all/${encodeURIComponent(threadId)}`;
}

/** Only Google Calendar's own event links are shown. */
export function calendarLink(htmlLink: string | null): string | null {
  return htmlLink && /^https:\/\/www\.google\.com\/calendar\/event\?[\w=&%-]+$/.test(htmlLink) ? htmlLink : null;
}

const linkBtn = (label: string, url: string) => ({ type: 2, style: 5, label, url });
const btn = (label: string, id: string, style: 1 | 2 | 3 | 4) => ({ type: 2, style, label, custom_id: id });
const row = (components: Record<string, unknown>[]) => ({ type: 1, components });

export function replyAllowed(it: Item): boolean {
  return bucket(it.bucket ?? "other").reply && !!it.reply_to && !isNoReply(it.reply_to);
}

export function renderItem(it: Item, account: string, opts: { again?: boolean } = {}): Payload {
  const b = bucket(it.bucket ?? "other");
  const title = `${opts.again ? "🔁 Still open · " : ""}${b.emoji} ${b.label}${it.action ? " · ACTION" : ""}`;
  const fields: Record<string, unknown>[] = [];
  let description: string;
  if (b.fields === "money") {
    // Owner rule: merchant, amount and date only (card personal-feed-code-gaps, G4): no sender fallback, no placeholders.
    const parts = [it.merchant ? safeField(it.merchant, 60) : "", it.amount ? safeField(it.amount, 24) : "", it.date ? safeField(it.date, 30) : ""];
    description = parts.filter(Boolean).join(" · ") || "Details in Gmail.";
  } else if (b.fields === "health") {
    description = `From ${safeField(it.sender_domain ?? "?", 80)}`;
  } else {
    description = safeField(it.summary ?? it.subject ?? "", 300);
    if (it.sender) fields.push({ name: "From", value: safeField(it.sender, 100), inline: true });
  }
  const buttons: Record<string, unknown>[] = [];
  if (it.thread_id) buttons.push(linkBtn("📱 Open in Gmail", gmailLink(account, it.thread_id)));
  if (it.action && replyAllowed(it)) buttons.push(btn("↩️ Reply", buttonId("reply", it.key), 2));
  if (it.action) buttons.push(btn("✅ Done", buttonId("done", it.key), 3));
  return {
    embeds: [{ title, description: description || "(no summary)", color: b.color, fields, footer: { text: it.key.slice(0, 40) } }],
    components: buttons.length ? [row(buttons)] : [],
  };
}

export function renderReminder(it: Item, timeLabel: string): Payload {
  const b = bucket(it.bucket ?? "scheduling");
  const link = calendarLink(it.link);
  return {
    embeds: [{ title: `${b.emoji} ${b.label} · starts ${timeLabel}`, description: safeField(it.summary ?? it.subject ?? "", 200), color: b.color }],
    components: link ? [row([linkBtn("📱 Open in Calendar", link)])] : [],
  };
}

export function renderInvite(it: Item, whenLabel: string): Payload {
  const b = bucket(it.bucket ?? "scheduling");
  const link = calendarLink(it.link);
  return {
    embeds: [{ title: `🆕 New invite · ${b.emoji} ${b.label}`, description: `${safeField(it.summary ?? it.subject ?? "", 200)}\n${whenLabel} · not answered`, color: b.color }],
    components: link ? [row([linkBtn("📱 Open in Calendar", link)])] : [],
  };
}

export function renderPlan(dayLabel: string, lines: string[]): Payload {
  return {
    embeds: [{ title: `🗓 ${dayLabel}`, description: lines.length ? lines.slice(0, 25).map((l) => safeField(l, 200)).join("\n").slice(0, 4000) : "No timed events today.", color: 0x5865f2 }],
    components: [],
  };
}

/** Card personal-feed-unreachable-hold: the line names its start time, because a held line can cover more than a day. */
export function renderDropLine(counts: Record<string, number>, sinceMs: number): string {
  return `🗑 Dropped since <t:${Math.floor(sinceMs / 1000)}:f>: ${counts.noise ?? 0} noise, ${counts.secret ?? 0} secret (login codes and security mail; open Gmail to see them).`;
}

export function renderDraftPreview(d: Draft): Payload {
  return {
    embeds: [
      {
        title: "✉️ Confirm send",
        description: `**To:** ${d.to_addr}\n**Subject:** ${d.subject.slice(0, 250)}\n**Text:**\n${d.body.slice(0, 3500)}\n\nNothing is sent until you tap 📤 Send (valid 15 min).`,
        color: 0xf0b232,
      },
    ],
    components: [row([btn("📤 Send", buttonId("send", d.id), 3), btn("✖ Cancel", buttonId("cancel", d.id), 4)])],
  };
}

export function renderMoreOpen(n: number, links: string[]): string {
  return `🔁 +${n} more open: ${links.slice(0, 10).join(" ")}`;
}
