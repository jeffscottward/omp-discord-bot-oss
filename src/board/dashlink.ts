import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DASHBOARD_BASE_URL, FM_DIR } from "../config.ts";
import { channelMention } from "../format/mention.ts";
/**
 * FIRSTMATE dashboard link under each reply (owner 2026-10-18).
 * Contract: kit/dashboard/deeplink-contract.md (installed into the dashboard folder).
 * - The reply names a card (a dashboard `?item=<id>` link or a `⚓ item:<id>` token): link to the first one.
 * - Otherwise: the newest card this run changed (`fm` records `by: run:<OMP_GATE_RUN>` in `hist`; fm-autoclear
 *   edits carry `by: autoclear` and are not counted). The dashboard ignores `?since=` (owner 2026-10-19).
 * - No run start (notices outside a run): the plain dashboard link.
 */
/** From config.json `dashboardUrl`; empty turns the reply link off. */
export const DASHBOARD_URL = DASHBOARD_BASE_URL;

const ID = "[A-Za-z0-9][A-Za-z0-9._-]*";
// A dashboard URL with an item parameter, e.g. …/reports/firstmate/?tab=all&item=foo or …/firstmate?item=foo.
const ITEM_LINK = new RegExp(`/reports/(?:firstmate|chief)/?\\?(?:[^\\s<>)\\]#]*&)?item=(${ID})`, "g");
const ITEM_TOKEN = new RegExp(`⚓\\s*item:\\s*\`?(${ID})`, "gu");
const REPORT_TOKEN = /⚓\s*report:\s*`?([\w./-]+?)`?(?=\s|$)/u;
/**
 * Match fenced code blocks and inline code spans to preserve them verbatim, while stripping whole-line
 * and inline unquoted `⚓ item:<id>[,<id>...]` / `⚓ report:<path>` hint tokens.
 */
const TOKEN_VAL = "/?[A-Za-z0-9](?:[\\w./-]*[A-Za-z0-9/])?";
const TOKEN_BODY = `(?:\`[\\w./,-]+\`|${TOKEN_VAL}(?:,${TOKEN_VAL})*)`;
const CODE_OR_TOKEN = new RegExp(
  [
    "(```[\\s\\S]*?```)",
    "(`[^`\\n]+`)",
    `(^[ \\t]*⚓\\s*(?:item|report):\\s*${TOKEN_BODY}[ \\t]*$)`,
    `(^[ \\t]*⚓\\s*(?:item|report):\\s*${TOKEN_BODY}[ \\t]+)`,
    `([ \\t]*⚓\\s*(?:item|report):\\s*${TOKEN_BODY})`,
  ].join("|"),
  "gmu",
);
const MD_LINK = /\[[^\]\n]+\]\(<?([^\s<>)\]]+)>?\)/g;

/** Remove hint tokens from the visible reply text (owner 2026-10-18: they showed as plain text). */
export function stripTokens(text: string): string {
  return text
    .replace(CODE_OR_TOKEN, (match, fence?: string, code?: string) => (fence || code ? match : ""))
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** True when `text` already contains a clickable Markdown link to the card's dashboard URL. */
export function hasMarkdownItemLink(text: string, id: string): boolean {
  if (!id) return false;
  MD_LINK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MD_LINK.exec(text)) !== null) {
    const rawUrl = m[1];
    if (!rawUrl || !/\/reports\/(?:firstmate|chief)\/?\?/.test(rawUrl)) continue;
    try {
      const u = new URL(rawUrl, "https://local.invalid");
      if (u.searchParams.get("item") === id) return true;
    } catch {
      // ignore malformed URL
    }
  }
  return false;
}

/** True when `text` already contains a clickable Markdown link to the report's dashboard URL. */
export function hasMarkdownReportLink(text: string, rep: string): boolean {
  if (!rep) return false;
  MD_LINK.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MD_LINK.exec(text)) !== null) {
    const rawUrl = m[1];
    if (!rawUrl || !/\/reports\/(?:firstmate|chief)\/?\?/.test(rawUrl)) continue;
    try {
      const u = new URL(rawUrl, "https://local.invalid");
      const got = u.searchParams.get("report")?.replace(/^\/?reports\//, "");
      if (got === rep) return true;
    } catch {
      // ignore malformed URL
    }
  }
  return false;
}

