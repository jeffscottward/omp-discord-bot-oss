/**
 * Unified owner-prompts tracker and persistent prompts log (card mq-all-owner-prompts-log).
 *
 * Records EVERY genuine owner prompt across Chief, forwarded channels (Master Queue,
 * Finished Jobs, Usage), stack threads, mirrored job channels, project channels, DMs,
 * voice notes/calls, iOS Shortcut, and #🔐-auth-drops — strictly owner inputs only
 * (never bot replies, webhooks, auto-decider turns, shadow nudges, or non-live restores).
 *
 * Guarantees:
 * - Deduplication via `id` + `aliases` (e.g. Master Queue -> Chief -> Stack/Job = 1 row).
 * - Privacy & secret safety: `privateText` is evaluated on raw text and attachment names
 *   BEFORE redaction; auth-drops, trading channels/stacks, financial text, and any secret
 *   redaction hit are forced `private: true` (neutral title, redacted body, no Haiku call).
 * - Crash-safe persistence: append-only JSONL ledger (`0600`, compacted on startup) plus
 *   debounced atomic `prompts.json` export (`0644`, newest-first, capped at `maxEntries`).
 */
import { stackKey } from "../core/chief.ts";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { LAST_ROUTED_PREFIX, ROUTED_ROW_PREFIX, routedTitle, type Entry as McEntry } from "../channels/mcclean.ts";
import { privateText, type StackDef } from "../router/router.ts";
import { ROUTED_LABEL_MAX, routedFallbackTitle, safeLabel } from "../router/routedsummary.ts";
import { redact } from "../security/redact.ts";
import { redactKnownSecrets } from "../security/secrets.ts";

export type OwnerPromptOrigin =
  | "chief"
  | "forwarded"
  | "stack"
  | "job"
  | "channel"
  | "dm"
  | "voice-call"
  | "shortcut"
  | "auth-drops";

export type OwnerPromptEntry = {
  v: 1;
  /** Primary stable key (usually original Discord message ID). */
  id: string;
  /** All Discord message IDs linked to this prompt (original, moved, voice-swapped, routed copies). */
  aliases: string[];
  /** Epoch ms when the owner submitted this prompt. */
  at: number;
  /** Origin category of the prompt. */
  origin: OwnerPromptOrigin;
  /** Original Discord channel ID where the owner entered the prompt. */
  sourceChannelId: string;
  /** Human-readable source channel label (e.g. "#👷-chief", "#📋-master-queue", "DM"). */
  sourceChannelName?: string;
  /** Clickable Discord jump URL for the source message (or moved Chief URL if original was deleted). */
  sourceUrl: string;
  /** True when the original message was deleted during forwarding/voice swap. */
  sourceDeleted?: boolean;
  /** Forwarded Chief message ID (when shifted from Master Queue / Finished Jobs / Usage). */
  movedMessageId?: string;
  /** Forwarded Chief message URL. */
  movedUrl?: string;
  /** Clean, redacted prompt text (capped at MAX_TEXT_CHARS; neutralized if private). */
  text: string;
  /** True when content is sensitive (trading/financial/secret/auth-drops): neutral title/body, never sent to Haiku. */
  private?: boolean;
  /** True for local-only or isolated channels (e.g. local-omp, local-model, Qwen) whose prompts must never reach Claude Haiku. */
  noSummarize?: boolean;
  /** Short display title (≤300 chars cleaned first line, attachment label, or neutral private label). */
  title: string;
  /** Cached 2-4 word Haiku summary (≤30 chars) for compact Master Queue rendering. */
  summary?: string;
  /** True if submitted via voice note or live voice call. */
  voice?: boolean;
  /** Sanitized attachment filenames (always empty when private: true). */
  attachments?: string[];
  /** Number of attachments (preserved even when private: true). */
  attachmentCount?: number;
  /** Destination stack name (e.g. "meta-dev", "trading"). */
  stack?: string;
  /** Destination stack emoji (e.g. "🛠️"). */
  stackEmoji?: string;
  /** Destination Discord channel/thread ID (stack thread or job channel). */
  destChannelId?: string;
  /** Destination Discord channel/thread display name. */
  destChannelName?: string;
  /** Destination Discord message URL (stack copy, job copy, or forwarded target). */
  destUrl?: string;
  /** Linked Chief card ID when known. */
  cardId?: string;
};

export type OwnerPromptsExport = {
  v: 1;
  updatedAt: number;
  total: number;
  prompts: OwnerPromptEntry[];
};

export type OwnerPromptGuardInput = {
  authorId: string;
  ownerId: string;
  isBot?: boolean;
  isWebhook?: boolean;
  isSystem?: boolean;
  /** True ONLY for verified bot-relayed owner prompts (Master Queue forward, voice call, shortcut, auth-drops). */
  relayedOwner?: boolean;
  auto?: boolean;
  restored?: boolean;
  live?: boolean;
  shadowNudge?: boolean;
  advisorReask?: boolean;
  menuIds?: readonly string[];
  closedMenuPick?: boolean;
  text?: string;
  attachmentCount?: number;
};

