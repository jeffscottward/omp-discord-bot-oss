import { Cause, Effect, Exit } from "effect";
import { createActor } from "xstate";
import { splitPasteBlocks } from "./blocks.ts";
import { ATTACH_THRESHOLD, FIRSTMATE_CHANNEL_ID } from "../config.ts";
import { DiscordDeliveryError, runBotEffect, runBotEffectExit, withRetryEffect } from "../core/effect-runtime.ts";
import { redactString } from "../core/redact.ts";
import { turboError, turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import { FirstmateDeleteBlocked } from "../channels/fmguard.ts";
import { shortenLinks } from "./links.ts";
import { outboundDeliveryMachine } from "../machines/outbound-delivery.machine.ts";
import { redact } from "../security/redact.ts";
import { redactKnownSecrets } from "../security/secrets.ts";
import { splitMessage } from "./split.ts";
import { tablesToCode } from "./tables.ts";

const FILE = "src/outbound.ts";

export const DISCORD_MAX = 2000;

export interface OutMsg {
  /** Message text (≤ 2000 chars). */
  content: string;
  /** Attached file (long answers: answer.md; long paste blocks: paste-N.txt). */
  file?: { name: string; data: string };
  /** A paste block: content is only the fenced block (or the block is the attached .txt). */
  paste?: boolean;
}

export interface Outbound {
  /** Messages to send in order. */
  messages: OutMsg[];
  hits: Record<string, number>;
}

/** Prose only: split; very long prose becomes one preview message plus a .md attachment. */
function proseMessages(raw: string): OutMsg[] {
  const text = shortenLinks(raw);
  if (text.length <= ATTACH_THRESHOLD) return splitMessage(text).map((content) => ({ content }));
  const preview = splitMessage(text, 1800)[0] ?? "";
  return [{ content: `${preview}\n\n*(${text.length.toLocaleString()} chars — full answer attached)*`, file: { name: "answer.md", data: text } }];
}

/**
 * Redact (patterns + known secret values), then split. Paste blocks (see src/blocks.ts) become
 * their own messages containing only the fenced block; a block too long for one message is
 * attached as a .txt instead. The prose around them stays in normal messages.
 */
/** Card empty-answer-fix (owner 2026-10-31): true when the answer has no prose left to post. */
export function isBlankAnswer(text: string): boolean {
  return !tablesToCode(text.trim()).trim();
}

/**
 * Card empty-answer-fix: decide what an answer without prose posts. Prose messages are skipped when the answer is
 * blank; files/audio/links still go out in a message without placeholder text. `fallback` is the one real line to post
 * only when nothing at all was posted (for example an ask-only answer whose questions were all dropped).
 */
export function emptyAnswerPlan(o: { prose: string; files: number; audio: boolean; links: number }): { blank: boolean; carrier: boolean } {
  const blank = isBlankAnswer(o.prose);
  return { blank, carrier: blank && (o.files > 0 || o.audio || o.links > 0) };
}
export const EMPTY_FALLBACK = "↩️ No new text or question: the owner already answered this earlier.";
export function emptyAnswerFallback(blank: boolean, postedCount: number): string | undefined {
  return blank && postedCount === 0 ? EMPTY_FALLBACK : undefined;
}

function redactOutboundText(raw: string, hub: TurboLogHub = turboHub): { text: string; hits: Record<string, number> } {
  const known = redactKnownSecrets(raw);
  const r = redact(known.text);
  const hits: Record<string, number> = { ...r.hits };
  if (known.hits) hits["known-secret"] = (hits["known-secret"] ?? 0) + known.hits;
  const hitCount = Object.keys(hits).length;
  if (hitCount > 0) {
    turboLog(
      { file: FILE, line: 78, fn: "redactOutboundText", label: "outbound-redacted", privacy: "sensitive" },
      "redacted",
      { ruleCounts: hits },
      `redacted outbound payload (${hitCount} rule categories)`,
      hub,
    );
  }
  return { text: r.text, hits };
}

export function prepareOutbound(text: string): Outbound {
  const { text: safe, hits } = redactOutboundText(tablesToCode(text.trim()) || "(empty answer)");
  const segments = splitPasteBlocks(safe);
  if (!segments.some((s) => s.kind === "block")) return { messages: proseMessages(safe), hits };

  const proseTotal = segments.reduce((n, s) => n + (s.kind === "prose" ? s.text.length : 0), 0);
  const messages: OutMsg[] = [];
  let n = 0;
  const pushBlock = (s: { body: string; fenced: string }) => {
    n++;
    if (s.fenced.length <= DISCORD_MAX) messages.push({ content: s.fenced, paste: true });
    else
      messages.push({
        content: `📎 Paste block ${n} (${s.body.length.toLocaleString()} chars) is attached — too long for one message.`,
        file: { name: `paste-${n}.txt`, data: s.body },
        paste: true,
      });
  };
  if (proseTotal > ATTACH_THRESHOLD) {
    // Very long prose: preview + full answer.md first, then every paste block on its own.
    messages.push(...proseMessages(safe));
    for (const s of segments) if (s.kind === "block") pushBlock(s);
    return { messages, hits };
  }
  for (const s of segments) {
    if (s.kind === "prose") messages.push(...proseMessages(s.text));
    else pushBlock(s);
  }
  return { messages, hits };
}

/**
 * Owner 2026-10-19: a copy-ready message. Redact secrets, but keep the text exactly as written:
 * no link shortening (Copy Text would copy "[host ↗](<url>)"), no tables, no splitting.
 */
export function prepareCopy(text: string): { content: string; hits: Record<string, number> } | { error: string } {
  const { text: safe, hits } = redactOutboundText(text.trim());
  if (!safe) return { error: "empty text" };
  if (safe.length > DISCORD_MAX) return { error: `copy text longer than ${DISCORD_MAX} chars` };
  return { content: safe, hits };
}

/** Minimal Discord message interface for `fm-guard`-safe status chrome finalization. */
export interface FinalizableMessage {
  id?: string;
  channelId?: string;
  content?: string;
  edit: (payload: { content?: string; components: unknown[]; allowedMentions?: { parse: never[] } }) => Promise<unknown>;
  delete: () => Promise<unknown>;
}

export interface StripComponentsOptions {
  /** Optional replacement text; redacted and clamped to DISCORD_MAX before editing. */
  content?: string;
  maxRetries?: number;
  baseDelayMs?: number;
  hub?: TurboLogHub;
}

export interface FinalizeStatusMessageOptions {
  channelId?: string;
  /** Override FIRSTMATE channel id (defaults to `FIRSTMATE_CHANNEL_ID` from config). */
  firstmateChannelId?: string;
  /** Explicit FIRSTMATE protection flag (overrides channel id matching when true). */
  inFirstmate?: boolean;
  /** Final message content when editing in place. */
  finalText?: string;
  /** Short terminal status line appended/used when `finalText` is omitted (default `"✅ Finished."`). */
  statusLabel?: string;
  /** When true on a non-FIRSTMATE channel, edits in place instead of deleting. */
  keepContent?: boolean;
  maxRetries?: number;
  baseDelayMs?: number;
  hub?: TurboLogHub;
}

export interface FinalizeStatusMessageResult {
  action: "edited" | "deleted" | "noop" | "failed";
  channelId: string;
  inFirstmate: boolean;
  content?: string;
  error?: string;
}

function inspectDiscordError(
  err: unknown,
  seen = new Set<unknown>(),
): {
  status?: number;
  code?: number;
  retryable: boolean;
  retryAfterMs?: number;
  unknownMessage: boolean;
  fmBlocked: boolean;
} {
  if (err instanceof FirstmateDeleteBlocked) {
    return { retryable: false, unknownMessage: false, fmBlocked: true };
  }
  const obj = err && typeof err === "object" ? (err as Record<string, unknown>) : null;
  if (obj) {
    if (seen.has(obj)) return { retryable: false, unknownMessage: false, fmBlocked: false };
    seen.add(obj);
  }
  const nested = obj?.cause !== undefined && obj.cause !== err ? inspectDiscordError(obj.cause, seen) : null;
  const status = typeof obj?.status === "number" ? obj.status : nested?.status;
  const code = typeof obj?.code === "number" ? obj.code : nested?.code;
  const retryAfterSec =
    typeof obj?.retryAfter === "number"
      ? obj.retryAfter
      : typeof obj?.retry_after === "number"
        ? obj.retry_after
        : undefined;
  const retryAfterMs =
    retryAfterSec !== undefined ? Math.max(50, Math.round(retryAfterSec * 1000)) : nested?.retryAfterMs;
  const msg = err instanceof Error ? err.message : String(err);
  const fmBlocked = Boolean(nested?.fmBlocked) || /fm-guard:.*delete blocked/i.test(msg);
  const unknownMessage = Boolean(nested?.unknownMessage) || code === 10008 || /Unknown Message/i.test(msg);
  const retryable =
    !fmBlocked &&
    !unknownMessage &&
    (Boolean(nested?.retryable) ||
      status === 429 ||
      (status !== undefined && status >= 500) ||
      /rate limit|429|ECONNRESET|ETIMEDOUT|fetch failed|502|503|504/i.test(msg));
  return { status, code, retryable, retryAfterMs, unknownMessage, fmBlocked };
}

function buildFinalContent(msg: FinalizableMessage, opts: FinalizeStatusMessageOptions): string {
  const explicit = opts.finalText?.trim();
  const base = explicit
    ? explicit
    : opts.statusLabel?.trim()
      ? opts.statusLabel.trim()
      : msg.content?.trim()
        ? `${msg.content.trim()}\n-# ✅ Finished.`
        : "✅ Finished.";
  return redactString(base).slice(0, DISCORD_MAX);
}

/**
 * Strips interactive components (`❌ Stop` / `❌ Cancel` buttons) from a Discord message in place
 * using Effect `withRetryEffect` for transient/429 errors. Never calls `DELETE`.
 */
export async function stripMessageComponents(
  msg: FinalizableMessage | null | undefined,
  opts: StripComponentsOptions = {},
): Promise<{ ok: boolean; content?: string; error?: string }> {
  const hub = opts.hub ?? turboHub;
  if (!msg) return { ok: true };
  const safeContent = opts.content !== undefined ? redactString(opts.content).slice(0, DISCORD_MAX) : undefined;
  const channelId = msg.channelId ?? "";
  const maxRetries = Math.max(0, opts.maxRetries ?? 2);
  const baseDelayMs = Math.max(1, opts.baseDelayMs ?? 150);

  const editEffect = Effect.tryPromise({
    try: async () => {
      await msg.edit({
        ...(safeContent !== undefined ? { content: safeContent } : {}),
        components: [],
        allowedMentions: { parse: [] },
      });
    },
    catch: (cause) => {
      const info = inspectDiscordError(cause);
      return new DiscordDeliveryError({
        message: cause instanceof Error ? cause.message : String(cause),
        channelId,
        status: info.status,
        retryable: info.retryable,
        cause,
      });
    },
  });

  const exit = await runBotEffectExit(
    withRetryEffect(editEffect, {
      times: maxRetries,
      baseDelayMs,
      label: `outbound-strip-components:${msg.id ?? "msg"}`,
      while: (err) => Boolean(err.retryable),
      hub,
    }),
    hub,
  );
  if (Exit.isSuccess(exit)) {
    turboLog(
      { file: FILE, line: 263, fn: "stripMessageComponents", channelId, label: "outbound-strip-components" },
      "stripped",
      { messageId: msg.id, channelId, updatedContent: safeContent !== undefined },
      undefined,
      hub,
    );
    return { ok: true, ...(safeContent !== undefined ? { content: safeContent } : {}) };
  }
  const err = Cause.squash(exit.cause);
  const info = inspectDiscordError(err);
  const errMsg = err instanceof Error ? err.message : String(err);
  if (info.unknownMessage) {
    turboWarn(
      { file: FILE, line: 277, fn: "stripMessageComponents", channelId, label: "outbound-strip-unknown-message" },
      "unknownMessage",
      { messageId: msg.id, channelId },
      undefined,
      hub,
    );
    return { ok: true };
  }
  turboError(
    { file: FILE, line: 286, fn: "stripMessageComponents", channelId, label: "outbound-strip-failed" },
    "error",
    err,
    `failed to strip components on ${msg.id ?? "message"}`,
    hub,
  );
  return { ok: false, error: errMsg };
}

/**
 * Canonical `fm-guard`-safe message finalizer driven by `outboundDeliveryMachine`:
 * - In FIRSTMATE (`inFirstmate === true` or `channelId === firstmateChannelId`): NEVER attempts `DELETE`;
 *   edits in place with `components: []` to strip `❌ Stop` / `❌ Cancel` buttons and mark final status.
 * - Outside FIRSTMATE: deletes temporary status notices (or edits in place when `keepContent`/`finalText` is set),
 *   and falls back to edit-in-place if `FirstmateDeleteBlocked` is ever raised.
 */
export async function finalizeStatusMessage(
  msg: FinalizableMessage | null | undefined,
  opts: FinalizeStatusMessageOptions = {},
): Promise<FinalizeStatusMessageResult> {
  const hub = opts.hub ?? turboHub;
  const channelId = opts.channelId ?? msg?.channelId ?? "";
  const fmId = opts.firstmateChannelId ?? FIRSTMATE_CHANNEL_ID;
  const inFirstmate = opts.inFirstmate === true || Boolean(fmId && channelId && channelId === fmId);
  if (!msg) return { action: "noop", channelId, inFirstmate };

  const actor = createActor(outboundDeliveryMachine, {
    id: `outbound:chrome:${msg.id ?? channelId ?? "msg"}`,
    input: { deliveryId: msg.id ?? "chrome", channelId, inFirstmate },
  });
  actor.start();
  try {
    actor.send({ type: "BEGIN_DELIVERY", deliveryId: msg.id ?? "chrome", channelId, inFirstmate });
    actor.send({ type: "REDACTED" });
    actor.send({ type: "SKIP_MEDIA" });
    actor.send({ type: "CHUNKS_READY", totalChunks: 1 });
    actor.send({ type: "SEND_OK" });

    const emitChromeState = (eventType: string, prev: string, next: string) => {
      turboState(
        {
          file: FILE,
          line: 332,
          fn: "finalizeStatusMessage",
          machineId: "outboundDelivery",
          actorId: `outbound:chrome:${msg.id ?? channelId ?? "msg"}`,
          channelId,
          prevState: prev,
          nextState: next,
          eventType,
          stateContext: { inFirstmate, messageId: msg.id, chromeFinalizedMode: actor.getSnapshot().context.chromeFinalizedMode },
        },
        hub,
      );
    };

    if (inFirstmate || opts.keepContent || opts.finalText !== undefined) {
      const prev = JSON.stringify(actor.getSnapshot().value);
      const chromeEvent = inFirstmate ? ({ type: "APPLY_FIRSTMATE_CHROME" } as const) : ({ type: "APPLY_EDIT_IN_PLACE" } as const);
      actor.send(chromeEvent);
      emitChromeState(chromeEvent.type, prev, JSON.stringify(actor.getSnapshot().value));
      const content = buildFinalContent(msg, opts);
      const res = await stripMessageComponents(msg, {
        content,
        maxRetries: opts.maxRetries,
        baseDelayMs: opts.baseDelayMs,
        hub,
      });
      if (res.ok) {
        actor.send({ type: "CHROME_DONE" });
        actor.send({ type: "CLEANUP_DONE" });
        return { action: "edited", channelId, inFirstmate, content };
      }
      actor.send({ type: "DELIVERY_ERROR", error: res.error });
      actor.send({ type: "CLEANUP_DONE" });
      return { action: "failed", channelId, inFirstmate, error: res.error };
    }

    // Non-FIRSTMATE channel: delete temporary status notice with bounded retry on transient/429 errors.
    const prev = JSON.stringify(actor.getSnapshot().value);
    actor.send({ type: "APPLY_STANDARD_CHROME" });
    emitChromeState("APPLY_STANDARD_CHROME", prev, JSON.stringify(actor.getSnapshot().value));

    const maxRetries = Math.max(0, opts.maxRetries ?? 2);
    const baseDelayMs = Math.max(1, opts.baseDelayMs ?? 150);
    const deleteEffect = Effect.tryPromise({
      try: async () => {
        await msg.delete();
      },
      catch: (cause) => {
        const info = inspectDiscordError(cause);
        return new DiscordDeliveryError({
          message: cause instanceof Error ? cause.message : String(cause),
          channelId,
          status: info.status,
          retryable: info.retryable,
          cause,
        });
      },
    });

    const exit = await runBotEffectExit(
      withRetryEffect(deleteEffect, {
        times: maxRetries,
        baseDelayMs,
        label: `outbound-delete-chrome:${msg.id ?? "msg"}`,
        while: (err) => Boolean(err.retryable),
        hub,
      }),
      hub,
    );
    if (Exit.isSuccess(exit)) {
      actor.send({ type: "CHROME_DONE" });
      actor.send({ type: "CLEANUP_DONE" });
      turboLog(
        { file: FILE, line: 413, fn: "finalizeStatusMessage", channelId, label: "outbound-chrome-deleted" },
        "chromeDeleted",
        { messageId: msg.id, channelId, inFirstmate: false },
        undefined,
        hub,
      );
      return { action: "deleted", channelId, inFirstmate: false };
    }
    const err = Cause.squash(exit.cause);
    const info = inspectDiscordError(err);
    if (info.unknownMessage) {
      actor.send({ type: "CHROME_DONE" });
      actor.send({ type: "CLEANUP_DONE" });
      return { action: "deleted", channelId, inFirstmate: false };
    }
    if (info.fmBlocked) {
      // Safety net: if fm-guard ever blocks delete even when inFirstmate was not passed, fall back to edit-in-place!
      turboWarn(
        { file: FILE, line: 432, fn: "finalizeStatusMessage", channelId, label: "outbound-fm-guard-fallback-edit" },
        "fmGuardFallback",
        { messageId: msg.id, channelId },
        "fm-guard blocked delete; falling back to edit-in-place strip buttons",
        hub,
      );
      const content = buildFinalContent(msg, opts);
      const res = await stripMessageComponents(msg, { content, maxRetries, baseDelayMs, hub });
      actor.send(res.ok ? { type: "CHROME_DONE" } : { type: "DELIVERY_ERROR", error: res.error });
      actor.send({ type: "CLEANUP_DONE" });
      return res.ok
        ? { action: "edited", channelId, inFirstmate: true, content }
        : { action: "failed", channelId, inFirstmate: true, error: res.error };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    turboError(
      { file: FILE, line: 451, fn: "finalizeStatusMessage", channelId, label: "outbound-chrome-delete-failed" },
      "error",
      err,
      undefined,
      hub,
    );
    actor.send({ type: "DELIVERY_ERROR", error: errMsg });
    actor.send({ type: "CLEANUP_DONE" });
    return { action: "failed", channelId, inFirstmate: false, error: errMsg };
  } finally {
    actor.stop();
  }
}

export interface DeliverOutboundOptions<T = unknown> {
  deliveryId?: string;
  channelId: string;
  firstmateChannelId?: string;
  inFirstmate?: boolean;
  text: string;
  send: (chunk: OutMsg, index: number) => Promise<T>;
  workingMessage?: FinalizableMessage | null;
  finalStatusText?: string;
  cleanupTemp?: () => void | Promise<void>;
  maxRetries?: number;
  baseDelayMs?: number;
  hub?: TurboLogHub;
}

export interface DeliverOutboundResult<T = unknown> {
  ok: boolean;
  sent: T[];
  hits: Record<string, number>;
  chrome?: FinalizeStatusMessageResult;
  tempCleaned: boolean;
  state: string;
  error?: string;
}

/**
 * Full outbound delivery pipeline orchestrated by `outboundDeliveryMachine` + Effect `withRetryEffect` + `redact`:
 * redacts, splits, sends chunks with bounded 429/transient retry, finalizes working chrome (`fm-guard`-safe),
 * and guarantees `cleanupTemp()` runs on both success and failure.
 */
export async function deliverOutboundMessages<T = unknown>(
  opts: DeliverOutboundOptions<T>,
): Promise<DeliverOutboundResult<T>> {
  const hub = opts.hub ?? turboHub;
  const fmId = opts.firstmateChannelId ?? FIRSTMATE_CHANNEL_ID;
  const inFirstmate = opts.inFirstmate === true || Boolean(fmId && opts.channelId && opts.channelId === fmId);
  const deliveryId = opts.deliveryId ?? `del-${Date.now()}`;
  const maxRetries = Math.max(0, opts.maxRetries ?? 3);
  const baseDelayMs = Math.max(1, opts.baseDelayMs ?? 150);

  const actor = createActor(outboundDeliveryMachine, {
    id: `outbound:${deliveryId}`,
    input: { deliveryId, channelId: opts.channelId, inFirstmate, maxRateLimitRetries: maxRetries },
  });
  actor.start();

  const transition = (event: Parameters<typeof actor.send>[0], line: number) => {
    const prev = JSON.stringify(actor.getSnapshot().value);
    actor.send(event);
    const next = JSON.stringify(actor.getSnapshot().value);
    turboState(
      {
        file: FILE,
        line,
        fn: "deliverOutboundMessages",
        machineId: "outboundDelivery",
        actorId: `outbound:${deliveryId}`,
        channelId: opts.channelId,
        prevState: prev,
        nextState: next,
        eventType: event.type,
        stateContext: {
          sentChunks: actor.getSnapshot().context.sentChunks,
          totalChunks: actor.getSnapshot().context.totalChunks,
          rateLimitRetries: actor.getSnapshot().context.rateLimitRetries,
          inFirstmate,
        },
      },
      hub,
    );
  };

  const sent: T[] = [];
  let hits: Record<string, number> = {};
  let chrome: FinalizeStatusMessageResult | undefined;
  let errorMsg: string | undefined;
  let tempCleaned = false;
  let finalState = "failed";

  try {
    try {
      transition({ type: "BEGIN_DELIVERY", deliveryId, channelId: opts.channelId, inFirstmate }, 547);
    const prepared = prepareOutbound(opts.text);
    hits = prepared.hits;
    transition({ type: "REDACTED" }, 550);
    const attachmentCount = prepared.messages.filter((m) => Boolean(m.file)).length;
    transition(attachmentCount > 0 ? { type: "MEDIA_READY", mediaAttachments: attachmentCount } : { type: "SKIP_MEDIA" }, 552);
    transition({ type: "CHUNKS_READY", totalChunks: Math.max(1, prepared.messages.length) }, 553);

    for (let i = 0; i < prepared.messages.length; i++) {
      const chunk = prepared.messages[i]!;
      let retriedRateLimit = false;
      const sendEffect = Effect.tryPromise({
        try: async () => {
          if (retriedRateLimit) {
            retriedRateLimit = false;
            transition({ type: "BACKOFF_ELAPSED" }, 562);
          }
          return await opts.send(chunk, i);
        },
        catch: (cause) => {
          const info = inspectDiscordError(cause);
          return new DiscordDeliveryError({
            message: cause instanceof Error ? cause.message : String(cause),
            channelId: opts.channelId,
            status: info.status,
            retryable: info.retryable,
            cause,
          });
        },
      });

      const res = await runBotEffect(
        withRetryEffect(sendEffect, {
          times: maxRetries,
          baseDelayMs,
          label: `outbound-send:${deliveryId}:${i}`,
          while: (err) => {
            if (!err.retryable) return false;
            retriedRateLimit = true;
            transition({ type: "RATE_LIMITED", retryAfterMs: baseDelayMs }, 585);
            return true;
          },
          hub,
        }),
        hub,
      );
      sent.push(res);
      if (i + 1 < prepared.messages.length) {
        transition({ type: "CHUNK_SENT" }, 594);
      }
    }

    transition({ type: "SEND_OK" }, 598);
    transition(inFirstmate ? { type: "APPLY_FIRSTMATE_CHROME" } : { type: "APPLY_STANDARD_CHROME" }, 599);
    if (opts.workingMessage) {
      chrome = await finalizeStatusMessage(opts.workingMessage, {
        channelId: opts.channelId,
        firstmateChannelId: fmId,
        inFirstmate,
        finalText: opts.finalStatusText,
        maxRetries,
        baseDelayMs,
        hub,
      });
    }
    transition({ type: "CHROME_DONE" }, 611);
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
    turboError(
      { file: FILE, line: 615, fn: "deliverOutboundMessages", channelId: opts.channelId, label: "outbound-delivery-failed" },
      "error",
      err,
      undefined,
      hub,
    );
    transition({ type: "DELIVERY_ERROR", error: errorMsg }, 622);
  } finally {
    if (opts.cleanupTemp) {
      try {
        await opts.cleanupTemp();
      } catch (cleanupErr) {
        turboWarn(
          { file: FILE, line: 629, fn: "deliverOutboundMessages", channelId: opts.channelId, label: "outbound-temp-cleanup-error" },
          "cleanupError",
          cleanupErr,
          undefined,
          hub,
        );
      }
    }
    tempCleaned = true;
      transition({ type: "CLEANUP_DONE" }, 638);
    }
    finalState = String(actor.getSnapshot().value);
  } finally {
    actor.stop();
  }
  turboLog(
    { file: FILE, line: 644, fn: "deliverOutboundMessages", channelId: opts.channelId, label: "outbound-delivery-complete" },
    "deliveryComplete",
    { deliveryId, channelId: opts.channelId, ok: errorMsg === undefined, sentCount: sent.length, inFirstmate, finalState },
    undefined,
    hub,
  );
  return {
    ok: errorMsg === undefined,
    sent,
    hits,
    ...(chrome ? { chrome } : {}),
    tempCleaned,
    state: finalState,
    ...(errorMsg !== undefined ? { error: errorMsg } : {}),
  };
}
