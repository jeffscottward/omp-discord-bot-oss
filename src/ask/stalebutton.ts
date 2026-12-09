/**
 * Card ux-audit-f (UX audit group F: "Stale forms / buttons"):
 * Pure, unit-testable helpers for:
 *  - immediately stripping stale/expired/post-restart buttons when the owner taps them (so dead buttons never stay live
 *    on Discord for the owner to re-tap), and
 *  - identifying already-answered repeat question messages in open multi-question sets (`r.filled`) so their buttons are
 *    stripped immediately instead of sitting live until the whole set closes.
 */
import { type APIActionRowComponent, type APIComponentInMessageActionRow, MessageFlags } from "discord.js";
import type { AskSet } from "./ask.ts";
import { hasLiveButtons } from "./askrows.ts";
import { strippedRows, withLine } from "./buttonjanitor.ts";
import { isOpenAnswer } from "./reask.ts";

export type StaleRow = APIActionRowComponent<APIComponentInMessageActionRow>;

export interface StaleButtonInteraction {
  message?: { content: string; components?: readonly unknown[] };
  update(body: { content?: string; components: StaleRow[] }): Promise<unknown>;
  reply(body: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
  followUp(body: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
}

export interface StaleModalInteraction {
  message?: {
    content: string;
    components?: readonly unknown[];
    edit(body: { content?: string; components: StaleRow[] }): Promise<unknown>;
  } | null;
  deferUpdate(): Promise<unknown>;
  reply(body: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
  followUp(body: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
}

export interface ClearStaleTapOpts {
  /** Ephemeral notice explaining why the tap did nothing. */
  notice: string;
  /** Optional closing line added to the message when stale components are stripped. */
  line?: string;
  /** Custom content transformer when stripping (takes precedence over `line`, e.g. `closedCard`). */
  content?: (current: string) => string;
  /** Preserve buttons matching KEEP_PREFIXES (🔁 Ask again, 🗑️ Delete message, ↩️ Reverse). Default false -> `[]`. */
  keepKept?: boolean;
}

function nextPayload(
  msg: { content: string; components?: readonly unknown[] } | undefined,
  opts: ClearStaleTapOpts,
): { content?: string; components: StaleRow[] } | null {
  let components: StaleRow[] = [];
  if (msg?.components !== undefined) {
    if (opts.keepKept) {
      const kept = strippedRows(msg.components);
      if (!kept) return null; // nothing stale on the message (empty, all disabled, or kept-only)
      // Kept rows are Discord's own API component JSON read back from this message (see strippedRows).
      components = kept as StaleRow[];
    } else if (!hasLiveButtons({ components: msg.components })) {
      return null; // message already stripped or all buttons disabled
    }
  }
  let content: string | undefined;
  if (msg) {
    if (opts.content) content = opts.content(msg.content);
    else if (opts.line) content = withLine(msg.content, opts.line);
  }
  return { ...(content !== undefined ? { content } : {}), components };
}

/**
 * Strip stale buttons on a dead button tap via `i.update(...)`, then send an ephemeral `followUp` explaining why.
 * Falls back to an ephemeral `reply` if nothing was stale or if updating the message fails (e.g. deleted message).
 * Returns `true` when the message components were updated.
 */
export async function clearStaleButtonTap(i: StaleButtonInteraction, opts: ClearStaleTapOpts): Promise<boolean> {
  const body = nextPayload(i.message, opts);
  if (!body) {
    await i.reply({ content: opts.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
    return false;
  }
  try {
    await i.update(body);
    await i.followUp({ content: opts.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  } catch {
    await i.reply({ content: opts.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
    return false;
  }
}

/**
 * Strip stale buttons on a dead modal submit via `deferUpdate()` + `i.message.edit(...)`, then send an ephemeral
 * `followUp`. Falls back to an ephemeral `reply` when there is no editable message or `deferUpdate` fails.
 * Returns `true` when the message was edited.
 */
export async function clearStaleModalTap(i: StaleModalInteraction, opts: ClearStaleTapOpts): Promise<boolean> {
  const msg = i.message ?? undefined;
  const body = msg ? nextPayload(msg, opts) : null;
  if (!msg || !body) {
    await i.reply({ content: opts.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
    return false;
  }
  try {
    await i.deferUpdate();
  } catch {
    await i.reply({ content: opts.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
    return false;
  }
  const edited = await msg.edit(body).then(() => true, () => false);
  await i.followUp({ content: opts.notice, flags: MessageFlags.Ephemeral }).catch(() => {});
  return edited;
}

/**
 * Message ids of questions inside an open multi-question set (`r.filled` from `AskStore.answerRepeats`) that now have a
 * concrete (non-clarify) answer recorded, so their Discord menu buttons can be stripped immediately.
 */
export function filledRepeatMessageIds(set: Pick<AskSet, "questions" | "answers" | "messageIds">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let qi = 0; qi < set.questions.length; qi++) {
    const q = set.questions[qi]!;
    const ans = set.answers[q.id];
    if (!ans?.length || isOpenAnswer(ans)) continue;
    const mid = set.messageIds?.[String(qi)];
    if (!mid || seen.has(mid)) continue;
    seen.add(mid);
    out.push(mid);
  }
  return out;
}