export type RecordOwnerPromptInput = {
  id: string;
  aliases?: readonly string[];
  at?: number;
  origin: OwnerPromptOrigin;
  sourceChannelId: string;
  sourceChannelName?: string;
  sourceUrl: string;
  sourceDeleted?: boolean;
  movedMessageId?: string;
  movedUrl?: string;
  text: string;
  voice?: boolean;
  attachments?: readonly string[];
  /** Force private neutralization regardless of text (e.g. #trading-alerts, trading stack thread, auth-drops). */
  forcePrivate?: boolean;
  /** Never send this prompt to external Claude Haiku summarization (e.g. local-only or Qwen-isolated channels). */
  noSummarize?: boolean;
  stack?: string;
  stackEmoji?: string;
  destChannelId?: string;
  destChannelName?: string;
  destUrl?: string;
  cardId?: string;
};

export type DestinationPatch = {
  aliases?: readonly (string | undefined)[];
  movedMessageId?: string;
  movedUrl?: string;
  stack?: string;
  stackEmoji?: string;
  destChannelId?: string;
  destChannelName?: string;
  destUrl?: string;
  /** Pass `null` to explicitly clear a stale cardId (e.g. on reroute from job to stack). */
  cardId?: string | null;
  /** Retroactively neutralize the entry (e.g. routed to a trading job card or trading channel). */
  forcePrivate?: boolean;
};

export type OwnerPromptsStoreOptions = {
  ledgerFile?: string;
  exportFile?: string;
  maxEntries?: number;
  compactThreshold?: number;
  exportDebounceMs?: number;
  stacks?: () => readonly StackDef[];
  onChange?: (urgent: boolean) => void;
  log?: (msg: string) => void;
};

export const DEFAULT_MAX_PROMPTS = 2_000;
export const DEFAULT_COMPACT_THRESHOLD = 4_000;
export const MAX_TEXT_CHARS = 4_000;
export const CONTROL_COMMAND_RE = /^(?:!queue|\/queue|!stacks|!status|!new|!deny\s+[a-z2-9]{8})$/i;
const URL_RE = /https?:\/\/[^\s>]+/i;
const DISCORD_LINK_RE = /^https:\/\/discord\.com\/channels\//;

const ORIGIN_EMOJI: Record<OwnerPromptOrigin, string> = {
  chief: "📋",
  forwarded: "📋",
  stack: "🧭",
  job: "🧵",
  channel: "💬",
  dm: "✉️",
  "voice-call": "🎙️",
  shortcut: "📱",
  "auth-drops": "🔐",
};

const ORIGIN_LABEL: Record<OwnerPromptOrigin, string> = {
  chief: "Chief",
  forwarded: "Chief",
  stack: "Stack",
  job: "Job",
  channel: "Channel",
  dm: "DM",
  "voice-call": "Voice",
  shortcut: "Shortcut",
  "auth-drops": "Auth drops",
};

function nyHm(at: number): string {
  return new Date(at).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "America/New_York",
  });
}

/** True for bot control commands that are not prompts. */
export function isControlCommand(text: string): boolean {
  return CONTROL_COMMAND_RE.test(text.trim());
}

/**
 * Pure guard: returns true ONLY for genuine owner prompts (never bot replies, webhooks,
 * auto-decider turns, shadow nudges, advisor re-asks, non-live restores, menu relays, or
 * bot control commands).
 */
export function shouldRecordOwnerPrompt(input: OwnerPromptGuardInput): boolean {
  if (!input.ownerId || input.authorId !== input.ownerId) return false;
  if (input.isWebhook || input.isSystem) return false;
  if (input.isBot && !input.relayedOwner) return false;
  if (input.auto || input.shadowNudge || input.advisorReask) return false;
  if (input.restored && !input.live) return false;
  if (input.closedMenuPick) return false;
  if (input.menuIds && input.menuIds.length > 0) return false;
  const trimmed = (input.text ?? "").trim();
  const hasAttachments = (input.attachmentCount ?? 0) > 0;
  if (!trimmed && !hasAttachments) return false;
  if (trimmed && !hasAttachments && isControlCommand(trimmed)) return false;
  return true;
}

export type SanitizedPromptContent = {
  text: string;
  title: string;
  private: boolean;
  attachments: string[];
  attachmentCount: number;
  needsSummary: boolean;
};

/** An entry stored before the rename: the main channel and its stack had another name. */
function newNames(e: OwnerPromptEntry): OwnerPromptEntry {
  const origin = stackKey(e.origin) as OwnerPromptOrigin;
  return { ...e, origin, ...(e.stack ? { stack: stackKey(e.stack) } : {}) };
}