/** Report path named by a `⚓ report:<path>` token (relative to /reports/), if any. */
export function reportPath(text: string): string | undefined {
  return text.match(REPORT_TOKEN)?.[1]?.replace(/^\/?reports\//, "");
}

/** All unique card ids the reply text names, ordered by first appearance in the text. */
export function allItemIds(text: string): string[] {
  const hits: { at: number; id: string }[] = [];
  for (const re of [ITEM_LINK, ITEM_TOKEN]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const id = m[1]?.replace(/[._-]+$/, "");
      if (id) hits.push({ at: m.index, id });
    }
  }
  hits.sort((a, b) => a.at - b.at);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    out.push(h.id);
  }
  return out;
}

/** First card id the reply text names, by position in the text; undefined when there is none. */
export function firstItemId(text: string): string | undefined {
  return allItemIds(text)[0];
}

/** Primary card id for a reply: first named item id, else newest card changed in this run (unless a report token is named). */
export function resolvedCardId(text: string, runStartMs?: number, runId?: string, file = ITEMS_FILE): string | undefined {
  const named = firstItemId(text);
  if (named) return named;
  if (reportPath(text)) return undefined;
  return changedCards(runStartMs, runId, file)[0];
}

/** True when `text` already contains a clickable Discord mention or channel URL for `channelId`. */
export function hasChannelLink(text: string, channelId: string): boolean {
  const id = channelId.trim();
  if (!id) return false;
  if (text.includes("<#" + id + ">")) return true;
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`discord(?:app)?\\.com\\/channels\\/\\d+\\/${esc}(?![/\\d])`).test(text);
}

/** Clickable job Discord channel link (`💬 <#id>` via channelMention, or channel URL fallback when guildId is known). */
export function formatJobChannelLink(channelId: string, guildId?: string): string {
  const id = channelId.trim();
  if (!id) return "";
  const mention = channelMention(id, "");
  if (mention) return `💬 ${mention}`;
  const g = (guildId ?? "").trim();
  if (/^\d+$/.test(id) && /^\d+$/.test(g)) {
    return `💬 [Job channel ↗](<https://discord.com/channels/${g}/${id}>)`;
  }
  return "";
}

export interface DashboardLineOptions {
  /** Live Discord channel id for the referenced card's running job (never the target channel itself). */
  jobChannelId?: string;
  /** Discord guild id, used only for URL fallback when channelMention cannot confirm the channel id. */
  guildId?: string;
}

/**
 * Card link-audit-followups: the dashboard ignores `?since=` (owner 2026-10-19), so a run's "cards changed" link
 * opened the plain page. Instead read the tracker: card ids this run changed (`hist[].by === run:<id>`, else any
 * non-autoclear write after the run start), newest first.
 */
export function changedCards(runStartMs?: number, runId?: string, file = ITEMS_FILE): string[] {
  if (runStartMs === undefined || !Number.isFinite(runStartMs) || runStartMs <= 0) return [];
  const by = runId && /^[0-9a-f]{6,32}$/.test(runId) ? `run:${runId}` : undefined;
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { items?: { id?: string; hist?: { by?: string; cts?: number }[] }[] };
    const hits: [string, number][] = [];
    for (const i of doc.items ?? []) {
      if (!i.id || !Array.isArray(i.hist)) continue;
      const ts = i.hist.filter((w) => w && +(w.cts ?? 0) > runStartMs && (by ? w.by === by : w.by !== "autoclear")).map((w) => +(w.cts ?? 0));
      if (ts.length) hits.push([i.id, Math.max(...ts)]);
    }
    return hits.sort((a, b) => b[1] - a[1]).map((h) => h[0]);
  } catch {
    return [];
  }
}

export function dashboardUrl(text: string, runStartMs?: number, runId?: string, file = ITEMS_FILE): string {
  const id = firstItemId(text);
  // `#<id>` also opens the card on today's page (app.js jumps to the hash on load) until it reads ?item=.
  if (id) return `${DASHBOARD_URL}?item=${encodeURIComponent(id)}`;
  const rep = reportPath(text);
  if (rep) return `${DASHBOARD_URL}?tab=reports&report=${encodeURIComponent(rep)}`;
  const changed = changedCards(runStartMs, runId, file)[0];
  if (changed) return `${DASHBOARD_URL}?item=${encodeURIComponent(changed)}`;
  return DASHBOARD_URL;
}

