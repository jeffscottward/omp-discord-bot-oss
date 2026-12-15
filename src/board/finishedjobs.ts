/**
 * Dedicated ✅-finished-jobs channel and automatic itemized completion reporter
 * (card finished-jobs-channel, owner 2026-12-09).
 *
 * - Resolves or creates `✅-finished-jobs` once per process (never in a retry loop)
 *   and persists `finishedJobsChannelId` (+ defense-in-depth `keepChannelIds`) to config.json.
 * - Seeds already-`done` cards on cold start so bot restarts never spam historical cards.
 * - Posts one clean, mobile-friendly, itemized report whenever any card newly transitions
 *   to `done` in items.json, then triggers the sticky Channel Guide to stay at the bottom.
 */
import { reportImageFiles } from "../format/reportimages.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { channelMention } from "../format/mention.ts";
import { validateOutboundUrl, type BrokenLink } from "../format/linkvalidate.ts";
import { cardJobTokens } from "./jobstart.ts";
import type { FmCardAnswer } from "./masterqueue-types.ts";

export const FINISHED_JOBS_CHANNEL_NAME = "✅-finished-jobs";

const MAX_DISCORD_LEN = 1950;
const MAX_LINKS = 5;
const MAX_MENTIONED_CHANNELS = 3;
const DEFAULT_DASHBOARD_URL = "https://omarchy-rig.example-tailnet.ts.net/reports/firstmate/";

export interface FinishedJobsChannelDeps {
  getChannelId: () => string;
  createChannel: () => Promise<string>;
  saveChannelId: (id: string) => void;
  log: (msg: string) => void;
}

/**
 * Resolve or create `✅-finished-jobs` once per process (never in a retry loop)
 * and persist `finishedJobsChannelId` in config.json.
 */
export class FinishedJobsChannelResolver {
  private createTried = false;
  private inflight: Promise<string> | null = null;
  constructor(private d: FinishedJobsChannelDeps) {}