function neutralPrivateLabel(origin: OwnerPromptOrigin, stack: string | undefined, at: number): string {
  if (origin === "auth-drops") return `Auth drops · ${nyHm(at)}`;
  if (stack?.toLowerCase() === "trading") return `Trading · ${nyHm(at)}`;
  const base = stack ? `${stack} · ${nyHm(at)}` : `${ORIGIN_LABEL[origin]} · ${nyHm(at)}`;
  return safeLabel(base, ROUTED_LABEL_MAX);
}

function sanitizeFileName(name: string): { clean: string; secretHit: boolean } {
  const r1 = redact(name);
  const r2 = redactKnownSecrets(r1.text);
  const secretHit = Object.keys(r1.hits).length > 0 || r2.hits > 0;
  const clean = r2.text.replace(/[\r\n\t]+/g, " ").trim().slice(0, 140);
  return { clean: clean || "attachment", secretHit };
}

/**
 * Evaluates privacy BEFORE redaction (so account IDs/SSNs aren't masked before `privateText` sees them),
 * strips all secrets/tokens, neutralizes sensitive prompts, caps text at `MAX_TEXT_CHARS`, and decides
 * whether Haiku summarization is needed.
 */
export function sanitizePromptContent(
  rawText: string,
  rawAttachments: readonly string[] = [],
  opts: {
    origin: OwnerPromptOrigin;
    at: number;
    stack?: string;
    voice?: boolean;
    forcePrivate?: boolean;
    noSummarize?: boolean;
    stacks?: readonly StackDef[];
  },
): SanitizedPromptContent {
  const trimmedRaw = rawText.trim();
  const attachmentCount = rawAttachments.length;
  const stackList = opts.stacks ? [...opts.stacks] : undefined;

  // 1. Evaluate privacy on RAW text and RAW attachment filenames BEFORE redaction.
  const rawPrivateText = trimmedRaw ? privateText(trimmedRaw, stackList) : false;
  const rawPrivateFile = rawAttachments.some((n) => privateText(n, stackList));

  // 2. Redact secrets from text and attachment filenames.
  const r1 = trimmedRaw ? redact(trimmedRaw) : { text: "", hits: {} as Record<string, number> };
  const r2 = r1.text ? redactKnownSecrets(r1.text) : { text: "", hits: 0 };
  const textSecretHit = Object.keys(r1.hits).length > 0 || r2.hits > 0;

  let fileSecretHit = false;
  const cleanAttachments: string[] = [];
  for (const name of rawAttachments) {
    const s = sanitizeFileName(name);
    if (s.secretHit) fileSecretHit = true;
    cleanAttachments.push(s.clean);
  }

  // Also check redacted text in case redaction exposed a pattern.
  const postPrivateText = r2.text ? privateText(r2.text, stackList) : false;
  const isPrivate = Boolean(
    opts.forcePrivate ||
      opts.origin === "auth-drops" ||
      opts.stack?.trim().toLowerCase() === "trading" ||
      rawPrivateText ||
      rawPrivateFile ||
      postPrivateText ||
      textSecretHit ||
      fileSecretHit,
  );

  if (isPrivate) {
    const reason =
      opts.origin === "auth-drops"
        ? "(redacted: auth-drops)"
        : textSecretHit || fileSecretHit
          ? "(redacted: sensitive credentials)"
          : "(redacted: private trading or account content)";
    return {
      text: reason,
      title: neutralPrivateLabel(opts.origin, opts.stack, opts.at),
      private: true,
      attachments: [],
      attachmentCount,
      needsSummary: false,
    };
  }

  // Non-private prompt: cap stored text cleanly.
  let cleanText = r2.text.trim();
  if (cleanText.length > MAX_TEXT_CHARS) {
    cleanText = `${cleanText.slice(0, MAX_TEXT_CHARS - 14).trimEnd()}… [truncated]`;
  }

  if (!cleanText) {
    if (attachmentCount === 1) {
      const fname = cleanAttachments[0] ?? "file";
      return {
        text: `(attachment: ${fname})`,
        title: routedTitle(`Attachment: ${fname}`, 300) || "Attachment",
        private: false,
        attachments: cleanAttachments,
        attachmentCount,
        needsSummary: false,
      };
    }
    if (attachmentCount > 1) {
      return {
        text: `(${attachmentCount} attachments: ${cleanAttachments.slice(0, 5).join(", ")})`,
        title: `${attachmentCount} attachments`,
        private: false,
        attachments: cleanAttachments,
        attachmentCount,
        needsSummary: false,
      };
    }
    return {
      text: opts.voice ? "(voice note)" : "(empty prompt)",
      title: opts.voice ? `Voice note · ${nyHm(opts.at)}` : `${ORIGIN_LABEL[opts.origin]} · ${nyHm(opts.at)}`,
      private: false,
      attachments: [],
      attachmentCount: 0,
      needsSummary: false,
    };
  }

  const title = routedTitle(cleanText, 300) || `${ORIGIN_LABEL[opts.origin]} · ${nyHm(opts.at)}`;
  // Skip Haiku summarization when cleaned single-line text already fits <= 30 chars and has no URLs.
  const singleLine = cleanText.replace(/\s+/g, " ").trim();
  const alreadyCompact = !URL_RE.test(singleLine) && singleLine.length <= ROUTED_LABEL_MAX && safeLabel(singleLine, ROUTED_LABEL_MAX).length > 0;
  return {
    text: cleanText,
    title,
    private: false,
    attachments: cleanAttachments,
    attachmentCount,
    needsSummary: !opts.noSummarize && !alreadyCompact,
  };
}

