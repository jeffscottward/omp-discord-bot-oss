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
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { reportImageFiles } from "../format/reportimages.ts";
import { channelMention } from "../format/mention.ts";
import { validateOutboundUrl, type BrokenLink } from "../format/linkvalidate.ts";
import { cleanAction, cleanSummary, isCredentialLink, redactSecrets, redactSecretsPass, truncateAtWord } from "../ops/ownerntfy.ts";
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

/** O(N) ASCII case-insensitive lastIndexOf on UTF-16 indices (immune to `.toLowerCase()` length changes like İ). */
function lastIndexOfAsciiCI(haystack: string, needleLower: string): number {
  const nLen = needleLower.length;
  if (nLen === 0 || haystack.length < nLen) return -1;
  outer: for (let i = haystack.length - nLen; i >= 0; i--) {
    for (let j = 0; j < nLen; j++) {
      let c = haystack.charCodeAt(i + j);
      if (c >= 65 && c <= 90) c |= 32;
      if (c !== needleLower.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

/** Cut from the first metadata label to the end, in text with or without line breaks. */
function cutReceiptMetadata(raw: string): string {
  let s = raw;
  // "🧹 tab closed (...)" (including a stray "(" before it from truncated notes).
  if (s.includes("🧹")) s = s.replace(/(?:\s?\(\s?|\s)?🧹\s*tab\s+closed\b[\s\S]*$/i, "");
  // A line break behind the last dot must not keep the "Verified:" part.
  s = s.trim();
  // "Verified: ..." at the end, in O(N) without `.toLowerCase()` index shifting.
  const verified = lastIndexOfAsciiCI(s, "verified:");
  if (verified !== -1 && (verified === 0 || !/[A-Za-z0-9_]/.test(s[verified - 1]!))) {
    const after = s.slice(verified + "verified:".length);
    const dotIdx = after.indexOf(".");
    if (dotIdx === -1 || dotIdx === after.length - 1) s = s.slice(0, verified).trimEnd();
  }
  return s.replace(/\s?\bEvidence:[\s\S]*$/i, "");
}

/**
 * Strip internal receipt boilerplate, pane IDs, and tab-closed suffixes from a card note.
 * Everything from the metadata label to the end is cut, also on later lines: text below a label can hold an
 * unlabelled secret, and no list of line shapes separates it from content (two reviews found leaks in such lists).
 */
export function cleanReceiptSummary(raw: string): string {
  let s = raw
    .replace(/\r\n?/g, "\n")
    // Drop the list, bold or heading marks that start a metadata line; marks in the content stay (`0 3 * * *`).
    .replace(/\n[ \t>#*_+•-]+(?=evidence:|verified:|\(? ?🧹 ?tab closed\b)/gi, "\n")
    .replace(/\n[ \t]*#{1,6}[ \t]+/g, "\n")
    .replace(/\s+/g, " ")
    .trim();
  // "🧾 Receipt done (12-09 09:07, pane wB:p41X): " or similar receipt headers.
  s = s.replace(/^🧾 ?Receipt \w+ ?\([^)]*\) ?: ?/i, "");
  return cutReceiptMetadata(s)
    // Inline pane IDs like "(pane wB:p41X)" or "pane wB:p41X".
    .replace(/\( ?pane [A-Za-z0-9:_-]+ ?\)/gi, "")
    .replace(/\bpane [A-Za-z0-9]+:[A-Za-z0-9_-]+\b/gi, "")
    // Final whitespace collapse after removals.
    .replace(/\s+/g, " ")
    .trim();
}

function trimTrailingUrlPunct(raw: string): string {
  const s = raw.trim().replace(/^[<(`'"]+/, "");
  let openParens = 0;
  let closeParens = 0;
  let openBracks = 0;
  let closeBracks = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "(") openParens++;
    else if (ch === ")") closeParens++;
    else if (ch === "[") openBracks++;
    else if (ch === "]") closeBracks++;
  }
  let end = s.length;
  while (end > 0) {
    const last = s[end - 1];
    if (last === "." || last === "," || last === ";" || last === ":" || last === ">" || last === "`" || last === "'" || last === '"') {
      end--;
      continue;
    }
    if (last === ")" && closeParens > openParens) {
      closeParens--;
      end--;
      continue;
    }
    if (last === "]" && closeBracks > openBracks) {
      closeBracks--;
      end--;
      continue;
    }
    break;
  }
  return end === s.length ? s : s.slice(0, end);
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

/** For the log: a dropped link, without its text. */
const CREDENTIAL_LINK: BrokenLink = { url: "[redacted credential URL]", reason: "credential-in-link" };

type DeliverableKind = "report" | "pr" | "generic";

function classifyLink(url: string): DeliverableKind {
  const lower = url.toLowerCase();
  if (/\/pull\/\d+|\/-\/merge_requests\/\d+|\/pr\/\d+/i.test(lower)) return "pr";
  if (
    (/\/reports\//i.test(lower) && !/\/reports\/(?:firstmate|chief)(?:\/?(?:[?#]|$))/i.test(lower)) ||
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
  // First, so that no other check logs the credential or hides a good link behind a dropped one.
  const safe = rawOut.filter((u) => {
    if (!isCredentialLink(u)) return true;
    opts?.onOmittedLink?.(CREDENTIAL_LINK);
    return false;
  });
  const filtered = safe
    .filter((u) => !safe.some((other) => isTruncatedPrefixOf(u, other)))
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

function extractRawFinishedSummary(card: FinishedJobCardLike): string {
  if (Array.isArray(card.answers)) {
    for (let i = card.answers.length - 1; i >= 0; i--) {
      const s = card.answers[i]?.summary;
      if (typeof s === "string" && s.trim()) {
        return s;
      }
    }
  }
  if (typeof card.n === "string" && card.n.trim()) {
    return card.n;
  }
  return "";
}

/** Extract the best human-readable summary for a completed card. */
export function extractFinishedSummary(card: FinishedJobCardLike): string {
  const raw = extractRawFinishedSummary(card);
  // Redact before the line breaks go: the line-bounded rules must not take the lines below a secret.
  if (!raw) return "";
  let text = redactSecretsPass(raw);
  // A rule that takes the rest of a line can take a metadata label. Then cut the text there first, not behind the lines below.
  const label = /\bevidence:|\bverified:|🧹\s*tab\s+closed\b/gi;
  if (text.match(label)?.length !== raw.match(label)?.length) text = redactSecretsPass(cutReceiptMetadata(raw));
  // And again on the result: a removed pane ID or line break can stand between a label and its value.
  return redactSecrets(cleanReceiptSummary(text));
}

/**
 * Format one clean, mobile-friendly, itemized completion report for `✅-finished-jobs`.
 * Guaranteed <= 2000 chars, never backticks URLs, and ALWAYS includes at least one clickable target.
 */
export function formatFinishedJobReport(card: FinishedJobCardLike, opts: FormatFinishedJobOpts = {}): string {
  // Again on one line: a quoted value can go over a line break.
  const title = redactSecrets(redactSecretsPass(card.t?.trim() || card.id).replace(/\s+/g, " "));
  const stackLabel = redactSecrets(opts.stackName?.trim() || card.stack?.trim() || "");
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
    const srcErr = isCredentialLink(rawSrcUrl)
      ? CREDENTIAL_LINK
      : validateOutboundUrl(rawSrcUrl, { reportsRoot: opts.reportsRoot });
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
export const DEFAULT_FINISHED_JOB_NTFY_TIMEOUT_MS = 15_000;
const MAX_FINISHED_JOB_NTFY_TIMEOUT_MS = 2_147_483_647;
const FINISHED_JOB_NTFY_KILL_GRACE_MS = 2_000;
const FINISHED_JOB_NTFY_ACTION_FALLBACK = "Open ✅-finished-jobs in Discord";
const DISCORD_SNOWFLAKE_RE = /^\d{15,22}$/;
const DISCORD_CHANNEL_URL_RE = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/\S+$/i;
const DISCORD_CHANNEL_URL_INLINE_RE = /https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/\S+/gi;
const DANGEROUS_URI_SCHEME_RE = /^(?:(?:javascript|vbscript|data|file|blob)\s*:|[a-z][a-z0-9+.-]{0,31}:\/\/|[a-z][a-z0-9+.-]{1,31}:\S)/i;
const PLACEHOLDER_LABEL_RE = /^no\s+(?:workspace|tab)$/i;
const MAX_MARKDOWN_LINK_TARGET_LEN = 2048;
const VISIBLE_TEXT_RE = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;

function hasVisibleText(value: string): boolean {
  return VISIBLE_TEXT_RE.test(value);
}
export interface FinishedJobNtfyPayload {
  cardId: string;
  workspace: string;
  tab: string;
  summary: string;
  action: string;
}

export interface FormatFinishedJobNtfyOpts {
  postUrl?: string;
  finishedJobsChannelId?: string;
  jobChannelId?: string;
  guildId?: string;
  stackEmoji?: string;
  stackName?: string;
  dashboardUrl?: string;
  reportsRoot?: string;
}

export interface SendFinishedJobNtfyOpts {
  bin?: string;
  timeoutMs?: number;
  reportsRoot?: string;
  run?: (bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs: number) => void;
  log?: (msg: string) => void;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function finiteTimeout(raw: number | undefined, minMs: number, fallbackMs: number): number {
  return typeof raw === "number" && Number.isFinite(raw)
    ? Math.min(MAX_FINISHED_JOB_NTFY_TIMEOUT_MS, Math.max(minMs, raw))
    : fallbackMs;
}

function trimSnowflake(raw: string | undefined): string | undefined {
  const s = raw?.trim();
  return s && DISCORD_SNOWFLAKE_RE.test(s) ? s : undefined;
}

function neutralizeCliFlagPrefix(value: string): string {
  // O(N) CLI flag guard: strip leading `--...`, single-dash letter flags (`-h`, `-v`), and standalone `-`;
  // rewrite leading ASCII hyphen before digits (`-5%`) to Unicode minus (`−5%`) so no arg starts with `-`.
  let s = value.trim();
  while (s.length > 0) {
    if (s.startsWith("--")) {
      let i = 0;
      while (i < s.length && (s[i] === "-" || /\s/.test(s[i]!))) i++;
      s = s.slice(i);
      continue;
    }
    if (/^-[A-Za-z]/.test(s)) {
      s = s.slice(1).trimStart();
      continue;
    }
    if (s === "-") return "";
    if (s.startsWith("-")) {
      return `−${s.slice(1)}`;
    }
    break;
  }
  return s.trim();
}

/** O(N) Markdown link stripper (`[label](target)` -> `label`) with balanced parentheses in URLs; also reads redacted targets. */
function stripMarkdownLinks(s: string): string {
  if (!s.includes("](")) return s;
  const lastClose = s.lastIndexOf(")");
  let out = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] === "[") {
      let j = i + 1;
      while (j < s.length && s[j] !== "]" && s[j] !== "[" && s[j] !== "\n") j++;
      if (j > i + 1 && s[j] === "]" && s[j + 1] === "(") {
        const targetStart = j + 2;
        // Redaction can take the closing ")" with the URL. Then the target ends at the mark, not at a later ")".
        const mark =
          s.slice(targetStart, targetStart + 240).match(/^\[redacted [a-z ]{1,30}\](?: "[^"\n]*"(?=\)))?/i)?.[0].length ?? 0;
        const limit = j + 1 < lastClose ? Math.min(s.length, targetStart + MAX_MARKDOWN_LINK_TARGET_LEN) : 0;
        let k = targetStart + mark;
        let depth = 1;
        let closed = false;
        let firstClose = -1;
        while (k < limit) {
          const ch = s[k]!;
          if (ch === "\n" || ch === " " || ch === "\t") break;
          if (ch === "(") depth++;
          else if (ch === ")") {
            if (firstClose === -1 && k > targetStart) firstClose = k;
            depth--;
            if (depth === 0) {
              closed = k > targetStart;
              break;
            }
          }
          k++;
        }
        if (!closed && mark === 0 && firstClose !== -1) {
          // Unbalanced parentheses: the target ends at the first ")", so no label stays hidden in link syntax.
          k = firstClose;
          closed = true;
        }
        if (closed || mark > 0) {
          out += s.slice(i + 1, j);
          i = closed ? k + 1 : targetStart + mark;
          continue;
        }
      }
    }
    out += s[i]!;
    i++;
  }
  return out;
}

/** Strip Dual-Clean Markdown clutter (links, headings, Setext rules, raw Discord mentions/URLs) AFTER secret redaction. */
function stripDualCleanProse(raw: string): string {
  const redacted = redactSecretsPass(raw);
  return stripMarkdownLinks(
    redacted
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n"),
  )
    .replace(/<#\d{15,22}>/g, "Discord channel")
    .replace(DISCORD_CHANNEL_URL_INLINE_RE, (m) => {
      const trimmed = trimTrailingUrlPunct(m);
      return m.slice(trimmed.length);
    })
    // Also a single ` # ` inside a line: it (or the line break before it) can part a token word and its value.
    .replace(/(?:^|[\n ])#{1,6} /g, " ")
    .replace(/(?:^|[\n ])[-=]{3,}(?=$|[\n ])/g, " ")
    .replace(/\( ?\)/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ ([.,;:])/g, "$1")
    .trim();
}

function sanitizeCliLabel(raw: string | undefined, max: number, fallback: string): string {
  if (!raw) return fallback;
  const cleaned = neutralizeCliFlagPrefix(
    cleanSummary(stripDualCleanProse(redactSecretsPass(raw)), max).replace(/\s+/g, " ").trim(),
  );
  if (!cleaned || !hasVisibleText(cleaned) || PLACEHOLDER_LABEL_RE.test(cleaned)) return fallback;
  return cleaned;
}

function sanitizeUrlCandidate(raw: string | undefined, max = 400): string | undefined {
  // Check before control chars are dropped: they are word boundaries for the token rules.
  if (!raw || (/[\x00-\x1f\x7f-\x9f]/.test(raw) && /\[redacted/i.test(redactSecrets(raw)))) return undefined;
  const trimmed = raw.replace(/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, "").trim();
  if (!trimmed || !isValidHttpUrl(trimmed)) return undefined;
  const cleaned = cleanAction(trimmed, max + 2, "");
  if (!cleaned || /\[redacted/i.test(cleaned)) return undefined;
  if (cleaned.length > max) return undefined;
  return isValidHttpUrl(cleaned) ? cleaned : undefined;
}

function resolvePostedMessageUrl(
  sentMsg: unknown,
  guildId: string | undefined,
  channelId: string,
  reportsRoot?: string,
): string | undefined {
  if (!sentMsg || typeof sentMsg !== "object") return undefined;
  const rec = sentMsg as { url?: unknown; id?: unknown };
  if (typeof rec.url === "string") {
    const valid = sanitizeUrlCandidate(rec.url);
    if (valid && !validateOutboundUrl(valid, { reportsRoot })) return valid;
  }
  const guild = trimSnowflake(guildId);
  const chId = trimSnowflake(channelId);
  if (typeof rec.id === "string" && DISCORD_SNOWFLAKE_RE.test(rec.id.trim()) && guild && chId) {
    return sanitizeUrlCandidate(`https://discord.com/channels/${guild}/${chId}/${rec.id.trim()}`);
  }
  return undefined;
}

function resolveFinishedJobNtfyUrl(card: FinishedJobCardLike, opts: FormatFinishedJobNtfyOpts): string {
  const post = sanitizeUrlCandidate(opts.postUrl);
  if (post && !validateOutboundUrl(post, { reportsRoot: opts.reportsRoot })) return post;

  const guild = trimSnowflake(opts.guildId);
  const jobCh = trimSnowflake(opts.jobChannelId);
  if (guild && jobCh) {
    const jobUrl = sanitizeUrlCandidate(`https://discord.com/channels/${guild}/${jobCh}`);
    if (jobUrl) return jobUrl;
  }

  const fjCh = trimSnowflake(opts.finishedJobsChannelId);
  if (guild && fjCh) {
    const fjUrl = sanitizeUrlCandidate(`https://discord.com/channels/${guild}/${fjCh}`);
    if (fjUrl) return fjUrl;
  }
  if (card.src) {
    const srcNorm = normalizeLink(card.src, opts.dashboardUrl);
    if (srcNorm && DISCORD_CHANNEL_URL_RE.test(srcNorm) && !validateOutboundUrl(srcNorm, { reportsRoot: opts.reportsRoot })) {
      const safeSrc = sanitizeUrlCandidate(srcNorm);
      if (safeSrc) return safeSrc;
    }
  }

  const deliverables = extractDeliverableLinks(card, opts.dashboardUrl, { reportsRoot: opts.reportsRoot });
  for (const link of deliverables) {
    const safe = sanitizeUrlCandidate(link);
    if (safe) return safe;
  }

  const dash = sanitizeUrlCandidate(buildDashboardCardUrl(card.id, opts.dashboardUrl));
  return dash ?? FINISHED_JOB_NTFY_ACTION_FALLBACK;
}

/**
 * Format a Dual-Clean Markdown ntfy completion notification for a newly-finished card
 * (owner 2026-12-21, card ntfy-on-job-finish): title, stack, concise sanitized result
 * preview, and a clickable Discord/deliverable link.
 */
export function formatFinishedJobNtfy(card: FinishedJobCardLike, opts: FormatFinishedJobNtfyOpts = {}): FinishedJobNtfyPayload {
  const rawTitle = card.t?.trim() || card.id;
  const titleCand = neutralizeCliFlagPrefix(
    cleanSummary(stripDualCleanProse(redactSecretsPass(rawTitle)), Infinity, redactSecretsPass).replace(/\s+/g, " ").trim(),
  );
  const idCand = neutralizeCliFlagPrefix(cleanSummary(card.id, 80).replace(/\s+/g, " ").trim());
  const safeTitle =
    (hasVisibleText(titleCand) ? titleCand : "") ||
    (hasVisibleText(idCand) ? idCand : "") ||
    "Job finished";

  const rawStack = opts.stackName?.trim() || card.stack?.trim() || card.area?.trim() || "";
  const cleanStack = rawStack ? sanitizeCliLabel(rawStack, 40, "") : "";
  const tab = cleanStack || "Finished jobs";

  // Redact secrets BEFORE cleanReceiptSummary collapses newlines so line-anchored rules (e.g. truncated PEM tails
  // and line-bounded secret assignments) match accurately without leaking or swallowing subsequent lines.
  const rawSummary = extractRawFinishedSummary(card);
  // Redact BEFORE the metadata cut, on the lines as they are: line-bounded rules (truncated PEM tails, assignments) need
  // the newlines, and the redaction rules leave every metadata label in place.
  const cleanedSummary = rawSummary ? cleanReceiptSummary(redactSecretsPass(rawSummary)) : "";
  const strippedSummary = cleanedSummary ? stripDualCleanProse(cleanedSummary) : "";
  const previewCand = strippedSummary ? cleanSummary(strippedSummary, Infinity, redactSecretsPass).replace(/\s+/g, " ").trim() : "";
  let safePreview = hasVisibleText(previewCand) ? previewCand : "";
  if (!safePreview) {
    const safeDeliverables = extractDeliverableLinks(card, opts.dashboardUrl, { reportsRoot: opts.reportsRoot })
      .map((link) => sanitizeUrlCandidate(link))
      .filter((link): link is string => Boolean(link));
    if (safeDeliverables.length > 0) {
      const kind = classifyLink(safeDeliverables[0]!);
      safePreview =
        kind === "report"
          ? "Report ready in Discord"
          : kind === "pr"
            ? "PR linked in Discord"
            : "Deliverable linked in Discord";
    }
  }

  const bullets: string[] = [];
  if (cleanStack) {
    const emoji = opts.stackEmoji?.trim();
    bullets.push(`- Stack: ${emoji ? `${emoji} ` : ""}${cleanStack}`);
  }
  if (safePreview) {
    bullets.push(`- Result: ${safePreview}`);
  } else {
    bullets.push(`- Card: ${(hasVisibleText(idCand) ? idCand : "") || "done"}`);
  }

  // Cut after the last redaction: a rule can need the closing quote at the end of a long title or result.
  const safeLines = cleanSummary(`${safeTitle}\n\n${bullets.join("\n")}`, Infinity)
    .split("\n")
    .map((line, i) => (i === 0 ? truncateAtWord(line, 160) : line.startsWith("- Result: ") ? truncateAtWord(line, 370) : line));
  const summaryCand = neutralizeCliFlagPrefix(truncateAtWord(safeLines.join("\n"), 600));
  const summary = hasVisibleText(summaryCand) ? summaryCand : "Job finished";
  const actionUrl = resolveFinishedJobNtfyUrl(card, opts);
  const actionCand = neutralizeCliFlagPrefix(cleanAction(actionUrl, 400, FINISHED_JOB_NTFY_ACTION_FALLBACK));
  const action = hasVisibleText(actionCand) ? actionCand : FINISHED_JOB_NTFY_ACTION_FALLBACK;

  return {
    cardId: card.id,
    workspace: "Chief",
    tab,
    summary,
    action,
  };
}

/**
 * Dispatch one finished-job ntfy push via `OMP_NOTIFY_TRANSPORT=ntfy ~/.local/bin/omp-notify --kind completion`.
 * Non-fatal, non-blocking, and bounded-timeout so an ntfy outage never hangs or blocks Discord posting.
 */
export function sendFinishedJobNtfy(payload: FinishedJobNtfyPayload, opts: SendFinishedJobNtfyOpts = {}): boolean {
  // Tests never reach the real host notifier unless an explicit runner or temp binary is injected.
  if (process.env.NODE_ENV === "test" && !opts.run && !opts.bin) return false;
  try {
    // Enforce omp-notify FIELD_LIMITS & flag safety at the CLI boundary even for direct callers.
    const workspace = sanitizeCliLabel(payload.workspace, 80, "Chief");
    const tab = sanitizeCliLabel(payload.tab, 80, "Finished jobs");
    const summaryCand = neutralizeCliFlagPrefix(cleanSummary(stripDualCleanProse(redactSecretsPass(payload.summary)), 1200));
    const summary = hasVisibleText(summaryCand) ? summaryCand : "Job finished";
    // Preserve LF until after cleanAction -> redactSecrets so line-anchored PEM tails redact before collapsing.
    // Redact first: the control chars dropped below are word boundaries for the token rules.
    const normalizedAction = redactSecrets(payload.action)
      .replace(/[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, "")
      .replace(/(?!\n)[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
      .trim();
    let action: string;
    if (/^https?:\/\//i.test(normalizedAction) && !normalizedAction.includes("\n")) {
      const candidate = sanitizeUrlCandidate(normalizedAction, 400);
      action = candidate && !validateOutboundUrl(candidate, { reportsRoot: opts.reportsRoot }) ? candidate : FINISHED_JOB_NTFY_ACTION_FALLBACK;
    } else if (DANGEROUS_URI_SCHEME_RE.test(normalizedAction) && !normalizedAction.includes("\n")) {
      action = FINISHED_JOB_NTFY_ACTION_FALLBACK;
    } else {
      const cleanedAction = cleanAction(normalizedAction, 400, FINISHED_JOB_NTFY_ACTION_FALLBACK)
        .replace(/\n+/g, " ")
        .replace(/[ \t]+/g, " ")
        .trim();
      const safeAction = neutralizeCliFlagPrefix(cleanedAction);
      action =
        /\[redacted/i.test(cleanedAction) || !hasVisibleText(safeAction) || DANGEROUS_URI_SCHEME_RE.test(safeAction)
          ? FINISHED_JOB_NTFY_ACTION_FALLBACK
          : safeAction;
    }
    const args = [
      "--kind",
      "completion",
      "--workspace",
      workspace,
      "--tab",
      tab,
      "--summary",
      summary,
      "--action",
      action,
    ];
    const bin = opts.bin ?? (process.env.OMP_NOTIFY?.trim() || join(process.env.HOME ?? "", ".local", "bin", "omp-notify"));
    const timeoutMs = finiteTimeout(opts.timeoutMs, 100, DEFAULT_FINISHED_JOB_NTFY_TIMEOUT_MS);
    const env: NodeJS.ProcessEnv = { ...process.env, OMP_NOTIFY_TRANSPORT: "ntfy" };

    if (!opts.run && !existsSync(bin)) {
      opts.log?.(`finished jobs ntfy ${payload.cardId}: ${bin} missing`);
      return false;
    }
    const run =
      opts.run ??
      ((b, a, e, ms) => {
        // Spawn detached on POSIX so bounded timeout terminates the whole process group (dispatcher -> notify.mjs).
        const useProcessGroup = process.platform !== "win32";
        const child = spawn(b, a, { env: e, stdio: ["ignore", "pipe", "pipe"], detached: useProcessGroup });
        let out = "";
        let timedOut = false;
        let settled = false;
        let killTimer: NodeJS.Timeout | undefined;
        const appendOut = (chunk: Buffer | string) => {
          if (out.length < 512) out += String(chunk).slice(0, 512 - out.length);
        };
        child.stdout?.on("data", appendOut);
        child.stderr?.on("data", appendOut);

        const killTree = (sig: NodeJS.Signals) => {
          if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
            try {
              process.kill(-child.pid, sig);
              return;
            } catch {}
          }
          try {
            child.kill(sig);
          } catch {}
        };

        const settle = (): boolean => {
          if (settled) return false;
          settled = true;
          clearTimeout(timer);
          clearTimeout(killTimer);
          return true;
        };

        const graceMs = Math.min(FINISHED_JOB_NTFY_KILL_GRACE_MS, Math.max(100, ms));
        const timer: NodeJS.Timeout = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          killTree("SIGTERM");
          killTimer = setTimeout(() => {
            if (settled) return;
            killTree("SIGKILL");
          }, graceMs);
          killTimer.unref?.();
        }, ms);
        timer.unref?.();

        child.on("close", (code, signal) => {
          if (!settle()) return;
          const detail = cleanSummary(out, 160).replace(/\s+/g, " ").trim();
          if (timedOut) {
            opts.log?.(`finished jobs ntfy ${payload.cardId}: timed out after ${ms}ms${detail ? ` (${detail})` : ""}`);
          } else if (code !== 0) {
            opts.log?.(`finished jobs ntfy ${payload.cardId}: exit ${code ?? signal ?? "unknown"}${detail ? ` ${detail}` : ""}`);
          } else {
            opts.log?.(`finished jobs ntfy ${payload.cardId}: sent${detail ? ` ${detail}` : ""}`);
          }
        });
        child.on("error", (err) => {
          if (!settle()) return;
          opts.log?.(`finished jobs ntfy ${payload.cardId}: ${errMsg(err)}`);
        });
      });
    run(bin, args, env, timeoutMs);
    return true;
  } catch (err) {
    opts.log?.(`finished jobs ntfy ${payload.cardId}: ${errMsg(err)}`);
    return false;
  }
}

async function dispatchFinishedJobNtfySafe(
  payload: FinishedJobNtfyPayload,
  notify: (payload: FinishedJobNtfyPayload) => void | Promise<void>,
  timeoutMs: number,
  log?: (msg: string) => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const res = notify(payload);
    if (res && typeof (res as Promise<void>).then === "function") {
      const boundMs = finiteTimeout(timeoutMs, 50, DEFAULT_FINISHED_JOB_NTFY_TIMEOUT_MS);
      let timedOut = false;
      const promise = Promise.resolve(res).catch((err) => {
        if (!timedOut) throw err;
        log?.(`finished jobs ntfy ${payload.cardId}: late error after timeout: ${errMsg(err)}`);
      });
      const { promise: timeoutPromise, resolve: resolveTimeout } = Promise.withResolvers<void>();
      timer = setTimeout(() => {
        timedOut = true;
        log?.(`finished jobs ntfy ${payload.cardId}: dispatch timed out after ${boundMs}ms`);
        resolveTimeout();
      }, boundMs);
      timer.unref?.();
      await Promise.race([promise, timeoutPromise]);
    }
  } catch (err) {
    log?.(`finished jobs ntfy ${payload.cardId}: ${errMsg(err)}`);
  } finally {
    clearTimeout(timer);
  }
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
  guildId?: string;
  dashboardUrl?: string;
  reportsRoot?: string;
  quietFlags?: number;
  onPosted?: (channelId: string) => void;
  notifyFinishedJob?: (payload: FinishedJobNtfyPayload) => void | Promise<void>;
  ntfyTimeoutMs?: number;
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
        if (this.#reported.has(card.id)) continue;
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
        let sentMsg: unknown;
        try {
          // Card discord-report-image-inline: tailnet image links do not render in Discord; upload the files.
          const imgs = reportImageFiles(content, deps.reportsRoot ? { root: deps.reportsRoot } : {});
          sentMsg = await ch.send({
            content,
            ...(imgs.length ? { files: imgs.map((f) => ({ attachment: f.path, name: f.name })) } : {}),
            ...(deps.quietFlags !== undefined ? { flags: deps.quietFlags } : {}),
            allowedMentions: { parse: [] },
          });
          this.#reported.set(card.id, now);
          this.#save();
          posted++;
        } catch (e) {
          deps.log?.(`finished jobs: post failed for ${card.id}: ${(e as Error).message}`);
          continue;
        }
        try {
          deps.onPosted?.(ch.id);
        } catch (e) {
          deps.log?.(`finished jobs: onPosted failed for ${card.id}: ${errMsg(e)}`);
        }
        // Owner 2026-12-21 (card ntfy-on-job-finish): send one deduplicated, non-fatal, bounded-timeout ntfy push per newly-finished card.
        try {
          const postUrl = resolvePostedMessageUrl(sentMsg, deps.guildId, ch.id, deps.reportsRoot);
          const ntfyPayload = formatFinishedJobNtfy(card, {
            postUrl,
            finishedJobsChannelId: ch.id,
            jobChannelId,
            guildId: deps.guildId,
            stackEmoji: stack?.emoji,
            stackName: stack?.name ?? card.stack,
            dashboardUrl: deps.dashboardUrl,
            reportsRoot: deps.reportsRoot,
          });
          await dispatchFinishedJobNtfySafe(
            ntfyPayload,
            deps.notifyFinishedJob ?? ((p) => { sendFinishedJobNtfy(p, { log: deps.log, timeoutMs: deps.ntfyTimeoutMs, reportsRoot: deps.reportsRoot }); }),
            deps.ntfyTimeoutMs ?? DEFAULT_FINISHED_JOB_NTFY_TIMEOUT_MS,
            deps.log,
          );
        } catch (e) {
          deps.log?.(`finished jobs ntfy ${card.id}: ${errMsg(e)}`);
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
