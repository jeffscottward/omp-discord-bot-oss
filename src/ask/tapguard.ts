/**
 * Acknowledge first, work later (card bot-tap-no-response-0101, owner 2027-01-01: "Tap and result. I hate getting this error").
 *
 * Discord shows "The application didn't respond in time" when a tap gets no acknowledgement in 3 s. Earlier fixes made
 * single handlers faster or put their acknowledgement first. Every other handler could still be late, and most of them
 * swallowed the failure, so the log did not show it. `ackFirst()` is the one way in for every tap:
 *
 * - Buttons, menus and text boxes: the acknowledgement (`deferUpdate`) leaves before the handler starts.
 * - A button that opens a text box must answer with that box, and a slash command picks public or private itself. These
 *   keep their own first answer; when none has left after `handlerMs`, the guard acknowledges.
 * - The handler keeps its normal calls. After an acknowledgement by the guard, `update()` edits the message, `reply()`
 *   sends a follow-up, and so on.
 * - An acknowledgement that gets no answer from Discord is sent again on a second request, because one dead connection
 *   would hold the first one for 15 s.
 * - Each acknowledgement writes one log line: id, age of the tap, tries, and the longest event loop hold. A failed answer
 *   through the tap is logged here before the handler sees it, so a handler's own `.catch(() => {})` hides nothing.
 * - Discord refuses a late acknowledgement ("Unknown interaction"). Then edits and public replies go out with the bot's
 *   own login. Any other refusal (for example a text that is too long) leaves the tap open for the handler's error text.
 */
import { MessageFlags } from "discord.js";

/** Discord drops a tap after this time. */
export const TAP_LIMIT_MS = 3_000;
/** Too late, or Discord does not know the tap. No answer through it can work any more. */
const UNKNOWN_INTERACTION = 10062;
/** The tap has no webhook: unknown webhook, expired token. */
const DEAD_TAP = new Set<unknown>([UNKNOWN_INTERACTION, 10015, 50027]);
/** Another try was accepted: the tap is acknowledged. */
const ALREADY_ACKNOWLEDGED = 40060;
/** After the limit, a hold may have kept Discord's answer waiting in the socket: read it before giving up. */
const GRACE_MS = 250;

export const WORKING_TEXT = "⏳ Working…";
export const MODAL_LATE_TEXT = "⌛ I was too slow to open the text box. Tap the button again.";
export const PRIVATE_LOST_TEXT = "⚠️ Your tap arrived, but Discord dropped my private answer. Check the result before you tap again.";

type Body = string | object;

/** The parts of a discord.js interaction that the guard uses (tests pass a fake). */
export interface Tap {
  createdTimestamp: number;
  customId?: string;
  commandName?: string;
  user: { id: string };
  deferred: boolean | null;
  replied: boolean | null;
  message?: { edit(o: unknown): Promise<unknown>; reply(o: unknown): Promise<unknown> } | null;
  webhook: {
    send(o: unknown): Promise<unknown>;
    editMessage(id: string, o: unknown): Promise<unknown>;
    fetchMessage(id: string): Promise<unknown>;
    deleteMessage(id: string): Promise<unknown>;
  };
  reply(o: unknown): Promise<unknown>;
  deferReply(o?: unknown): Promise<unknown>;
  deferUpdate?(): Promise<unknown>;
  update?(o: unknown): Promise<unknown>;
  showModal?(m: unknown): Promise<unknown>;
}

export interface TapDeps {
  log: (line: string) => void;
  ownerId: string;
  /** True for a button whose handler may answer with a text box. */
  opensModal: (customId: string) => boolean;
  /** Longest event loop hold of the last seconds, in ms. */
  loopHold: () => number;
  /** A handler with its own first answer gets this long (ms after the tap). */
  handlerMs?: number;
  /** Send the acknowledgement again after this long without an answer. */
  retryMs?: number;
}

