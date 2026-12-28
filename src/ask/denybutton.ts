/**
 * Taps on the Approve and ⛔ Deny buttons of an approval message. Owner only.
 *
 * Discord drops a tap that gets no answer in 3 s (card approve-button-ack-in-time: the owner approved, the command ran,
 * and he saw only "did not respond in time"). So the acknowledgement is the first call, and the result goes out with the
 * bot's own login (a reply and an edit), which also works for an expired tap.
 *
 * Deny (owner 2026-11-08, card deny-button) cancels the pending request with a "denied" receipt (what the waiting
 * `omp-approve --wait` and the session's next prompt get), keeps both buttons visible but disabled, and ends the message
 * with a "⛔ Denied" line.
 */
import { MessageFlags } from "discord.js";
import { APPROVE_PREFIX, DENIED_LINE, DENY_PREFIX, type ApproveOutcome, type ApproveResult } from "./approvals.ts";
import { editReopening, type Reopenable } from "./buttonjanitor.ts";
import { ackStored } from "./tapfailed.ts";

export type DenyResult = "cancelled" | "running" | "unknown";

/** Message options of a status line (main.ts QUIET: no ping, no sound). */
export interface Quiet {
  flags: MessageFlags.SuppressNotifications;
  allowedMentions: { parse: [] };
}
type StatusBody = { content: string } & Quiet;

/** The parts of a discord.js ButtonInteraction the handlers use (tests pass a fake). */
export interface ApprovalPress<Row> {
  customId: string;
  user: { id: string };
  createdTimestamp: number;
  message: {
    content: string;
    channel: object;
    edit(o: { content?: string; components: Row[] }): Promise<unknown>;
    reply(o: StatusBody & { failIfNotExists: false }): Promise<unknown>;
  };
  reply(o: { content: string; flags: MessageFlags.Ephemeral }): Promise<unknown>;
  deferUpdate(): Promise<unknown>;
  followUp(o: StatusBody): Promise<unknown>;
}

interface PressDeps {
  /** The owner pressed it, on the bot's own message in the owner's guild or DM (main.ts buttonAllowed). */
  allowed: boolean;
  quiet: Quiet;
  log: (s: string) => void;
}

export interface DenyDeps<Row> extends PressDeps {
  deny: (id: string, by: string) => DenyResult;
  /** The Approve/Deny row; `disabled` greys out both buttons. */
  row: (id: string, recommendDeny: boolean, disabled: boolean) => Row;
  /** Update the owner boards. Called last: a redraw can block the bot for seconds. */
  changed: (r: DenyResult) => void;
}

export interface ApproveDeps extends PressDeps {
  approve: (id: string) => ApproveResult;
  outcome: (id: string) => ApproveOutcome;
  /** As in DenyDeps. */
  changed: (r: ApproveResult) => void;
}

const errorText = (e: unknown): string => (e as Error)?.message ?? String(e);

/** Acknowledge the tap now, without waiting; the answers need no tap. None of them throws. */
function answerTap<Row>(i: ApprovalPress<Row>, button: string, id: string, d: PressDeps) {
  const what = `${button} ${id}`;
  const acked = ackStored(() => i.deferUpdate(), null, what, d.log);
  const say = async (content: string): Promise<void> => {
    const body = { content, ...d.quiet };
    try {
      await i.message.reply({ ...body, failIfNotExists: false }); // a deleted request message must not hide the status
    } catch (e) {
      d.log(`${what} status reply failed: ${errorText(e)}`);
      await acked;
      await i.followUp(body).catch((err: unknown) => d.log(`${what} status follow-up failed: ${errorText(err)}`));
    }
  };
  return {
    say,
    /** The approve/deny step threw: the buttons stay, and a second tap shows the state. */
    fail: (e: unknown): Promise<void> => {
      d.log(`${what} error: ${errorText(e)}`);
      return say(`⚠️ \`${id}\` ${button} failed: ${errorText(e)}`.slice(0, 1900));
    },
    /** `thread` {}: do not open an archived thread for the edit. */
    edit: (body: { content?: string; components: Row[] }, thread: object = i.message.channel): Promise<boolean> =>
      editReopening(thread as Reopenable, () => i.message.edit(body), (m) => d.log(`${what} ${m}`)),
    changed: (update: () => void): void => {
      try {
        update();
      } catch (e) {
        d.log(`${what} board update failed: ${errorText(e)}`);
      }
    },
  };
}

