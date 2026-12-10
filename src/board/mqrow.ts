/**
 * One row format for every master-queue section (owner 2026-11-26, card mq-unified-rows; model: the Blockers rows of
 * card mq-blockers-compact).
 * - Top line: state emoji(s), title cut so ` · time · Chat` stays on one line at iPhone width (375 px). The title
 *   budget is the row width minus the width of everything else on the line; an emoji counts 2 cells, so a row with
 *   more emojis (Running) gets a shorter title.
 * - Uniform links (owner 2026-12-09, card mq-links-uniform-and-stats-audit): the title ALWAYS links to the dashboard
 *   card (`cardUrl`) when a card exists (plain text for cardless items); any Discord message/channel link renders
 *   uniformly as a secondary ` · [Chat](<discord url>)` suffix on the top line.
 * - Sub-bullets: links (or short emoji-led notes), each with a leading emoji. No Status line: the top-line emoji is
 *   the state. Each bullet is its own indented line (card mq-blocks-trace-stacked).
 */

/** Cells of one 375 px Discord phone line (plain text ≈ 1 cell, emoji ≈ 2). Blocker rows (title 20) fit at this width. */
export const ROW_WIDTH = 38;
/** A title is never cut below this many characters, even on a crowded row. */
export const TITLE_MIN = 8;
export const INDENT = "\u2003\u2003↳ ";
const GEAR_TOKEN = "\u2060GEAR\u2060";
const PICT = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const SEG = new Intl.Segmenter("en", { granularity: "grapheme" });

/** Visible width in cells of Discord markdown: masked links count only their label; emoji count 2; mentions ~ name. */
export function visWidth(s: string): number {
  const t = s
    .replaceAll(GEAR_TOKEN, "⚙️")
    .replace(/<a?:\w+:\d+>/g, "⚙️") // Discord custom emoji (animated gear, maker logos) show as one emoji
    .replace(/\[([^\]]*)\]\(<?[^)>]*>?\)/g, "$1")
    .replace(/<#\d+>/g, "#channel-name")
    .replace(/<t:\d+:[a-zA-Z]>/g, "12:00 PM")
    .replace(/\*\*|`/g, "")
    .replace(/[\u2060\uFE0F\u200D]/g, "");
  let w = 0;
  for (const { segment } of SEG.segment(t)) w += cellsOf(segment);
  return w;
}

/** Cells of one grapheme: emoji, em space and wide (CJK) characters take 2. */
function cellsOf(g: string): number {
  return g === "\u2003" || PICT.test(g) || /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/u.test(g) ? 2 : 1;
}

/** Cut a title to at most `max` cells (whole graphemes), ending with "…" when cut. */
export function cutTitle(label: string, max: number): string {
  const segs = [...SEG.segment(label)].map((x) => x.segment);
  if (segs.reduce((n, g) => n + cellsOf(g), 0) <= max) return label;
  let out = "";
  let w = 0;
  for (const g of segs) {
    if (w + cellsOf(g) > max - 1) break;
    out += g;
    w += cellsOf(g);
  }
  return `${out.trimEnd() || segs[0]}…`;
}

export type ItemRow = {
  /** State emoji(s); a running row has several (gear, host, maker, …). */
  icon: string;
  /** Title text (not yet cut, no markdown). */
  title: string;
  /** Optional Discord message/channel URL (shown as ` · [Chat](…)`), or non-Discord secondary URL (shown as `↗️ [Open](…)`). */
  link?: string;
  /** Time chip (age, clock time); "" = none. */
  when: string;
  /** Dashboard card page; the item title always links here when present. */
  cardUrl?: string;
  n?: number;
  /** Sub-bullets, each led by an emoji. Empty strings are dropped. */
  bullets?: string[];
};

/** Discord message or channel URL: shown uniformly as the secondary ` · [Chat](…)` link on the top line. */
export const DISCORD_URL = /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\//;

/** Fixed-width monospace rank prefix so main-item emojis align vertically across 1–99 in Discord's proportional font. */
export function rankPrefix(n?: number): string {
  return n !== undefined ? `\`${String(n).padStart(2, " ")}.\` ` : "";
}

/** Title budget for one row: width left after icon, rank, time and optional Chat suffix. */
export function titleBudget(r: Pick<ItemRow, "icon" | "when" | "cardUrl" | "n" | "link">): number {
  const chatSuffix = r.link && DISCORD_URL.test(r.link) ? " · Chat" : "";
  const rest = `${rankPrefix(r.n)}${r.icon} ${r.when ? ` · ${r.when}` : ""}${chatSuffix}`;
  return Math.max(TITLE_MIN, ROW_WIDTH - visWidth(rest));
}

/** The top line only (tests measure it). */
export function topLine(r: ItemRow): string {
  // Uniform link rule (owner 2026-12-09, card mq-links-uniform-and-stats-audit,
  // https://discord.com/channels/1450000000008388608/1450000000025165824/1450000001396703232):
  // - Every collapsible section uses the exact same link contract: the item title ALWAYS links to its dashboard card
  //   (`r.cardUrl`) when a card exists (plain text for cardless rows so a title never switches target).
  // - Any Discord message/channel link (`r.link` matching DISCORD_URL) sits consistently as ` · [Chat](<…>)` on line 1.
  const discordLink = r.link && DISCORD_URL.test(r.link) ? r.link : undefined;
  const short = cutTitle(r.title, titleBudget(r));
  const title = r.cardUrl ? `[${short}](<${r.cardUrl}>)` : short;
  const chatSuffix = discordLink ? ` · [Chat](<${discordLink}>)` : "";
  return `${rankPrefix(r.n)}${r.icon} ${title}${r.when ? ` · ${r.when}` : ""}${chatSuffix}`;
}

/** Full row: top line, then the bullets, one indented line each. */
export function itemRow(r: ItemRow): string {
  // A non-Discord name link (CI run, running-jobs page) that is not the card page moves to its own bullet.
  const other = r.link && !DISCORD_URL.test(r.link) && r.link !== r.cardUrl && !(r.cardUrl && /[?&]item=/.test(r.link)) ? `↗️ [Open](<${r.link}>)` : "";
  const bullets = [...(r.bullets ?? []), other].map((b) => b.trim()).filter(Boolean);
  if (!bullets.length) return topLine(r);
  // Owner 2026-11-26 (card mq-blocks-trace-stacked): sub-items are a vertical list, one per line, never joined.
  return [topLine(r), ...bullets.map((x) => INDENT + x)].join("\n");
}