/** Normalized URL to the Owner Prompts page under the active Chief dashboard base URL. */
export function promptsPageUrl(dash: string): string {
  const base = dash.trim().replace(/\/+$/, "");
  return base ? `${base}/prompts.html` : "";
}

/** Primary live jump link for an entry: latest destination -> moved Chief -> source (strictly Discord URLs). */
export function promptJumpUrl(e: Pick<OwnerPromptEntry, "destUrl" | "movedUrl" | "sourceUrl">): string {
  return [e.destUrl, e.movedUrl, e.sourceUrl].find((u): u is string => Boolean(u && DISCORD_LINK_RE.test(u))) ?? "";
}

/** Emoji for a Master Queue prompt row: stack emoji wins when routed/in-stack, else origin emoji. */
export function promptRowEmoji(
  e: Pick<OwnerPromptEntry, "origin" | "stack" | "stackEmoji" | "voice">,
  emojiOf?: (stack: string) => string | undefined,
): string {
  if (e.stack) {
    const resolved = emojiOf?.(e.stack) || e.stackEmoji;
    if (resolved) return resolved;
  }
  if (e.voice && (e.origin === "chief" || e.origin === "forwarded")) return "🎙️";
  return ORIGIN_EMOJI[e.origin] ?? "📋";
}

/** Compact label (≤30 chars) for one Master Queue prompt row. */
export function promptRowLabel(e: Pick<OwnerPromptEntry, "private" | "summary" | "title" | "origin" | "stack" | "at">): string {
  if (e.private) return safeLabel(e.title, ROUTED_LABEL_MAX) || neutralPrivateLabel(e.origin, e.stack, e.at);
  if (e.summary) {
    const s = safeLabel(e.summary, ROUTED_LABEL_MAX);
    if (s) return s;
  }
  if (e.title) {
    // If title already fits cleanly within ROUTED_LABEL_MAX without a URL, preserve up to 30 chars (don't cut to 20).
    const trimmed = e.title.trim();
    if (!URL_RE.test(trimmed) && trimmed.length <= ROUTED_LABEL_MAX) {
      const direct = safeLabel(trimmed, ROUTED_LABEL_MAX);
      if (direct) return direct;
    }
    const fb = routedFallbackTitle(trimmed);
    if (fb) return fb;
  }
  return safeLabel(e.stack ? `${e.stack} · ${nyHm(e.at)}` : `${ORIGIN_LABEL[e.origin]} · ${nyHm(e.at)}`, ROUTED_LABEL_MAX);
}

/**
 * Pure renderer for the Master Queue's last-N owner prompts block + clickable `all prompts ↗` link.
 * Always shows the `limit` most recent owner prompts (newest first), never dropping finished rows.
 */
export function formatLastPromptsLine(
  entries: readonly OwnerPromptEntry[],
  opts: {
    dash?: string;
    limit?: number;
    emojiOf?: (stack: string) => string | undefined;
  } = {},
): string {
  const limit = opts.limit ?? 5;
  const recent = [...entries]
    .filter((e) => Boolean(promptJumpUrl(e)))
    .sort((a, b) => b.at - a.at)
    .slice(0, limit);
  if (!recent.length) return "";
  const allUrl = opts.dash ? promptsPageUrl(opts.dash) : "";
  const header = allUrl ? `${LAST_ROUTED_PREFIX} → [all prompts ↗](<${allUrl}>)` : LAST_ROUTED_PREFIX;
  const rows = recent.map((e) => {
    const emoji = promptRowEmoji(e, opts.emojiOf);
    const label = promptRowLabel(e);
    const url = promptJumpUrl(e);
    return `${ROUTED_ROW_PREFIX}${emoji} [${label}](<${url}>)`;
  });
  return [header, ...rows].join("\n");
}

function dedupeStrings(items: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (!raw) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push(raw);
  }
  return out;
}

/**
 * In-memory + JSONL-backed + atomic-JSON-exported store of all genuine owner prompts.
 */
export class OwnerPromptsStore {
  private readonly entries = new Map<string, OwnerPromptEntry>();
  private readonly aliasToId = new Map<string, string>();
  private readonly maxEntries: number;
  private readonly compactThreshold: number;
  private readonly exportDebounceMs: number;
  private exportTimer: NodeJS.Timeout | null = null;
  private dirty = false;

