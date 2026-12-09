/** Card fm-remove-button-guard (owner 2026-11-26): a failed button or menu never stays silent. */
import { MessageFlags } from "discord.js";

export interface Tappable {
  isRepliable(): boolean;
  replied?: boolean;
  deferred?: boolean;
  reply(b: { content: string; flags: number }): Promise<unknown>;
  followUp(b: { content: string; flags: number }): Promise<unknown>;
}

/** Log the error, then answer the tap with an ephemeral reason (followUp when already answered). */
export function tapFailed(i: Tappable, what: string, e: unknown, log: (s: string) => void): Promise<void> {
  const msg = (e as Error)?.message ?? String(e);
  log(`${what} error: ${msg}`);
  if (!i.isRepliable()) return Promise.resolve();
  const body = { content: `⚠️ ${what} failed: ${msg}`.slice(0, 1900), flags: MessageFlags.Ephemeral as number };
  return (i.replied || i.deferred ? i.followUp(body) : i.reply(body)).then(() => {}, () => {});
}
