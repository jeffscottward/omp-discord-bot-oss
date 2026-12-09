/**
 * Job start-message tracking: clickable job channel backfill and automatic 💯 reaction on card completion.
 *
 * Owner 2026-12-08 (card job-start-channel-link-done-emoji):
 * - Start replies in FIRSTMATE / stack threads automatically include a clickable link to the job's Discord channel.
 * - If the job channel was not created yet when the start reply posted, the tracker edits the message once the
 *   mirrored channel appears.
 * - When the referenced card transitions to `done` in items.json (via fm receipt + fm-autoclear, fm-prwatch, or
 *   fm set), the bot reacts with 💯 on the recorded start message(s).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { appendJobChannelLinkToContent, formatJobChannelLink, hasChannelLink } from "./dashlink.ts";

export const DONE_EMOJI = "💯";

const MAX_RECORDS = 500;
const MAX_FAILS = 10;
const PRUNE_DONE_MS = 14 * 24 * 3600_000;
const PRUNE_GONE_MS = 24 * 3600_000;
const PRUNE_PENDING_MS = 60 * 24 * 3600_000;
const PERMANENT_DISCORD_CODES = new Set([10003, 10008, 50001, 50013, 50005]);

export interface JobStartCardLike {
  id: string;
  s?: string;
  job?: unknown;
}

export interface StartTrackCandidate {
  cardId: string;
  cardStatus?: string;
  cardHasJob: boolean;
  /** True when the reply explicitly named the card (`⚓ item:<id>` or `?item=<id>`). */
  explicitRef: boolean;
  targetChannelId: string;
  jobChannelId?: string;
  /** True when the reply is posted inside a mirrored job channel (or its thread). */
  isMirroredJobChannel: boolean;
  /** True when the reply is posted in FIRSTMATE or a stack thread. */
  isFirstmateOrStack: boolean;
}

export interface JobStartRecord {
  cardId: string;
  channelId: string;
  messageId: string;
  /** Message holding the tail when attachTail overflowed into a follow-up; defaults to messageId. */
  tailMessageId?: string;
  createdAt: number;
  channelLinked: boolean;
  jobChannelId?: string;
  doneReacted: boolean;
  doneReactedAt?: number;
  gone?: boolean;
  goneAt?: number;
  fails?: number;
}

export interface JobStartMessageLike {
  id: string;
  channelId: string;
  content: string;
  edit: (content: string) => Promise<unknown>;
  react: (emoji: string) => Promise<unknown>;
}

export interface JobStartSyncDeps {
  cards: () => readonly JobStartCardLike[] | null;
  byJob: (token: string) => string | undefined;
  guildId?: string;
  /** Return null only when the channel/message is permanently gone; throw on transient errors. */
  fetchMessage: (channelId: string, messageId: string) => Promise<JobStartMessageLike | null>;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface JobStartSyncResult {
  linked: number;
  reacted: number;
  gone: number;
  pruned: number;
}

/** Extract normalized job tokens (pane/tab/label) from a card's `job` field. */
export function cardJobTokens(job: unknown): string[] {
  const raw = Array.isArray(job) ? job : typeof job === "string" ? job.split(",") : [];
  return raw
    .filter((t): t is string => typeof t === "string")
    .map((t) => t.trim())
    .filter(Boolean);
}

/** Resolve the live job Discord channel id for a card, excluding `excludeChannelId` (never self-link). */
export function resolveCardJobChannel(
  cardId: string,
  cards: readonly JobStartCardLike[],
  byJob: (token: string) => string | undefined,
  excludeChannelId?: string,
): string | undefined {
  const card = cards.find((c) => c.id === cardId);
  if (!card) return undefined;
  for (const token of cardJobTokens(card.job)) {
    const chId = byJob(token);
    if (chId && chId !== excludeChannelId) return chId;
  }
  return undefined;
}

/** Decide whether a posted bot reply should be tracked as a job start message for channel backfill & 💯 reaction. */
export function shouldTrackStartMessage(c: StartTrackCandidate): boolean {
  if (!c.cardId || c.cardStatus === "done") return false;
  if (c.isMirroredJobChannel) return false;
  if (c.jobChannelId && c.jobChannelId === c.targetChannelId) return false;
  if (c.isFirstmateOrStack) return c.cardStatus === "running" || c.cardHasJob || c.explicitRef;
  return c.explicitRef && (c.cardStatus === "running" || c.cardHasJob);
}

/** Extract numeric Discord API error code when present. */
export function discordErrorCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object" || !("code" in err)) return undefined;
  const c = err.code;
  return typeof c === "number" ? c : undefined;
}

