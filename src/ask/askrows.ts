/**
 * Button rows of one question menu (src/main.ts sendQuestions). Short number buttons, one per option; multi-select
 * adds "✅ Done"; there ✏️ Other keeps a note (green when set) that Done sends with the picks. Owner 2026-10-25 (card ask-cancel-button): every menu has a 🚫 Cancel button on its own row.
 * Card deny-button (owner 2026-11-08): an approval question's Deny option is a "⛔ Deny" button, red, or green and
 * "⛔ Deny (Recommended)" when the asker advises deny. Once denied, the rows stay visible but disabled.
 * Discord allows 5 rows of 5 buttons, so options get at most 4 rows (20 buttons, Done included); options past that
 * stay in the message text and the owner can type the answer.
 */
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import { AskStore, denyIndex, isOtherOption, type AskQuestion } from "./ask.ts";

export const ASK_CANCEL_PREFIX = "askcancel:";
export const ASK_DELETE_PREFIX = "askdel:";
/** 🔁 Ask again on an expired menu (owner 2026-10-23, Discord UX item 3). */
export const ASK_AGAIN_PREFIX = "askagain:";
/** Card autogrind-auto-decider: ↩️ Reverse on a 🤖 decided line (stays after its set closes: card decided-line-reverse-button). */
export const AUTODEC_PREFIX = "autodec:";
const MAX_OPTION_BUTTONS = 20;

export function askRows(setId: string, qi: number, q: AskQuestion, picked = new Set<number>(), note = "", opts: { disabled?: boolean } = {}): ActionRowBuilder<ButtonBuilder>[] {
  const max = q.multi ? MAX_OPTION_BUTTONS - 1 : MAX_OPTION_BUTTONS;
  const deny = denyIndex(q);
  const button = (oi: number): ButtonBuilder => {
    const o = q.options[oi]!;
    const b = new ButtonBuilder().setCustomId(`${AskStore.customId(setId, qi)}:${isOtherOption(o) ? "other" : oi}`);
    if (oi === deny) {
      const rec = q.recommended === oi;
      return b.setLabel(`${oi + 1} ⛔ Deny${rec ? " (Recommended)" : ""}`).setStyle(rec ? ButtonStyle.Success : ButtonStyle.Danger);
    }
    return b
      .setLabel(isOtherOption(o) ? `${oi + 1} ✏️` : String(oi + 1))
      .setStyle(picked.has(oi) || (isOtherOption(o) && note) ? ButtonStyle.Success : q.recommended === oi ? ButtonStyle.Primary : ButtonStyle.Secondary);
  };
  // Options past the button limit stay in the text, but ✏️ Other and ⛔ Deny always keep their buttons.
  const other = q.options.findIndex((o) => isOtherOption(o));
  const keep = [...new Set([deny, other].filter((k) => k >= 0))];
  const shown = [...q.options.keys()].filter((k) => !keep.includes(k)).slice(0, max - keep.length).concat(keep).sort((a, b) => a - b);
  const buttons = shown.map(button);
  if (q.multi) buttons.push(new ButtonBuilder().setCustomId(`${AskStore.customId(setId, qi)}:done`).setLabel("✅ Done").setStyle(ButtonStyle.Primary));
  buttons.push(new ButtonBuilder().setCustomId(`${ASK_CANCEL_PREFIX}${setId}`).setLabel("Cancel question").setEmoji("🚫").setStyle(ButtonStyle.Danger));
  if (opts.disabled) for (const b of buttons) b.setDisabled(true);
  const cancel = buttons.pop()!;
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(buttons.slice(i, i + 5)));
  rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(cancel));
  return rows;
}

/** Card deny-button: the store pick is the question's Deny option (the menu then keeps its buttons, disabled). */
export function isDenyPick(q: AskQuestion, values: number[]): boolean {
  const deny = denyIndex(q);
  return deny >= 0 && values.length === 1 && values[0] === deny;
}

/** The line a picked menu ends with: "✅ **2**" (+ ✏️ note), or "⛔ **Denied**" for the Deny button (card deny-button). */
export function pickedLine(q: AskQuestion, values: number[], note: string): string {
  if (isDenyPick(q, values)) return `⛔ **Denied** (${values[0]! + 1}) · nothing was approved.`;
  const doneLine = [values.length ? `**${values.map((v) => v + 1).join(", ")}**` : "", note ? `✏️ *${note.replace(/[*_`]/g, "").slice(0, 300)}*` : ""].filter(Boolean).join(" + ");
  return `✅ ${doneLine}`;
}

type Comp = { disabled?: boolean | null; components?: readonly Comp[] };
/** Card deny-button: a message still has a tappable button (a denied menu keeps its buttons, all disabled). */
export const hasLiveButtons = (m: { components: readonly unknown[] }): boolean =>
  (m.components as readonly Comp[]).some((row) => (row.components ?? [row]).some((c) => !c.disabled));

/** Owner 2026-11-03 (card bot-ask-multi-other): the menu text with the pending ✏️ Other note shown (or removed) at its end. */
export const NOTE_MARK = "\n\n✏️ Note (sent with ✅ Done): ";
export function withNote(content: string, note: string): string {
  const i = content.lastIndexOf(NOTE_MARK);
  const base = i >= 0 ? content.slice(0, i) : content;
  if (!note) return base;
  // Shorten the note to fit; never cut the menu text (its options and hint must stay).
  const room = 2000 - base.length - NOTE_MARK.length - 2;
  if (room < 20) return base;
  const shown = note.replace(/[*_`]/g, "").slice(0, Math.min(300, room));
  return `${base}${NOTE_MARK}*${shown}*`;
}

/** Card ask-question-truncation: the message text after a tap. The question text is never cut: when the picked line
 * does not fit in the same 2000-char message, the message keeps its text and `extra` is sent as its own message. */
export function pickedUpdate(content: string, picked: string): { content: string; extra?: string } {
  const base = withNote(content, "");
  const joined = `${base}\n\n${picked}`;
  return joined.length <= 2000 ? { content: joined } : { content: base, extra: picked.slice(0, 2000) };
}
