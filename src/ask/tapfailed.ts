/** Card fm-remove-button-guard (owner 2026-11-26): a failed button or menu never stays silent. */
import { MessageFlags } from "discord.js";
import type { ClosedSet } from "./ask-parse.ts";

export interface Tappable {
  isRepliable(): boolean;
  replied?: boolean;
  deferred?: boolean;
  reply(b: { content: string; flags: number }): Promise<unknown>;
  followUp(b: { content: string; flags: number }): Promise<unknown>;
}

/**
 * Acknowledge a tap whose answer is already stored. Discord drops a tap after 3 s ("Unknown interaction"); a throw here
 * ended the handler, so the stored answer never reached the agent that asked (2026-12-27). A failed acknowledgement is
 * logged, `edit` changes the menu message directly, and the caller goes on. Never throws.
 */
export async function ackStored(ack: () => Promise<unknown>, edit: (() => Promise<unknown>) | null, what: string, log: (s: string) => void): Promise<void> {
  const failed = (step: string) => (e: unknown) => {
    log(`${what} ${step} failed, the stored answer still goes on: ${(e as Error)?.message ?? String(e)}`);
    return false;
  };
  const acked = await ack().then(() => true, failed("acknowledgement"));
  if (!acked && edit) await edit().catch(failed("message edit"));
}

/** Show a stored answer on its menu message: a button updates it, a text box acknowledges first and then edits it. Never throws. */
export async function showStored<B>(
  i: { isButton(): boolean; update?(b: B): Promise<unknown>; deferUpdate(): Promise<unknown> },
  msg: { edit(b: B): Promise<unknown> }, body: B, what: string, log: (s: string) => void,
): Promise<void> {
  if (i.isButton() && i.update) return ackStored(() => i.update!(body), () => msg.edit(body), what, log);
  await ackStored(() => i.deferUpdate(), null, what, log);
  await ackStored(() => msg.edit(body), null, `${what} (menu text)`, log);
}

/** The answer turns this process sends or sent, so a second tap on the same option (a slow bot invites these) sends none. */
export class AnswerTurns {
  private readonly started = new Set<string>();
  constructor(private readonly log: (s: string) => void = () => {}) {}
  /** Call at once when the answer is stored: the second tap can come in before the first one is acknowledged. */
  start(setId: string): void {
    this.started.add(setId);
  }
  /**
   * Run the send. A failed one runs once more: the owner's second tap, his own retry, was ignored during the first
   * (`turn` throws only while the answer is not handed over). A second failure frees the set, so the owner's next tap
   * sends the answer.
   */
  async send(setId: string, turn: () => Promise<void>): Promise<void> {
    try {
      await turn().catch((e: unknown) => {
        this.log(`ask ${setId}: sending the answer failed, trying once more: ${(e as Error)?.message ?? String(e)}`);
        return turn();
      });
    } catch (e) {
      this.failed(setId);
      throw e;
    }
  }
  /** The turn was not sent: the owner's next tap sends the answer. */
  failed(setId: string): void {
    this.started.delete(setId);
  }
  /** False for a set closed by a copied answer: no turn went out from its own menu. */
  isDoubleTap(closed: Pick<ClosedSet, "setId" | "questions" | "answers" | "closedAt"> | null, qi: number, pick: number | null, now = Date.now()): boolean {
    const q = closed?.questions[qi];
    if (pick === null || !closed || !q || !this.started.has(closed.setId) || now - closed.closedAt >= 60_000) return false;
    return closed.answers?.[q.id]?.join() === q.options[pick];
  }
}

/** Log the error, then answer the tap with an ephemeral reason (followUp when already answered). */
export function tapFailed(i: Tappable, what: string, e: unknown, log: (s: string) => void): Promise<void> {
  const msg = (e as Error)?.message ?? String(e);
  log(`${what} error: ${msg}`);
  if (!i.isRepliable()) return Promise.resolve();
  const body = { content: `⚠️ ${what} failed: ${msg}`.slice(0, 1900), flags: MessageFlags.Ephemeral as number };
  return (i.replied || i.deferred ? i.followUp(body) : i.reply(body)).then(() => {}, () => {});
}