export class JobStartTracker {
  readonly #file: string;
  #items: JobStartRecord[] = [];
  #syncing = false;

  constructor(file: string) {
    this.#file = file;
    this.#load();
  }

  records(): readonly JobStartRecord[] {
    return this.#items;
  }

  hasPending(): boolean {
    return this.#items.some((r) => !r.gone && (!r.doneReacted || !r.channelLinked));
  }

  record(input: {
    cardId: string;
    channelId: string;
    messageId: string;
    tailMessageId?: string;
    channelLinked: boolean;
    jobChannelId?: string;
    now?: number;
  }): boolean {
    const cardId = input.cardId.trim();
    const channelId = input.channelId.trim();
    const messageId = input.messageId.trim();
    if (!cardId || !channelId || !messageId) return false;
    if (this.#items.some((r) => r.cardId === cardId && r.messageId === messageId)) return false;
    const now = input.now ?? Date.now();
    this.#items.push({
      cardId,
      channelId,
      messageId,
      ...(input.tailMessageId && input.tailMessageId !== messageId ? { tailMessageId: input.tailMessageId } : {}),
      createdAt: now,
      channelLinked: input.channelLinked,
      ...(input.jobChannelId ? { jobChannelId: input.jobChannelId } : {}),
      doneReacted: false,
    });
    this.#prune(now);
    this.#save();
    return true;
  }

  async sync(deps: JobStartSyncDeps): Promise<JobStartSyncResult> {
    const res: JobStartSyncResult = { linked: 0, reacted: 0, gone: 0, pruned: 0 };
    if (this.#syncing || !this.hasPending()) return res;
    this.#syncing = true;
    try {
      const cards = deps.cards();
      if (!cards) return res;
      const now = deps.now ?? Date.now;
      const log = deps.log ?? (() => {});
      const byId = new Map<string, JobStartCardLike>();
      for (const c of cards) if (c.id) byId.set(c.id, c);

      let changed = false;
      for (const r of [...this.#items]) {
        if (r.gone || (r.doneReacted && r.channelLinked)) continue;
        const card = byId.get(r.cardId);
        const tailId = r.tailMessageId ?? r.messageId;
        let fetchedMain: JobStartMessageLike | null | undefined;
        let fetchedTail: JobStartMessageLike | null | undefined;

        if (!r.channelLinked && card) {
          const jobCh = resolveCardJobChannel(r.cardId, cards, deps.byJob, r.channelId);
          if (jobCh && formatJobChannelLink(jobCh, deps.guildId)) {
            try {
              fetchedTail = await deps.fetchMessage(r.channelId, tailId);
              if (tailId === r.messageId) fetchedMain = fetchedTail;
            } catch (err) {
              if (this.#recordFailure(r, err, now(), log, "fetch")) {
                res.gone++;
              }
              changed = true;
              continue;
            }
            if (!fetchedTail) {
              if (tailId !== r.messageId) {
                // Only the overflow tail message was deleted; keep the main start message eligible for 💯.
                r.channelLinked = true;
                delete r.tailMessageId;
                changed = true;
              } else {
                this.#markGone(r, now());
                res.gone++;
                changed = true;
                continue;
              }
            } else {
              const updated = appendJobChannelLinkToContent(fetchedTail.content, jobCh, deps.guildId);
              if (updated === null) {
                if (!hasChannelLink(fetchedTail.content, jobCh)) {
                  log(`jobstart link-edit skipped for ${r.cardId} (${r.channelId}/${tailId}): message near Discord length cap`);
                }
                r.channelLinked = true;
                r.jobChannelId = jobCh;
                changed = true;
              } else {
                try {
                  await fetchedTail.edit(updated);
                  fetchedTail.content = updated;
                  r.channelLinked = true;
                  r.jobChannelId = jobCh;
                  r.fails = 0;
                  res.linked++;
                  changed = true;
                } catch (err) {
                  if (this.#recordFailure(r, err, now(), log, "link-edit")) {
                    res.gone++;
                  }
                  changed = true;
                  if (r.gone) continue;
                }
              }
            }
          }
        }

        if (!r.doneReacted && card?.s === "done") {
          if (fetchedMain === undefined) {
            try {
              fetchedMain = await deps.fetchMessage(r.channelId, r.messageId);
            } catch (err) {
              if (this.#recordFailure(r, err, now(), log, "fetch")) {
                res.gone++;
              }
              changed = true;
              continue;
            }
          }
          if (!fetchedMain) {
            this.#markGone(r, now());
            res.gone++;
            changed = true;
            continue;
          }
          try {
            await fetchedMain.react(DONE_EMOJI);
            r.doneReacted = true;
            r.doneReactedAt = now();
            // Once the card is done, stop polling for a future live job channel if none ever existed.
            r.channelLinked = true;
            r.fails = 0;
            res.reacted++;
            changed = true;
          } catch (err) {
            if (this.#recordFailure(r, err, now(), log, "react")) {
              res.gone++;
            }
            changed = true;
          }
        }
      }

      res.pruned = this.#prune(now());
      if (changed || res.pruned > 0) this.#save();
      return res;
    } finally {
      this.#syncing = false;
    }
  }

  #markGone(r: JobStartRecord, nowMs: number): void {
    r.gone = true;
    r.goneAt = nowMs;
  }

  #recordFailure(r: JobStartRecord, err: unknown, nowMs: number, log: (m: string) => void, op: string): boolean {
    const code = discordErrorCode(err);
    const msg = err instanceof Error ? err.message : String(err);
    log(`jobstart ${op} failed for ${r.cardId} (${r.channelId}/${r.messageId}): ${msg}`);
    if (code !== undefined && PERMANENT_DISCORD_CODES.has(code)) {
      this.#markGone(r, nowMs);
      return true;
    }
    r.fails = (r.fails ?? 0) + 1;
    if (r.fails >= MAX_FAILS) {
      this.#markGone(r, nowMs);
      return true;
    }
    return false;
  }

  #prune(nowMs: number): number {
    const before = this.#items.length;
    this.#items = this.#items.filter((r) => {
      if (r.gone) return nowMs - (r.goneAt ?? r.createdAt) < PRUNE_GONE_MS;
      if (r.doneReacted && r.channelLinked) return nowMs - (r.doneReactedAt ?? r.createdAt) < PRUNE_DONE_MS;
      return nowMs - r.createdAt < PRUNE_PENDING_MS;
    });
    if (this.#items.length > MAX_RECORDS) {
      // Keep pending records first, then newest finished records up to MAX_RECORDS.
      const pending = this.#items.filter((r) => !r.gone && (!r.doneReacted || !r.channelLinked));
      const finished = this.#items.filter((r) => r.gone || (r.doneReacted && r.channelLinked));
      const keepFinished = Math.max(0, MAX_RECORDS - pending.length);
      this.#items = [...pending.slice(-MAX_RECORDS), ...finished.slice(-keepFinished)];
    }
    return before - this.#items.length;
  }

  #load(): void {
    if (!existsSync(this.#file)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
      if (!Array.isArray(raw)) return;
      const out: JobStartRecord[] = [];
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        if (
          !("cardId" in item) || typeof item.cardId !== "string" ||
          !("channelId" in item) || typeof item.channelId !== "string" ||
          !("messageId" in item) || typeof item.messageId !== "string" ||
          !("createdAt" in item) || typeof item.createdAt !== "number"
        ) continue;
        out.push({
          cardId: item.cardId,
          channelId: item.channelId,
          messageId: item.messageId,
          ...("tailMessageId" in item && typeof item.tailMessageId === "string" ? { tailMessageId: item.tailMessageId } : {}),
          createdAt: item.createdAt,
          channelLinked: "channelLinked" in item && item.channelLinked === true,
          ...("jobChannelId" in item && typeof item.jobChannelId === "string" ? { jobChannelId: item.jobChannelId } : {}),
          doneReacted: "doneReacted" in item && item.doneReacted === true,
          ...("doneReactedAt" in item && typeof item.doneReactedAt === "number" ? { doneReactedAt: item.doneReactedAt } : {}),
          ...("gone" in item && item.gone === true ? { gone: true } : {}),
          ...("goneAt" in item && typeof item.goneAt === "number" ? { goneAt: item.goneAt } : {}),
          ...("fails" in item && typeof item.fails === "number" ? { fails: item.fails } : {}),
        });
      }
      this.#items = out;
    } catch {
      this.#items = [];
    }
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      const tmp = `${this.#file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.#items, null, 2));
      renameSync(tmp, this.#file);
    } catch {
      // non-fatal; next tick retries persistence
    }
  }
}