  constructor(private readonly opts: OwnerPromptsStoreOptions = {}) {
    this.maxEntries = Math.max(10, opts.maxEntries ?? DEFAULT_MAX_PROMPTS);
    this.compactThreshold = Math.max(this.maxEntries + 100, opts.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD);
    this.exportDebounceMs = Math.max(0, opts.exportDebounceMs ?? 500);
    this.load();
  }

  get size(): number {
    return this.entries.size;
  }

  /** Retrieve an entry by its primary ID or any registered alias ID. */
  get(anyMsgId: string): OwnerPromptEntry | undefined {
    const id = this.aliasToId.get(anyMsgId) ?? anyMsgId;
    return this.entries.get(id);
  }

  /** All retained entries, newest first. */
  all(): OwnerPromptEntry[] {
    return [...this.entries.values()].sort((a, b) => b.at - a.at);
  }

  /** Latest N retained entries, newest first. */
  recent(n = 5): OwnerPromptEntry[] {
    return this.all().slice(0, n);
  }

  /** Render the Master Queue last-N block + clickable `all prompts ↗` link. */
  lastPromptsLine(dash: string, emojiOf?: (stack: string) => string | undefined, limit = 5): string {
    return formatLastPromptsLine(this.all(), { dash, emojiOf, limit });
  }

  /**
   * Seed initial entries from an existing `mcCleaner` ledger ONLY when this store is empty
   * (first boot after deploy), passing every historical title through the privacy + redaction pipeline.
   */
  seedFromMcCleaner(
    mcEntries: readonly McEntry[],
    linkOf: (channelId: string, msgId: string) => string,
  ): number {
    if (this.entries.size > 0) return 0;
    const candidates = mcEntries
      .filter((e) => (e.kind === "owner-routed" || e.kind === "owner-local") && Boolean(e.title || e.summary))
      .sort((a, b) => b.at - a.at)
      .slice(0, this.maxEntries)
      .reverse(); // oldest -> newest
    let added = 0;
    const stacks = this.opts.stacks?.();
    for (const e of candidates) {
      const raw = e.title || e.summary || "";
      if (!raw) continue;
      const origin: OwnerPromptOrigin = "chief";
      const summarySanitized = e.summary
        ? sanitizePromptContent(e.summary, [], { origin, at: e.at, stack: e.stack, stacks })
        : null;
      const sanitized = sanitizePromptContent(raw, [], {
        origin,
        at: e.at,
        stack: e.stack,
        forcePrivate: Boolean(summarySanitized?.private),
        stacks,
      });
      const sourceUrl = e.copyUrl || linkOf(e.channelId, e.id);
      if (!sourceUrl) continue;
      const aliases = dedupeStrings([e.id, e.copyId, ...(e.copyPartIds ?? []), ...(e.partIds ?? [])]);
      const safeSummary =
        !sanitized.private && summarySanitized && !summarySanitized.private
          ? safeLabel(summarySanitized.title, ROUTED_LABEL_MAX)
          : "";
      const entry: OwnerPromptEntry = {
        v: 1,
        id: e.id,
        aliases,
        at: e.at,
        origin,
        sourceChannelId: e.channelId,
        sourceChannelName: "#👷-chief",
        sourceUrl,
        text: sanitized.text,
        ...(sanitized.private ? { private: true } : {}),
        title: sanitized.title,
        ...(safeSummary ? { summary: safeSummary } : {}),
        ...(e.stack ? { stack: e.stack } : {}),
        ...(e.copyUrl ? { destUrl: e.copyUrl } : {}),
      };
      this.storeEntry(entry, true);
      added++;
    }
    if (added > 0) this.flush();
    return added;
  }

  /**
   * Record a genuine owner prompt, deduplicating by `id` or any alias in `aliases`.
   * Returns `{ entry, created, needsSummary }`.
   */
  record(input: RecordOwnerPromptInput): { entry: OwnerPromptEntry; created: boolean; needsSummary: boolean } {
    const at = input.at ?? Date.now();
    const lookupIds = dedupeStrings([input.id, ...(input.aliases ?? []), input.movedMessageId]);
    let existing: OwnerPromptEntry | undefined;
    for (const lid of lookupIds) {
      const found = this.get(lid);
      if (found) {
        existing = found;
        break;
      }
    }

    const stacks = this.opts.stacks?.();
    const noSummarize = Boolean(input.noSummarize || existing?.noSummarize);
    const sanitized = sanitizePromptContent(input.text, input.attachments ?? [], {
      origin: input.origin,
      at: existing?.at ?? at,
      stack: input.stack ?? existing?.stack,
      voice: input.voice ?? existing?.voice,
      forcePrivate: input.forcePrivate || existing?.private,
      noSummarize,
      stacks,
    });