const tapAge = (i: { createdTimestamp: number }): string => `(tap ${Date.now() - i.createdTimestamp} ms old)`;

/** The status text of an Approve tap. A tap on a request that is no longer pending says what became of it. */
export function approveText(id: string, r: ApproveResult, outcome: ApproveOutcome): string {
  if ((r === "gone" || r === "unknown") && outcome) {
    if (outcome === "claimed")
      return `\`${id}\` was already approved. It runs only one time, so nothing new was started. No result yet: it still runs, or a bot restart stopped it.`;
    if (outcome.status === "ran") return `\`${id}\` already ran one time (${outcome.detail}). Nothing new was started.`;
    return `\`${id}\` is closed (${outcome.status}). Nothing new was started.`;
  }
  return {
    started: `▶️ \`${id}\` approved — running. The result follows here.`,
    gone: `\`${id}\` is no longer pending (already ran, denied or expired).`,
    changed: `\`${id}\` changed after it was posted. Nothing ran.`,
    expired: `\`${id}\` expired. Nothing ran.`,
    unknown: `\`${id}\` is not a pending approval I posted.`,
    off: "Trusted mode is off, so the button is disabled. Use the HEELER approval tab.",
  }[r];
}

export async function handleApprovePress<Row>(i: ApprovalPress<Row>, d: ApproveDeps): Promise<ApproveResult | "not-owner" | "failed"> {
  if (!d.allowed) {
    d.log(`approve-button: refused from ${i.user.id}`);
    await i.reply({ content: "Only the owner can approve.", flags: MessageFlags.Ephemeral });
    return "not-owner";
  }
  const id = i.customId.slice(APPROVE_PREFIX.length);
  const tap = answerTap(i, "approve-button", id, d);
  let r: ApproveResult;
  let outcome: ApproveOutcome;
  try {
    r = d.approve(id);
    outcome = d.outcome(id);
  } catch (e) {
    await tap.fail(e);
    return "failed";
  }
  d.log(`approve-button: ${id} -> ${r} ${tapAge(i)}`);
  // Card deny-button: a denied message keeps its "⛔ Denied" line and its disabled buttons.
  const buttonsGone = i.message.content.includes(DENIED_LINE) || tap.edit({ components: [] }, {});
  await tap.say(approveText(id, r, outcome));
  if (!(await buttonsGone)) await tap.edit({ components: [] }); // an archived thread: the reply has opened it now
  tap.changed(() => d.changed(r));
  return r;
}

/** The message text once denied: the line is added once, within Discord's 2000 characters, never inside a cut ``` block. */
export function deniedContent(content: string): string {
  if (content.includes(DENIED_LINE)) return content;
  let body = content.slice(0, 2000 - DENIED_LINE.length - 6);
  if ((body.match(/```/g)?.length ?? 0) % 2) body += "\n```";
  return `${body}\n\n${DENIED_LINE}`;
}

export async function handleDenyPress<Row>(i: ApprovalPress<Row>, d: DenyDeps<Row>): Promise<DenyResult | "not-owner" | "failed"> {
  if (!d.allowed) {
    await i.reply({ content: "Only the owner can deny.", flags: MessageFlags.Ephemeral });
    return "not-owner";
  }
  const id = i.customId.slice(DENY_PREFIX.length);
  const tap = answerTap(i, "deny-button", id, d);
  let r: DenyResult;
  try {
    r = d.deny(id, "the owner (⛔ Deny button)");
  } catch (e) {
    await tap.fail(e);
    return "failed";
  }
  d.log(`deny-button: ${id} -> ${r} ${tapAge(i)}`);
  if (r === "cancelled") {
    const recommended = i.message.content.includes("Recommended: Deny");
    await tap.edit({ content: deniedContent(i.message.content), components: [d.row(id, recommended, true)] });
  } else {
    // Running or already closed (a second press, approved, expired): the message stays as it is.
    const why = r === "running" ? "is already running; it cannot be denied now" : "is no longer pending (already ran, denied or expired)";
    await tap.say(`\`${id}\` ${why}.`);
  }
  tap.changed(() => d.changed(r));
  return r;
}
