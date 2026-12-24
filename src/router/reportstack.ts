/**
 * Card fm-reply-to-report-stack-route (owner 2026-12-24): which stack a bot report in FIRSTMATE belongs to, so an owner
 * reply to it goes to that stack and does not wait in the FIRSTMATE queue. Two steps:
 * - `reportStack` when the report is posted (/post): the poster's `stack`, else its card's stack, else the word "vertex".
 * - `replyReportStack` when the owner replies to a bot message that has no record: its title (word "vertex" only).
 *   Notices of the bot name cards ("vertex-perf") and stacks in running text, so the body does not count there.
 * Answers of FIRSTMATE and ask menus are never reports: replies to them stay with FIRSTMATE. Pure.
 */
import { sweepKind } from "../channels/declutter.ts";
import { systemNoteKind } from "../channels/fmsystem.ts";
import { type CardRouteInfo, GENERAL, matchCardRule, namesVertex, type RouterConfig } from "./router.ts";

export interface ReportPost {
  text: string;
  /** `stack` of the /post body. "firstmate" = no stack, also when the text says "vertex". An unknown name is ignored. */
  stack?: string;
  /** Tracker card of the poster. */
  card?: string;
  /** Rig pane of the poster: names its open card when `card` is missing. */
  pane?: string;
  /** The poster wrote an ask block: only a named `stack` tags its text (a reply may answer the menu). */
  ask?: boolean;
  /** The post is a Discord reply (`replyTo`), so an answer: only a named `stack` tags it. */
  answer?: boolean;
  /** The bot found a question in the post (src/ask/askgate.ts): a "yes" to it belongs to the asker, so neither the card nor the word in the body counts: only a named `stack` or the title. */
  question?: boolean;
}

/** The message the owner replied to. */
export interface ReplyTarget {
  id: string;
  content: string;
  /** Written by this bot. */
  fromBot: boolean;
  /** A known answer: a Discord reply itself, a tracked quick answer or a light reply. */
  answer: boolean;
  /** Part of an ask menu (open or closed). */
  menu: boolean;
  /** Buttons that do something (menu, Approve, Reverse, Retry); 🔊 and links do not count. */
  liveButtons: boolean;
}

/** Bot lines that are no report: ask pointers and picks, boards, alerts, run and pause notices, decisions, mixed to-do lists. */
const NOT_REPORT = [
  /^(?:❓ Open question in|⏳|✅ (?:Answered|Closed)(?: in |:)|✅ Recorded as |↩️ )/u,
  /^(?:━|🔔 |🤖 |🔐 |🎙️ |📱 |▶️ |⏸️ |🔁 |⚙️? |<a?:\w+:\d+> )/u,
  /^(?:⏱️ The run hit|❌ \*\*Run failed)/u,
  /^📋 \*\*Daily to-do check\*\*/u,
];

function isReportText(content: string): boolean {
  const t = content.replace(/^[\u200b\s]+/u, "");
  if (!t || t.startsWith("\u2063") || systemNoteKind(t)) return false;
  if (sweepKind({ id: "", authorId: "", content: t, createdMs: 0, components: 0, interaction: null })) return false;
  return !NOT_REPORT.some((re) => re.test(t));
}

/** The owner rule "word vertex" for bot text: a link that has the word in its address does not count. */
const saysVertex = (text: string, cfg: RouterConfig): boolean => namesVertex(text.replace(/https?:\/\/[^\s)>]+/g, " "), cfg.stacks);

/** The word "vertex" in the title line. A title names its subject: no sentence, no "question → pick" line, no card id. */
function titleSaysVertex(content: string, cfg: RouterConfig): boolean {
  const title = content.trim().split("\n", 1)[0]!.replace(/[*_#\s]+$/u, "");
  if (title.length > 200 || /[.!?…]$|→/u.test(title)) return false;
  return saysVertex(title.replace(/\bvertex-[\w-]+/gi, " "), cfg);
}

/** The stack of a report at post time, or undefined (replies stay with FIRSTMATE). `card`: routes of the poster's card. */
export function reportStack(o: ReportPost, card: CardRouteInfo | null, cfg: RouterConfig): string | undefined {
  const named = o.stack ? cfg.stacks.find((s) => s.name === o.stack) : undefined;
  if (named) return named.name === GENERAL ? undefined : named.name;
  if (o.ask || o.answer) return undefined;
  const byCard = card && !o.question ? matchCardRule({ cardStacks: card.stacks, cardAreas: card.areas }, cfg)?.stack : undefined;
  if (byCard && byCard !== GENERAL) return byCard;
  return (o.question ? titleSaysVertex(o.text, cfg) : saysVertex(o.text, cfg)) ? "vertex" : undefined;
}

/** The stack of a bot message without a record (posted before this card, or by a script with the bot token). */
export function replyReportStack(ref: ReplyTarget, cfg: RouterConfig): string | undefined {
  if (!ref.fromBot || ref.answer || ref.menu || ref.liveButtons || !isReportText(ref.content)) return undefined;
  return titleSaysVertex(ref.content, cfg) ? "vertex" : undefined;
}