  async resolve(): Promise<string> {
    const existing = this.d.getChannelId();
    if (existing) return existing;
    if (this.inflight) return this.inflight;
    if (this.createTried) return "";
    this.createTried = true;
    this.inflight = (async () => {
      try {
        const id = await this.d.createChannel();
        this.d.saveChannelId(id);
        this.d.log(`finished jobs channel: created ${FINISHED_JOBS_CHANNEL_NAME} (${id})`);
        return id;
      } catch (e) {
        this.d.log(`finished jobs channel: create failed: ${(e as Error).message}`);
        return "";
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }
}

/**
 * Save top-level `finishedJobsChannelId` in config.json and add it to `keepChannelIds`
 * as defense-in-depth against purge (backup first, 0600, atomic tmp + rename).
 */
export function saveFinishedJobsChannelId(file: string, id: string): void {
  const cfg = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  cfg.finishedJobsChannelId = id;
  const keep = Array.isArray(cfg.keepChannelIds)
    ? (cfg.keepChannelIds as unknown[]).filter((x): x is string => typeof x === "string")
    : [];
  if (id && !keep.includes(id)) keep.push(id);
  cfg.keepChannelIds = keep;
  writeFileSync(`${file}.before-finished-jobs-${Date.now()}`, readFileSync(file), { mode: 0o600 });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export interface FinishedJobCardLike {
  id: string;
  t?: string;
  s?: string;
  stack?: string;
  area?: string;
  l?: string;
  n?: string;
  src?: string;
  channel?: string;
  job?: string | string[];
  answers?: FmCardAnswer[];
}

export interface FormatFinishedJobOpts {
  jobChannelId?: string;
  excludeChannelId?: string;
  stackEmoji?: string;
  stackName?: string;
  dashboardUrl?: string;
  reportsRoot?: string;
  onOmittedLink?: (broken: BrokenLink) => void;
}

/** Strip internal receipt boilerplate, pane IDs, and tab-closed suffixes from a card note. */
export function cleanReceiptSummary(raw: string): string {
  let s = raw.trim();
  if (!s) return "";
  // Strip leading "🧾 Receipt done (12-09 09:07, pane wB:p41X): " or similar receipt headers.
  s = s.replace(/^🧾\s*Receipt\s+\w+\s*\([^)]*\)\s*:\s*/i, "");
  // Strip trailing "🧹 tab closed (...)" (including stray leading "(" from truncated notes).
  s = s.replace(/\s*\(?\s*🧹\s*tab closed\b.*$/i, "");
  // Strip trailing "Verified: ..." and "Evidence: ..." metadata tails.
  s = s.replace(/\s*\bVerified:\s*[^.]*\.?\s*$/i, "");
  s = s.replace(/\s*\bEvidence:\s*.*$/i, "");
  // Strip inline pane IDs like "(pane wB:p41X)" or "pane wB:p41X".
  s = s.replace(/\(\s*pane\s+[A-Za-z0-9:_-]+\s*\)/gi, "");
  s = s.replace(/\bpane\s+[A-Za-z0-9]+:[A-Za-z0-9_-]+\b/gi, "");
  // Collapse whitespace.
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function trimTrailingUrlPunct(raw: string): string {
  let s = raw.trim().replace(/^[<(`'"]+/, "");
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (last === "." || last === "," || last === ";" || last === ":" || last === ">" || last === "`" || last === "'" || last === '"') {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (s.match(/\(/g) ?? []).length;
      const closes = (s.match(/\)/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (s.match(/\[/g) ?? []).length;
      const closes = (s.match(/\]/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

function localReportPathToUrl(raw: string, dashboardUrl?: string): string | null {
  const m = raw.match(/^(?:~|\/home\/[^/\s]+)\/Documents\/reports\/web\/([^\s`"'<>()[\],;]+)/i);
  if (!m?.[1]) return null;
  const base = dashboardUrl || DEFAULT_DASHBOARD_URL;
  try {
    const origin = new URL(base).origin;
    let rel = trimTrailingUrlPunct(m[1]).replace(/^\/+/, "");
    if (!rel) return null;
    if (!rel.endsWith("/") && !/\.[a-z0-9]{1,8}$/i.test(rel)) rel += "/";
    return `${origin}/reports/${rel}`;
  } catch {
    return null;
  }
}

function isValidHttpUrl(raw: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(raw)) return false;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname;
    if (!host) return false;
    if (host === "localhost") return true;
    if (host.startsWith("[") && host.endsWith("]")) return true;
    if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
    return host.includes(".");
  } catch {
    return false;
  }
}

function isTruncatedPrefixOf(candidate: string, other: string): boolean {
  if (candidate.length >= other.length || !other.startsWith(candidate)) return false;
  if (candidate.endsWith("/")) return false;
  const next = other[candidate.length];
  if (next === "/" || next === "?" || next === "#") return false;
  if (next === "&" && candidate.includes("?")) return false;
  return true;
}

function normalizeLink(raw: string, dashboardUrl?: string): string | null {
  const s = trimTrailingUrlPunct(raw);
  if (!s) return null;
  if (isValidHttpUrl(s)) return s;
  const reportUrl = localReportPathToUrl(s, dashboardUrl);
  if (reportUrl) return reportUrl;
  if (s.startsWith("/") && (dashboardUrl || DEFAULT_DASHBOARD_URL)) {
    try {
      const resolved = new URL(s, dashboardUrl || DEFAULT_DASHBOARD_URL).toString();
      return isValidHttpUrl(resolved) ? resolved : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractUrlsFromText(text: string, dashboardUrl?: string): string[] {
  if (!text) return [];
  const out: string[] = [];
  const urlRe = /https?:\/\/(?:\[[^\s<>`"'()[\]]+\]|[^\s<>`"'()[\]]+)(?:\([^\s<>`"'()[\]]*\)|[^\s<>`"'()[\]])*/gi;
  for (const m of text.matchAll(urlRe)) {
    const norm = normalizeLink(m[0], dashboardUrl);
    if (norm) out.push(norm);
  }
  const pathRe = /(?:~|\/home\/[^/\s]+)\/Documents\/reports\/web\/[^\s`"'<>()[\],;]+/gi;
  for (const m of text.matchAll(pathRe)) {
    const norm = localReportPathToUrl(m[0], dashboardUrl);
    if (norm) out.push(norm);
  }
  return out;
}

type DeliverableKind = "report" | "pr" | "generic";

function classifyLink(url: string): DeliverableKind {
  const lower = url.toLowerCase();
  if (/\/pull\/\d+|\/-\/merge_requests\/\d+|\/pr\/\d+/i.test(lower)) return "pr";
  if (
    (/\/reports\//i.test(lower) && !/\/reports\/firstmate(?:\/?(?:[?#]|$))/i.test(lower)) ||
    /\.(?:pdf|html)(?:[?#]|$)/i.test(lower)
  ) {
    return "report";
  }
  return "generic";
}

function formatDeliverableLine(url: string): string {
  const kind = classifyLink(url);
  if (kind === "report") return `📄 Report: ${url}`;
  if (kind === "pr") return `🔀 PR: ${url}`;
  return `🔗 ${url}`;
}

/** Collect deduplicated, prioritized clickable URLs from answers, `card.l`, `card.n`, and local report paths. */
export function extractDeliverableLinks(
  card: FinishedJobCardLike,
  dashboardUrl?: string,
  opts?: { reportsRoot?: string; onOmittedLink?: (broken: BrokenLink) => void },
): string[] {
  const seen = new Set<string>();
  const rawOut: string[] = [];
  const add = (raw?: string) => {
    if (!raw) return;
    const url = normalizeLink(raw, dashboardUrl);
    if (url && !seen.has(url)) {
      seen.add(url);
      rawOut.push(url);
    }
  };
  if (Array.isArray(card.answers)) {
    for (let i = card.answers.length - 1; i >= 0; i--) {
      const a = card.answers[i];
      if (Array.isArray(a?.links)) {
        for (const link of a.links) add(link);
      }
      if (typeof a?.summary === "string" && a.summary.trim()) {
        for (const u of extractUrlsFromText(a.summary, dashboardUrl)) add(u);
      }
    }
  }
  add(card.l);
  if (typeof card.n === "string" && card.n.trim()) {
    for (const u of extractUrlsFromText(card.n, dashboardUrl)) add(u);
  }
  const filtered = rawOut
    .filter((u) => !rawOut.some((other) => isTruncatedPrefixOf(u, other)))
    .filter((u) => {
      const err = validateOutboundUrl(u, { reportsRoot: opts?.reportsRoot });
      if (err) {
        opts?.onOmittedLink?.(err);
        return false;
      }
      return true;
    });
  const rank: Record<DeliverableKind, number> = { report: 0, pr: 1, generic: 2 };
  filtered.sort((a, b) => rank[classifyLink(a)] - rank[classifyLink(b)]);
  return filtered.slice(0, MAX_LINKS);
}

/** Extract explicit Discord `<#CHANNEL_ID>` mentions from answers and `card.n`, excluding specified IDs. */
export function extractMentionedChannelIds(card: FinishedJobCardLike, excludeIds: Iterable<string> = []): string[] {
  const exclude = new Set<string>();
  for (const id of excludeIds) if (id) exclude.add(id);
  const seen = new Set<string>();
  const out: string[] = [];
  const scan = (text?: string) => {
    if (!text) return;
    for (const m of text.matchAll(/<#(\d{15,22})>/g)) {
      const id = m[1];
      if (!id || exclude.has(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= MAX_MENTIONED_CHANNELS) return;
    }
  };
  if (Array.isArray(card.answers)) {
    for (let i = card.answers.length - 1; i >= 0; i--) {
      scan(card.answers[i]?.summary);
      if (out.length >= MAX_MENTIONED_CHANNELS) break;
    }
  }
  if (out.length < MAX_MENTIONED_CHANNELS) scan(card.n);
  return out;
}

function parseChannelId(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  const m = s.match(/^<#(\d{15,22})>$/) ?? s.match(/^(\d{15,22})$/);
  return m?.[1];
}

function buildDashboardCardUrl(cardId: string, dashboardUrl?: string): string {
  const base = (dashboardUrl?.trim() || DEFAULT_DASHBOARD_URL).replace(/\/?$/, "/");
  return `${base}?item=${encodeURIComponent(cardId)}`;
}

/** Extract the best human-readable summary for a completed card. */
export function extractFinishedSummary(card: FinishedJobCardLike): string {
  if (Array.isArray(card.answers)) {
    for (let i = card.answers.length - 1; i >= 0; i--) {
      const s = card.answers[i]?.summary;
      if (typeof s === "string" && s.trim()) {
        return cleanReceiptSummary(s);
      }
    }
  }
  if (typeof card.n === "string" && card.n.trim()) {
    return cleanReceiptSummary(card.n);
  }
  return "";
}

/**
 * Format one clean, mobile-friendly, itemized completion report for `✅-finished-jobs`.
 * Guaranteed <= 2000 chars, never backticks URLs, and ALWAYS includes at least one clickable target.
 */
export function formatFinishedJobReport(card: FinishedJobCardLike, opts: FormatFinishedJobOpts = {}): string {
  const title = (card.t?.trim() || card.id).replace(/\s+/g, " ");
  const stackLabel = opts.stackName?.trim() || card.stack?.trim() || "";
  const stackTag = stackLabel
    ? ` · ${opts.stackEmoji ? `${opts.stackEmoji} ` : ""}${stackLabel}`
    : "";
  const header = `✅ **${title}**${stackTag}`;

  const resolvedJobCh =
    opts.jobChannelId && opts.jobChannelId !== opts.excludeChannelId
      ? opts.jobChannelId
      : (() => {
          const fromCard = parseChannelId(card.channel);
          return fromCard && fromCard !== opts.excludeChannelId ? fromCard : undefined;
        })();

  const metaLines: string[] = [];
  if (resolvedJobCh) metaLines.push(`💬 Job channel: ${channelMention(resolvedJobCh)}`);

  const mentionedChannels = extractMentionedChannelIds(card, [
    opts.excludeChannelId ?? "",
    resolvedJobCh ?? "",
  ]);
  for (const chId of mentionedChannels) {
    metaLines.push(`💬 ${channelMention(chId)}`);
  }

  const links = extractDeliverableLinks(card, opts.dashboardUrl, {
    reportsRoot: opts.reportsRoot,
    onOmittedLink: opts.onOmittedLink,
  });
  const linkLines = links.map(formatDeliverableLine);

  const rawSrcUrl = card.src ? normalizeLink(card.src, opts.dashboardUrl) : null;
  let srcUrl = rawSrcUrl;
  if (rawSrcUrl) {
    const srcErr = validateOutboundUrl(rawSrcUrl, { reportsRoot: opts.reportsRoot });
    if (srcErr) {
      opts.onOmittedLink?.(srcErr);
      srcUrl = null;
    }
  }
  const hasDeliverableOrChannel = linkLines.length > 0 || metaLines.length > 0;
  if (srcUrl && !links.includes(srcUrl)) {
    linkLines.push(`📌 Source: ${srcUrl}`);
  }
  if (!hasDeliverableOrChannel && !srcUrl) {
    linkLines.push(`🗂️ Card: ${buildDashboardCardUrl(card.id, opts.dashboardUrl)}`);
  }

  const summary = extractFinishedSummary(card);

  const trimProseSafe = (text: string, maxLen: number): string => {
    if (text.length <= maxLen) return text;
    let limit = Math.max(0, maxLen - 1);
    for (const m of text.matchAll(/https?:\/\/\S+/gi)) {
      const start = m.index ?? -1;
      if (start >= 0 && start < limit && limit < start + m[0].length) {
        limit = start;
        break;
      }
    }
    let cut = text.slice(0, limit);
    const sp = cut.lastIndexOf(" ");
    if (sp > 0) cut = cut.slice(0, sp);
    cut = cut.replace(/[\s,;:-]+$/, "");
    return cut ? `${cut}…` : "";
  };

  const assemble = (
    curHeader: string,
    curMeta: string[],
    bodySummary: string,
    curLinks: string[],
  ): string => {
    const parts: string[] = [curHeader];
    if (curMeta.length) parts.push(curMeta.join("\n"));
    if (bodySummary) parts.push(bodySummary);
    if (curLinks.length) parts.push(curLinks.join("\n"));
    return parts.join("\n");
  };

  let out = assemble(header, metaLines, summary, linkLines);
  if (out.length <= MAX_DISCORD_LEN) return out;

  // 1. Trim summary to fit cleanly within MAX_DISCORD_LEN without cutting inline URLs.
  const overhead = assemble(header, metaLines, "", linkLines).length + 1;
  const budget = Math.max(0, MAX_DISCORD_LEN - overhead);
  if (budget > 20 && summary) {
    const trimmed = trimProseSafe(summary, budget);
    if (trimmed) {
      out = assemble(header, metaLines, trimmed, linkLines);
      if (out.length <= MAX_DISCORD_LEN) return out;
    }
  }

  // 2. Drop trailing link lines (whole lines only, never mid-URL) down to 1.
  const keptLinks = [...linkLines];
  while (keptLinks.length > 1 && assemble(header, metaLines, "", keptLinks).length > MAX_DISCORD_LEN) {
    keptLinks.pop();
  }
  out = assemble(header, metaLines, "", keptLinks);
  if (out.length <= MAX_DISCORD_LEN) return out;

  // 3. Drop stackTag / trim title inside **...** without breaking bold markdown.
  let curHeader = `✅ **${title}**`;
  out = assemble(curHeader, metaLines, "", keptLinks);
  if (out.length <= MAX_DISCORD_LEN) return out;

  const headerBudget = MAX_DISCORD_LEN - assemble("✅ ****", metaLines, "", keptLinks).length;
  if (headerBudget >= 8) {
    curHeader = `✅ **${title.slice(0, headerBudget - 1).trimEnd()}…**`;
    out = assemble(curHeader, metaLines, "", keptLinks);
    if (out.length <= MAX_DISCORD_LEN) return out;
  }

  // 4. Drop trailing metaLines.
  const keptMeta = [...metaLines];
  while (keptMeta.length > 0 && assemble(curHeader, keptMeta, "", keptLinks).length > MAX_DISCORD_LEN) {
    keptMeta.pop();
  }
  out = assemble(curHeader, keptMeta, "", keptLinks);
  if (out.length <= MAX_DISCORD_LEN) return out;

  // 5. If the single remaining link line itself exceeds MAX_DISCORD_LEN, fall back to dashboard card URL.
  const fallbackLinks = [`🗂️ Card: ${buildDashboardCardUrl(card.id, opts.dashboardUrl)}`];
  out = assemble(curHeader, keptMeta, "", fallbackLinks);
  return out.length <= MAX_DISCORD_LEN ? out : out.slice(0, MAX_DISCORD_LEN);
}

export interface FinishedJobsTarget {
  id: string;
  send: (payload: { content: string; flags?: number; allowedMentions?: { parse: [] }; files?: { attachment: string; name: string }[] }) => Promise<unknown>;
}

export interface FinishedJobsSyncDeps {
  cards: () => readonly FinishedJobCardLike[] | null;
  getChannel: () => Promise<FinishedJobsTarget | null>;
  byJob: (token: string) => string | undefined;
  byCard?: (cardId: string) => string | undefined;
  stackInfo?: (card: FinishedJobCardLike) => { name?: string; emoji?: string } | undefined;
  dashboardUrl?: string;
  reportsRoot?: string;
  quietFlags?: number;
  onPosted?: (channelId: string) => void;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface FinishedJobsSyncResult {
  posted: number;
  seeded: number;
}

interface PersistedState {
  seeded: boolean;
  reported: Record<string, number>;
}

/**
 * Tracks which `done` cards have been reported to `✅-finished-jobs`,
 * seeding existing `done` cards on cold start so restarts never spam history.
 */
export class FinishedJobsReporter {
  readonly #file: string;
  #seeded = false;
  #reported = new Map<string, number>();
  #syncing = false;

  constructor(file: string) {
    this.#file = file;
    this.#load();
  }

  isSeeded(): boolean {
    return this.#seeded;
  }

  hasReported(cardId: string): boolean {
    return this.#reported.has(cardId);
  }

  async sync(deps: FinishedJobsSyncDeps): Promise<FinishedJobsSyncResult> {
    if (this.#syncing) return { posted: 0, seeded: 0 };
    this.#syncing = true;
    try {
      const cards = deps.cards();
      if (!cards) return { posted: 0, seeded: 0 };
      const now = deps.now ? deps.now() : Date.now();

      if (!this.#seeded) {
        let seeded = 0;
        for (const c of cards) {
          if (c.s === "done" && c.id) {
            this.#reported.set(c.id, now);
            seeded++;
          }
        }
        this.#seeded = true;
        this.#save();
        deps.log?.(`finished jobs: seeded ${seeded} historical done cards`);
        return { posted: 0, seeded };
      }

      const newlyDone = cards.filter((c) => c.s === "done" && c.id && !this.#reported.has(c.id));
      if (!newlyDone.length) return { posted: 0, seeded: 0 };

      const ch = await deps.getChannel();
      if (!ch) return { posted: 0, seeded: 0 };

      let posted = 0;
      for (const card of newlyDone) {
        let jobChannelId: string | undefined;
        for (const tok of cardJobTokens(card.job)) {
          const found = deps.byJob(tok);
          if (found && found !== ch.id) {
            jobChannelId = found;
            break;
          }
        }
        if (!jobChannelId && deps.byCard) {
          const found = deps.byCard(card.id);
          if (found && found !== ch.id) jobChannelId = found;
        }
        if (!jobChannelId) {
          const fromCard = parseChannelId(card.channel);
          if (fromCard && fromCard !== ch.id) jobChannelId = fromCard;
        }
        const stack = deps.stackInfo?.(card);
        const content = formatFinishedJobReport(card, {
          jobChannelId,
          excludeChannelId: ch.id,
          stackEmoji: stack?.emoji,
          stackName: stack?.name ?? card.stack,
          dashboardUrl: deps.dashboardUrl,
          reportsRoot: deps.reportsRoot,
          onOmittedLink: (b) =>
            deps.log?.(`finished jobs: omitted broken link for ${card.id} (${b.reason}): ${b.url}`),
        });
        try {
          // Card discord-report-image-inline: tailnet image links do not render in Discord; upload the files.
          const imgs = reportImageFiles(content, deps.reportsRoot ? { root: deps.reportsRoot } : {});
          await ch.send({
            content,
            ...(imgs.length ? { files: imgs.map((f) => ({ attachment: f.path, name: f.name })) } : {}),
            ...(deps.quietFlags !== undefined ? { flags: deps.quietFlags } : {}),
            allowedMentions: { parse: [] },
          });
          this.#reported.set(card.id, now);
          this.#save();
          posted++;
          deps.onPosted?.(ch.id);
        } catch (e) {
          deps.log?.(`finished jobs: post failed for ${card.id}: ${(e as Error).message}`);
        }
      }

      // Prune only IDs no longer in items.json if the map grows very large.
      if (this.#reported.size > 5000) {
        const liveIds = new Set(cards.map((c) => c.id));
        let pruned = false;
        for (const id of this.#reported.keys()) {
          if (!liveIds.has(id)) {
            this.#reported.delete(id);
            pruned = true;
          }
        }
        if (pruned) this.#save();
      }

      return { posted, seeded: 0 };
    } finally {
      this.#syncing = false;
    }
  }

  #load(): void {
    if (!existsSync(this.#file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, "utf8")) as Partial<PersistedState>;
      this.#seeded = parsed.seeded === true;
      if (parsed.reported && typeof parsed.reported === "object") {
        for (const [k, v] of Object.entries(parsed.reported)) {
          if (k && typeof v === "number") this.#reported.set(k, v);
        }
      }
    } catch {
      // Corrupt state file: fall back to cold-start seed so we never spam history.
      this.#seeded = false;
      this.#reported.clear();
    }
  }

  #save(): void {
    try {
      mkdirSync(dirname(this.#file), { recursive: true });
      const data: PersistedState = {
        seeded: this.#seeded,
        reported: Object.fromEntries(this.#reported),
      };
      const tmp = `${this.#file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
      renameSync(tmp, this.#file);
    } catch {
      // Ignore write errors; in-memory map still prevents duplicate posts this process.
    }
  }
}