    if (existing) {
      const mergedAliases = dedupeStrings([...existing.aliases, ...lookupIds]);
      const next: OwnerPromptEntry = {
        ...existing,
        aliases: mergedAliases,
        ...(noSummarize ? { noSummarize: true } : {}),
        ...(input.movedMessageId ? { movedMessageId: input.movedMessageId } : {}),
        ...(input.movedUrl ? { movedUrl: input.movedUrl } : {}),
        ...(input.sourceDeleted ? { sourceDeleted: true } : {}),
        ...(input.sourceUrl && existing.sourceDeleted ? { sourceUrl: input.sourceUrl } : {}),
        ...(input.stack ? { stack: input.stack } : {}),
        ...(input.stackEmoji ? { stackEmoji: input.stackEmoji } : {}),
        ...(input.destChannelId ? { destChannelId: input.destChannelId } : {}),
        ...(input.destChannelName ? { destChannelName: input.destChannelName } : {}),
        ...(input.destUrl ? { destUrl: input.destUrl } : {}),
        ...(input.cardId ? { cardId: input.cardId } : {}),
      };
      if (sanitized.private && !existing.private) {
        next.private = true;
        next.text = sanitized.text;
        next.title = sanitized.title;
        next.attachments = [];
        delete next.summary;
      }
      this.storeEntry(next, true);
      this.scheduleExport();
      this.opts.onChange?.(true);
      return { entry: next, created: false, needsSummary: !next.private && !next.noSummarize && !next.summary && sanitized.needsSummary };
    }

    const entry: OwnerPromptEntry = {
      v: 1,
      id: input.id,
      aliases: lookupIds.length ? lookupIds : [input.id],
      at,
      origin: input.origin,
      sourceChannelId: input.sourceChannelId,
      ...(input.sourceChannelName ? { sourceChannelName: input.sourceChannelName } : {}),
      sourceUrl: input.sourceUrl,
      ...(input.sourceDeleted ? { sourceDeleted: true } : {}),
      ...(input.movedMessageId ? { movedMessageId: input.movedMessageId } : {}),
      ...(input.movedUrl ? { movedUrl: input.movedUrl } : {}),
      text: sanitized.text,
      ...(sanitized.private ? { private: true } : {}),
      ...(noSummarize ? { noSummarize: true } : {}),
      title: sanitized.title,
      ...(input.voice ? { voice: true } : {}),
      ...(sanitized.attachments.length ? { attachments: sanitized.attachments } : {}),
      ...(sanitized.attachmentCount > 0 ? { attachmentCount: sanitized.attachmentCount } : {}),
      ...(input.stack ? { stack: input.stack } : {}),
      ...(input.stackEmoji ? { stackEmoji: input.stackEmoji } : {}),
      ...(input.destChannelId ? { destChannelId: input.destChannelId } : {}),
      ...(input.destChannelName ? { destChannelName: input.destChannelName } : {}),
      ...(input.destUrl ? { destUrl: input.destUrl } : {}),
      ...(input.cardId ? { cardId: input.cardId } : {}),
    };

    this.storeEntry(entry, true);
    this.trimToMax();
    this.scheduleExport();
    this.opts.onChange?.(true);
    return { entry, created: true, needsSummary: sanitized.needsSummary };
  }

  /**
   * Enrich an existing prompt with routing/job/card destination metadata without duplicating it.
   * Retroactively neutralizes the entry if routed to the `trading` stack.
   */
  updateDestination(anyMsgId: string, patch: DestinationPatch): boolean {
    const existing = this.get(anyMsgId);
    if (!existing) return false;
    const nextAliases = dedupeStrings([...existing.aliases, ...(patch.aliases ?? []), patch.movedMessageId]);
    const nextStack = patch.stack ?? existing.stack;
    const next: OwnerPromptEntry = {
      ...existing,
      aliases: nextAliases,
      ...(patch.movedMessageId ? { movedMessageId: patch.movedMessageId } : {}),
      ...(patch.movedUrl ? { movedUrl: patch.movedUrl } : {}),
      ...(patch.stack ? { stack: patch.stack } : {}),
      ...(patch.stackEmoji ? { stackEmoji: patch.stackEmoji } : {}),
      ...(patch.destChannelId ? { destChannelId: patch.destChannelId } : {}),
      ...(patch.destChannelName ? { destChannelName: patch.destChannelName } : {}),
      ...(patch.destUrl ? { destUrl: patch.destUrl } : {}),
    };
    if (patch.cardId === null) delete next.cardId;
    else if (patch.cardId) next.cardId = patch.cardId;

    // Retroactive privacy neutralization if routed to the trading stack or a trading job/channel.
    if ((patch.forcePrivate || nextStack?.trim().toLowerCase() === "trading") && !next.private) {
      next.private = true;
      next.title = neutralPrivateLabel(next.origin, patch.forcePrivate && !nextStack ? "trading" : nextStack, next.at);
      next.text = "(redacted: private trading or account content)";
      next.attachments = [];
      delete next.summary;
    }

    this.storeEntry(next, true);
    this.scheduleExport();
    this.opts.onChange?.(true);
    return true;
  }

