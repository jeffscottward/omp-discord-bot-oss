/**
 * One row format for every master-queue section (owner 2026-11-26, card mq-unified-rows; model: the Blockers rows of
 * card mq-blockers-compact).
 * - Top line: state emoji(s), title cut so ` · time · Card` stays on one line at iPhone width (375 px). The title
 *   budget is the row width minus the width of everything else on the line; an emoji counts 2 cells, so a row with
 *   more emojis (Running) gets a shorter title.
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
  /** URL the title opens. */
  link?: string;
  /** Time chip (age, clock time); "" = none. */
  when: string;
  /** Dashboard card page; adds ` · [Card](…)`. */
  cardUrl?: string;
  /** Rank number formatted as fixed-width monospace prefix (e.g. "` 1.` "). */
  n?: number;
  /** Sub-bullets, each led by an emoji. Empty strings are dropped. */
  bullets?: string[];
};

/** Discord message or channel URL: the only link a row name may carry (owner 2026-11-26, msg 100000000000000207). */
export const DISCORD_URL = /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\//;

/** Fixed-width monospace rank prefix so main-item emojis align vertically across 1–99 in Discord's proportional font. */
export function rankPrefix(n?: number): string {
  return n !== undefined ? `\`${String(n).padStart(2, " ")}.\` ` : "";
}

/** Title budget for one row: width left after icon, rank, time and the Card suffix. */
export function titleBudget(r: Pick<ItemRow, "icon" | "when" | "cardUrl" | "n" | "link">): number {
  const cardSuffix = r.cardUrl ? " · Card" : "";
  const rest = `${rankPrefix(r.n)}${r.icon} ${r.when ? ` · ${r.when}` : ""}${cardSuffix}`;
  return Math.max(TITLE_MIN, ROW_WIDTH - visWidth(rest));
}

/** The top line only (tests measure it). */
export function topLine(r: ItemRow): string {
  // Link rule (card mq-unified-rows): the name links a Discord message/channel when one exists, else the card's
  // dashboard page so every title is clickable (owner 2026-12-01, card mq-title-card-link-fallback).
  // Standing rule (owner 2026-11-07 card mq-card-link-all; reaffirmed 2026-12-01 msg 100000000000000208, card
  // mq-blocked-missing-card-links): every row with a card ALWAYS ends its title line with ` · [Card](<…>)` so
  // the Card link is always visible regardless of whether the title links Discord or the card page.
  const discordLink = r.link && DISCORD_URL.test(r.link) ? r.link : undefined;
  const link = discordLink ?? r.cardUrl;
  const short = cutTitle(r.title, titleBudget(r));
  const title = link ? `[${short}](<${link}>)` : short;
  const cardSuffix = r.cardUrl ? ` · [Card](<${r.cardUrl}>)` : "";
  return `${rankPrefix(r.n)}${r.icon} ${title}${r.when ? ` · ${r.when}` : ""}${cardSuffix}`;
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
