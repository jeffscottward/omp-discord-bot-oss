/**
 * ⛔ Deny button of an approval message (owner 2026-11-08, card deny-button). Owner only. Denying cancels the pending
 * request with a "denied" receipt (what the waiting `omp-approve --wait` and the session's next prompt get), keeps the
 * Approve/Deny buttons visible but disabled, and ends the message with a "⛔ Denied" line.
 */
import { MessageFlags } from "discord.js";
import { DENIED_LINE, DENY_PREFIX } from "./approvals.ts";

export type DenyResult = "cancelled" | "running" | "unknown";

/** The parts of a discord.js ButtonInteraction the handler uses (tests pass a fake). */
export interface DenyPress<Row> {
  customId: string;
  message: { content: string };
  reply(o: { content: string; flags: number }): Promise<unknown>;
  update(o: { content?: string; components: Row[] }): Promise<unknown>;
}

export interface DenyDeps<Row> {
  /** The owner pressed it, on the bot's own message in the owner's guild or DM (main.ts buttonAllowed). */
  allowed: boolean;
  deny: (id: string, by: string) => DenyResult;
  /** The Approve/Deny row; `disabled` greys out both buttons. */
  row: (id: string, recommendDeny: boolean, disabled: boolean) => Row;
  log: (s: string) => void;
}

/** The message text once denied: the line is added once, within Discord's 2000 characters, never inside a cut ``` block. */
export function deniedContent(content: string): string {
  if (content.includes(DENIED_LINE)) return content;
  let body = content.slice(0, 2000 - DENIED_LINE.length - 6);
  if ((body.match(/```/g)?.length ?? 0) % 2) body += "\n```";
  return `${body}\n\n${DENIED_LINE}`;
}

export async function handleDenyPress<Row>(i: DenyPress<Row>, d: DenyDeps<Row>): Promise<DenyResult | "not-owner"> {
  if (!d.allowed) {
    await i.reply({ content: "Only the owner can deny.", flags: MessageFlags.Ephemeral });
    return "not-owner";
  }
  const id = i.customId.slice(DENY_PREFIX.length);
  const r = d.deny(id, "the owner (⛔ Deny button)");
  d.log(`deny-button: ${id} -> ${r}`);
  if (r === "cancelled") {
    const recommended = i.message.content.includes("Recommended: Deny");
    await i.update({ content: deniedContent(i.message.content), components: [d.row(id, recommended, true)] });
    return r;
  }
  // Running or already closed (a second press, approved, expired): the message stays as it is.
  const why = r === "running" ? "is already running; it cannot be denied now" : "is no longer pending (already ran, denied or expired)";
  await i.reply({ content: `\`${id}\` ${why}.`, flags: MessageFlags.Ephemeral });
  return r;
}