  /**
   * Merge multi-part prompts absorbed by fast-router `settle.absorb()` into the anchor entry,
   * preserving absorbed aliases/privacy/voice/noSummarize flags, clearing stale summaries, and
   * removing any duplicate entries that were recorded for absorbed follow-up message IDs.
   */
  mergeJoined(
    rootMsgId: string,
    absorbedMsgIds: readonly string[],
    combinedRawText: string,
  ): { merged: true; id: string; needsSummary: boolean; text: string } | { merged: false } {
    const existing = this.get(rootMsgId);
    if (!existing) return { merged: false };
    const extraIds = absorbedMsgIds.filter((id) => id && id !== existing.id);
    const absorbedAliases: string[] = [...extraIds];
    let mergedPrivate = Boolean(existing.private);
    let mergedVoice = Boolean(existing.voice);
    let mergedNoSummarize = Boolean(existing.noSummarize);
    for (const absId of extraIds) {
      const dupId = this.aliasToId.get(absId);
      if (dupId && dupId !== existing.id) {
        const dup = this.entries.get(dupId);
        if (dup) {
          absorbedAliases.push(dup.id, ...dup.aliases);
          if (dup.private) mergedPrivate = true;
          if (dup.voice) mergedVoice = true;
          if (dup.noSummarize) mergedNoSummarize = true;
          for (const a of dup.aliases) this.aliasToId.delete(a);
          this.aliasToId.delete(dup.id);
          this.entries.delete(dupId);
          this.appendTombstone(dupId);
        }
      }
    }
    const sanitized = sanitizePromptContent(combinedRawText, existing.attachments ?? [], {
      origin: existing.origin,
      at: existing.at,
      stack: existing.stack,
      voice: mergedVoice,
      forcePrivate: mergedPrivate,
      noSummarize: mergedNoSummarize,
      stacks: this.opts.stacks?.(),
    });
    const next: OwnerPromptEntry = {
      ...existing,
      aliases: dedupeStrings([...existing.aliases, ...absorbedAliases]),
      text: sanitized.text,
      title: sanitized.title,
      ...(mergedVoice ? { voice: true } : {}),
      ...(mergedNoSummarize ? { noSummarize: true } : {}),
      ...(sanitized.private ? { private: true, attachments: [] } : {}),
    };
    if (sanitized.private || next.text !== existing.text) delete next.summary;
    this.storeEntry(next, true);
    this.scheduleExport();
    this.opts.onChange?.(true);
    return {
      merged: true,
      id: next.id,
      needsSummary: !next.private && !next.noSummarize && !next.summary && sanitized.needsSummary,
      text: next.text,
    };
  }

  /**
   * Cache a short Haiku summary (≤30 chars) for a primary entry ID.
   * Requires exact primary ID match (so late responses for tombstoned absorbed children never
   * clobber their merged parent) and optional `expectedText` match (rejects pre-merge text).
   * No-op for private, noSummarize, or auth-drops entries.
   */
  setSummary(primaryId: string, summary: string, expectedText?: string): boolean {
    const existing = this.entries.get(primaryId);
    if (!existing || existing.private || existing.noSummarize || existing.origin === "auth-drops") return false;
    if (expectedText !== undefined && existing.text !== expectedText) return false;
    const clean = safeLabel(summary, ROUTED_LABEL_MAX);
    if (!clean || clean === existing.summary) return false;
    const next: OwnerPromptEntry = { ...existing, summary: clean };
    this.storeEntry(next, true);
    this.scheduleExport();
    this.opts.onChange?.(false);
    return true;
  }

  /** Synchronously flush the atomic `prompts.json` export (call on startup after seeding and on shutdown). */
  flush(): void {
    if (this.exportTimer) {
      clearTimeout(this.exportTimer);
      this.exportTimer = null;
    }
    if (!this.opts.exportFile) return;
    this.dirty = false;
    const prompts = this.all().slice(0, this.maxEntries);
    const payload: OwnerPromptsExport = {
      v: 1,
      updatedAt: Date.now(),
      total: prompts.length,
      prompts,
    };
    try {
      mkdirSync(dirname(this.opts.exportFile), { recursive: true });
      const tmp = `${this.opts.exportFile}.tmp.${process.pid}`;
      writeFileSync(tmp, `${JSON.stringify(payload)}\n`, "utf8");
      renameSync(tmp, this.opts.exportFile);
      try {
        chmodSync(this.opts.exportFile, 0o644);
      } catch {}
    } catch (e) {
      this.opts.log?.(`owner-prompts: export failed: ${(e as Error).message}`);
    }
  }