const ITEMS_FILE = process.env.OMP_FM_ITEMS ?? join(FM_DIR, "items.json");

/** Card title for an id from the tracker file; undefined when the file or card is missing. */
export function cardTitle(id: string, file = ITEMS_FILE): string | undefined {
  try {
    const doc = JSON.parse(readFileSync(file, "utf8")) as { items?: { id?: string; t?: string }[] };
    return doc.items?.find((i) => i.id === id)?.t;
  } catch {
    return undefined;
  }
}

/**
 * The Markdown line posted right above the spoken audio (or at the end without audio).
 * Owner 2026-10-19: main.ts adds one spacer line after it only above the audio player (tap safety).
 * Owner 2026-12-01 (msg 1450000001249902592): concise Card link (no full truncated title dump); omit if already linked.
 */
/**
 * Idempotently enrich an already-posted start message with the job's clickable Discord channel link
 * (used when the mirrored job channel appears shortly after the start reply was sent).
 * Returns null when the link is already present, cannot be formatted, or would exceed Discord's length limit.
 */
export function appendJobChannelLinkToContent(
  content: string,
  jobChannelId: string,
  guildId?: string,
  max = 2000,
): string | null {
  if (hasChannelLink(content, jobChannelId)) return null;
  const chLink = formatJobChannelLink(jobChannelId, guildId);
  if (!chLink) return null;
  const spacer = content.endsWith("\n\u200b") ? "\n\u200b" : "";
  const core = spacer ? content.slice(0, -spacer.length) : content;
  const lines = core.split("\n");
  let anchorIdx = -1;
  let hasTailBullet = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    if (/^- (?:🧠|🧩|⚓|⚡) /u.test(l)) {
      hasTailBullet = true;
      if (l.startsWith("- ⚓ ")) {
        anchorIdx = i;
        break;
      }
      continue;
    }
    break;
  }
  let next: string;
  if (anchorIdx >= 0) {
    lines[anchorIdx] = `${lines[anchorIdx]} · ${chLink}`;
    next = lines.join("\n") + spacer;
  } else if (hasTailBullet) {
    next = `${core}\n- ⚓ ${chLink}${spacer}`;
  } else {
    const trimmed = core.replace(/\s+$/, "");
    next = trimmed ? `${trimmed}\n\n- ⚓ ${chLink}${spacer}` : `- ⚓ ${chLink}${spacer}`;
  }
  return next.length <= max ? next : null;
}

export function dashboardLine(
  text: string,
  runStartMs?: number,
  runId?: string,
  file = ITEMS_FILE,
  opts?: DashboardLineOptions,
): string {
  const jobLink =
    opts?.jobChannelId && !hasChannelLink(text, opts.jobChannelId)
      ? formatJobChannelLink(opts.jobChannelId, opts.guildId)
      : "";
  let cardPart = "";
  if (DASHBOARD_URL) {
    const url = dashboardUrl(text, runStartMs, runId, file);
    const named = firstItemId(text);
    const rep = named ? undefined : reportPath(text);
    const changed = named || rep ? [] : changedCards(runStartMs, runId, file);
    const id = named ?? changed[0];
    const dupCard = Boolean(id && hasMarkdownItemLink(text, id));
    const dupRep = Boolean(rep && hasMarkdownReportLink(text, rep));
    if (!dupCard && !dupRep) {
      // Owner 2026-10-21: short labels with the ↗ arrow (same style as Discord message links), no "Open …" wording.
      const more = changed.length > 1 ? ` (1 of ${changed.length})` : "";
      const raw = named ? "Card" : id ? `Card changed${more}` : rep ? `Report: ${rep}` : "Chief dashboard";
      const label = raw.replace(/[^\p{L}\p{N} :.,+&'()/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 90);
      cardPart = `⚓ [${label} ↗](<${url}>)`;
    }
  }
  if (cardPart && jobLink) return `${cardPart} · ${jobLink}`;
  if (jobLink) return `⚓ ${jobLink}`;
  return cardPart;
}