type AckName = "reply" | "deferReply" | "deferUpdate" | "update" | "showModal";

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const errCode = (e: unknown): unknown => (e && typeof e === "object" && "code" in e ? e.code : undefined);
/** A request that did not get through, not an answer from Discord and not an error of our own (a missing file). */
const isNetworkError = (e: unknown): boolean => {
  if (!(e instanceof Error)) return false;
  if ("status" in e && typeof e.status === "number") return e.status >= 500;
  return /abort|timeout|ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR|socket|connection|connect\b|fetch failed/i.test(`${e.name} ${String(errCode(e) ?? "")} ${e.message}`);
};
const isPrivate = (o: unknown): boolean =>
  Boolean(o && typeof o === "object" && (("flags" in o && typeof o.flags === "number" && o.flags & MessageFlags.Ephemeral) || ("ephemeral" in o && o.ephemeral)));
const asObject = (o: Body): object => (typeof o === "string" ? { content: o } : o);

/** Acknowledge tap `i`, then run `handle`. Never throws. */
export function ackFirst<I extends Tap>(i: I, handle: (i: I) => void, d: TapDeps): void {
  const handlerMs = d.handlerMs ?? 1_500;
  const retryMs = d.retryMs ?? 700;
  const id = (i.customId ?? `/${i.commandName ?? "?"}`).slice(0, 100);
  const age = () => Date.now() - i.createdTimestamp;
  const received = age();
  const message = i.message ?? null;
  // discord.js's own methods, before they are replaced below. Each call gets a fresh view of the tap: a second try of the
  // same acknowledgement must not be refused because of the first one.
  const own = { reply: i.reply, deferReply: i.deferReply, deferUpdate: i.deferUpdate, update: i.update, showModal: i.showModal };
  const view = (): I => Object.create(i, { deferred: { value: false, writable: true }, replied: { value: false, writable: true }, ephemeral: { value: null, writable: true } }) as I;

  /** The acknowledgement: `null` until one leaves, then whether Discord took it. */
  let acked: Promise<boolean> | null = null;
  let ackError: unknown;
  /** Discord did not answer in time, so it may have taken the acknowledgement: try the tap once before the other way. */
  let unanswered = false;
  let privateLost = false;
  // What the handler did, as it sees it (`i.deferred`, `i.replied`): true only after Discord took it, as in discord.js.
  let deferred = false;
  let replied = false;
  /** The handler's reply: a message id, or "@original" when the reply was the acknowledgement. */
  let replyId: string | null = null;
  /** Options of a deferReply() that has no message yet: the tap is dead, or the "Working…" line failed. */
  let waiting: object | null = null;
  /** The reply still shows WORKING_TEXT. */
  let working = false;
  let guardTimer: NodeJS.Timeout | undefined;

  const note = (state: string, tries: number, e?: unknown) =>
    d.log(`tap-ack ${state} id=${id} age=${age()}ms received=${received}ms tries=${tries} loop-hold=${d.loopHold()}ms${e === undefined ? "" : `: ${errText(e)}`}`);

  const acknowledge = (name: AckName, arg?: unknown): Promise<boolean> => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    let over = false;
    let tries = 0;
    let open = 0;
    const end = (ok: boolean, e?: unknown) => {
      if (over) return;
      over = true;
      clearInterval(again);
      clearTimeout(stop);
      ackError = e;
      note(ok ? "ok" : "failed", tries, e);
      if (!ok && !unanswered && errCode(e) !== UNKNOWN_INTERACTION && name !== "deferUpdate" && !isNetworkError(e)) {
        acked = null; // this answer was refused, not the tap
        if (age() < TAP_LIMIT_MS) guardSoon(100);
      }
      resolve(ok);
    };
    const send = () => {
      tries++;
      open++;
      const call = own[name] as ((this: I, o?: unknown) => Promise<unknown>) | undefined;
      Promise.resolve()
        .then(() => call!.call(view(), arg))
        .then(() => end(true), (e: unknown) => {
          open--;
          if (errCode(e) === ALREADY_ACKNOWLEDGED) return end(true);
          // Only a request that did not get through is tried again, while there is time.
          if (!isNetworkError(e) || (!open && age() + retryMs > TAP_LIMIT_MS)) end(false, e);
        });
    };
    const again = setInterval(() => void (age() < TAP_LIMIT_MS && send()), retryMs);
    const giveUp = () => {
      unanswered = !over;
      end(false, new Error("no answer from Discord"));
    };
    const stop = setTimeout(() => setTimeout(giveUp, GRACE_MS), Math.max(0, TAP_LIMIT_MS - age()) + retryMs);
    acked = promise;
    send();
    return promise;
  };

  /** Log a failed answer, then give it to the handler as before. A handler that does not wait for it does not stop the bot. */
  const logged = <T>(step: string, p: Promise<T>): Promise<T> => {
    const out = p.catch((e: unknown) => {
      d.log(`tap ${step} failed id=${id} age=${age()}ms: ${errText(e)}`);
      throw e;
    });
    out.catch(() => {}); // logged above
    return out;
  };
  const lost = (): Error => (ackError instanceof Error ? ackError : new Error(errText(ackError)));

  /** The handler's own first answer. False: the tap is dead, send the answer another way. Any other refusal throws. */
  const first = async (name: AckName, arg?: unknown): Promise<boolean> => {
    if (await acknowledge(name, arg)) return true;
    if (!acked) throw lost();
    return false;
  };

  /** Through the tap, or the other way when the tap is dead. */
  const answered = async (live: () => Promise<unknown>, dead: () => Promise<unknown>): Promise<unknown> => {
    if (await acked) return live();
    if (unanswered) {
      try {
        return await live();
      } catch (e) {
        if (typeof errCode(e) === "number" && !isNetworkError(e) && !DEAD_TAP.has(errCode(e))) throw e; // the tap works; this text was refused
        unanswered = false;
        d.log(`tap is dead id=${id}: ${errText(e)}`);
      }
    }
    return dead();
  };
  /** A new message. On a dead tap a plain channel reply, only for the owner. Private text never goes public. */
  const post = (o: Body): Promise<unknown> =>
    answered(() => i.webhook.send(o), async () => {
      if (!message || i.user.id !== d.ownerId) throw lost();
      if (isPrivate(o) && privateLost) return undefined; // said once
      const body = isPrivate(o) ? { content: PRIVATE_LOST_TEXT } : asObject(o);
      const m = await message.reply({ ...body, flags: MessageFlags.SuppressNotifications, allowedMentions: { parse: [] }, failIfNotExists: false });
      privateLost ||= isPrivate(o);
      return m;
    });
  const edit = (target: string, o: Body): Promise<unknown> =>
    answered(() => i.webhook.editMessage(target, o), async () => {
      if (target !== "@original" || !message) throw lost();
      return message.edit(asObject(o));
    });
  const postReply = async (o: Body): Promise<unknown> => {
    const m = await post(o);
    if (m && typeof m === "object" && "id" in m && typeof m.id === "string") replyId = m.id;
    return m;
  };

  const answer = {
    async reply(o: Body): Promise<unknown> {
      if (!acked && (await first("reply", o))) replyId = "@original";
      else await (replyId ? edit(replyId, o) : postReply(o));
      replied = true;
      return undefined;
    },
    async deferReply(o?: object): Promise<unknown> {
      if (!acked && (await first("deferReply", o))) replyId = "@original";
      else if (!(await acked) && !message) throw lost(); // a dead command can show no result: do not start its work
      else if (!replyId) {
        const alive = await acked;
        waiting = o ?? {};
        if (alive) {
          await postReply({ ...o, content: WORKING_TEXT });
          working = true;
          waiting = null;
        }
      }
      deferred = true;
      return undefined;
    },
    async deferUpdate(): Promise<unknown> {
      if (!acked) await first("deferUpdate");
      deferred = true;
      return undefined;
    },
    async update(o: Body): Promise<unknown> {
      if (acked || !(await first("update", o))) await edit("@original", o);
      replied = true;
      return undefined;
    },
    async editReply(o: Body): Promise<unknown> {
      if (!deferred && !replied && !waiting) throw new Error("editReply() before an answer to the tap");
      const body = working ? { content: "", ...asObject(o) } : o; // an answer without text also takes "Working…" away
      const m = waiting && !replyId ? await postReply({ ...waiting, ...asObject(o) }) : await edit(replyId ?? "@original", body);
      working = false;
      replied = true;
      return m;
    },
    async followUp(o: Body): Promise<unknown> {
      // As in Discord: the first message after deferReply() takes the place of the "Working…" line.
      const m = working && replyId ? await edit(replyId, { content: "", ...asObject(o) }) : await post(waiting ? { ...waiting, ...asObject(o) } : o);
      working = false;
      replied = true;
      return m;
    },
    fetchReply: (): Promise<unknown> => i.webhook.fetchMessage(replyId ?? "@original"),
    async deleteReply(): Promise<unknown> {
      if (replyId) await i.webhook.deleteMessage(replyId); // never the menu message itself
      return undefined;
    },
    async showModal(m: unknown): Promise<unknown> {
      if (!acked) await first("showModal", m);
      else {
        d.log(`tap text box too late id=${id} age=${age()}ms loop-hold=${d.loopHold()}ms`);
        await post({ content: MODAL_LATE_TEXT, flags: MessageFlags.Ephemeral });
      }
      replied = true;
      return undefined;
    },
  };
  for (const [name, call] of Object.entries(answer) as [string, (o?: never) => Promise<unknown>][])
    Object.defineProperty(i, name, { value: (o?: never) => logged(name, call(o)), configurable: true, writable: true });
  Object.defineProperty(i, "deferred", { get: () => deferred, set: () => {}, configurable: true });
  Object.defineProperty(i, "replied", { get: () => replied, set: () => {}, configurable: true });

  const run = () => {
    try {
      handle(i);
    } catch (e) {
      d.log(`tap handler error id=${id}: ${errText(e)}`);
      void i.reply({ content: `⚠️ This tap failed: ${errText(e)}`.slice(0, 1900), flags: MessageFlags.Ephemeral });
    }
  };
  const fromMessage = Boolean(message && own.deferUpdate);
  /** Acknowledge in `ms`, unless the handler did it until then. */
  function guardSoon(ms: number): void {
    clearTimeout(guardTimer);
    guardTimer = setTimeout(() => {
      if (acked) return;
      d.log(`tap handler slow id=${id} age=${age()}ms: acknowledged by the guard`);
      if (fromMessage) return void acknowledge("deferUpdate");
      // The "thinking…" line, which the handler's reply fills. Private: only the handler knows whether its text is public.
      replyId = "@original";
      void acknowledge("deferReply", { flags: MessageFlags.Ephemeral });
    }, ms);
  }
  if (fromMessage && !d.opensModal(i.customId ?? "")) {
    void acknowledge("deferUpdate");
    setImmediate(run); // the next turn: the request has left before the handler can hold the event loop
    return;
  }
  guardSoon(Math.min(handlerMs, Math.max(0, handlerMs - received)));
  run();
}

/** Measures how long one piece of code held the event loop: a timer that should fire each `stepMs` came late by that much. */
export class LoopHold {
  private readonly holds: { at: number; ms: number }[] = [];
  private last = Date.now();
  private readonly timer: NodeJS.Timeout;
  constructor(private readonly stepMs = 100, private readonly windowMs = 10_000) {
    this.timer = setInterval(() => {
      const ms = this.pending();
      this.last = Date.now();
      if (ms >= 50) this.holds.push({ at: this.last, ms });
      while (this.holds.length && this.last - this.holds[0]!.at > this.windowMs) this.holds.shift();
    }, stepMs);
    this.timer.unref?.();
  }
  private pending(): number {
    return Math.max(0, Date.now() - this.last - this.stepMs);
  }
  /** The longest hold of the last `windowMs`, including one that the timer has not seen yet. */
  longest(): number {
    return Math.max(this.pending(), ...this.holds.map((h) => h.ms));
  }
  stop(): void {
    clearInterval(this.timer);
  }
}