  private scheduleExport(): void {
    if (!this.opts.exportFile) return;
    this.dirty = true;
    if (this.exportDebounceMs === 0) {
      this.flush();
      return;
    }
    if (this.exportTimer) return;
    this.exportTimer = setTimeout(() => {
      this.exportTimer = null;
      if (this.dirty) this.flush();
    }, this.exportDebounceMs);
    this.exportTimer.unref?.();
  }

  private storeEntry(entry: OwnerPromptEntry, persist: boolean): void {
    this.entries.set(entry.id, entry);
    this.aliasToId.set(entry.id, entry.id);
    for (const a of entry.aliases) this.aliasToId.set(a, entry.id);
    if (persist) this.appendLedger(entry);
  }

  private trimToMax(): void {
    if (this.entries.size <= this.maxEntries) return;
    const ordered = this.all();
    const drop = ordered.slice(this.maxEntries);
    for (const e of drop) {
      this.entries.delete(e.id);
      this.aliasToId.delete(e.id);
      for (const a of e.aliases) {
        if (this.aliasToId.get(a) === e.id) this.aliasToId.delete(a);
      }
    }
  }

  private appendLedger(entry: OwnerPromptEntry): void {
    if (!this.opts.ledgerFile) return;
    try {
      mkdirSync(dirname(this.opts.ledgerFile), { recursive: true, mode: 0o700 });
      const fd = openSync(this.opts.ledgerFile, "a", 0o600);
      try {
        appendFileSync(fd, `${JSON.stringify(entry)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      this.opts.log?.(`owner-prompts: ledger append failed: ${(e as Error).message}`);
    }
  }

  private appendTombstone(id: string): void {
    if (!this.opts.ledgerFile) return;
    try {
      mkdirSync(dirname(this.opts.ledgerFile), { recursive: true, mode: 0o700 });
      const fd = openSync(this.opts.ledgerFile, "a", 0o600);
      try {
        appendFileSync(fd, `${JSON.stringify({ v: 1, id, deleted: true })}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (e) {
      this.opts.log?.(`owner-prompts: ledger tombstone failed: ${(e as Error).message}`);
    }
  }

  private compactLedger(): void {
    if (!this.opts.ledgerFile) return;
    try {
      mkdirSync(dirname(this.opts.ledgerFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.opts.ledgerFile}.tmp.${process.pid}`;
      const lines = this.all()
        .reverse() // oldest -> newest
        .map((e) => JSON.stringify(e))
        .join("\n");
      writeFileSync(tmp, lines ? `${lines}\n` : "", { mode: 0o600 });
      renameSync(tmp, this.opts.ledgerFile);
      try {
        chmodSync(this.opts.ledgerFile, 0o600);
      } catch {}
    } catch (e) {
      this.opts.log?.(`owner-prompts: ledger compact failed: ${(e as Error).message}`);
    }
  }

  private load(): void {
    let loadedFromLedger = false;
    if (this.opts.ledgerFile && existsSync(this.opts.ledgerFile)) {
      try {
        const rawLines = readFileSync(this.opts.ledgerFile, "utf8").split("\n").filter((l) => l.trim());
        for (const line of rawLines) {
          try {
            const parsed = JSON.parse(line) as (OwnerPromptEntry & { deleted?: boolean }) | null;
            if (!parsed || parsed.v !== 1 || typeof parsed.id !== "string") continue;
            if (parsed.deleted) {
              const prev = this.entries.get(parsed.id);
              if (prev) {
                for (const a of prev.aliases) {
                  if (this.aliasToId.get(a) === prev.id) this.aliasToId.delete(a);
                }
                this.entries.delete(parsed.id);
              }
              continue;
            }
            if (!Array.isArray(parsed.aliases)) parsed.aliases = [parsed.id];
            this.storeEntry(newNames(parsed), false);
          } catch {
            // Skip torn or malformed line (crash mid-write); earlier lines stay valid.
          }
        }
        loadedFromLedger = true;
        this.trimToMax();
        if (rawLines.length > this.compactThreshold) {
          this.compactLedger();
        }
      } catch (e) {
        this.opts.log?.(`owner-prompts: ledger load failed: ${(e as Error).message}`);
      }
    }

    if (!loadedFromLedger && this.opts.exportFile && existsSync(this.opts.exportFile)) {
      try {
        const doc = JSON.parse(readFileSync(this.opts.exportFile, "utf8")) as Partial<OwnerPromptsExport>;
        if (Array.isArray(doc.prompts)) {
          for (const p of doc.prompts) {
            if (!p || p.v !== 1 || typeof p.id !== "string") continue;
            const entry: OwnerPromptEntry = { ...p, aliases: Array.isArray(p.aliases) ? p.aliases : [p.id] };
            this.storeEntry(newNames(entry), false);
          }
          this.trimToMax();
        }
      } catch (e) {
        this.opts.log?.(`owner-prompts: export load failed: ${(e as Error).message}`);
      }
    }
  }
}
