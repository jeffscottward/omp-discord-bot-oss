/**
 * Card gate-menu-auto-approve (owner 2026-12-23,
 * https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001665138688): mc-autoclear R20 asks how a
 * card that names an owner gate should go on. When the only choices are approve, keep parked or Other, there is nothing
 * to choose: the bot approves the card (🤖 line with ↩️ Reverse) and posts no menu.
 *
 * The approval covers the work the card names. A paid, live, destructive or access step inside that work still needs its
 * own ask with the cost or target. A card that names a trading control is never approved here (TRADING_CONTROL).
 */
import { isOtherOption, type AskQuestion } from "./ask-parse.ts";

export const CARD_GATE_WHY = "owner rule 2026-12-23: a gate question with no real choice is approved";

/** Last line of the 🤖 message, instead of the non-gate rule. */
export const CARD_GATE_RULE = "The job still asks before it pays, arms, places an order, changes a risk setting, deletes, touches access or changes the harness or an agent rule.";

/** First line of the answer turn (AUTO_ANSWER_HEADER says "no hard gate", which is not true here). */
export const CARD_GATE_HEADER =
  "[Auto-approved by the bot under the owner rule of 2026-12-23 (a gate question with no real choice). Get the card's work done: " +
  "start its job when autogrind has not started it. This approves only the work the card names. It never counts as owner approval to " +
  "pay money, set a budget, arm or place orders, change risk settings, delete data, use or change credentials or access, or change the harness, AGENTS.md or a skill: the job " +
  "posts one ask with the cost or target and the real options before such a step, and when the card names alternatives and not the one to take. The owner can reverse it with ↩️ Reverse.]";

/**
 * Trading controls (owner 2026-12-24, https://discord.com/channels/1450000000033554432/1450000001174405120/1450000001669332992:
 * trading controls are outside this feature and always stay owner asks). It names the nouns, not each verb with them: a wrong match costs one menu, a miss lets a
 * trading step run without the owner. The trading system, its brokers and hosts, and common tickers count alone
 * ("Resume Vertex"): no list can name every verb. Matched on plainWords(). One line and one literal: scripts/mc_gates.py approval_block reads it from this file.
 */
export const TRADING_CONTROL = /\b(?:(?:re ?|dis|un|auto ?)?arm(?:s|ed|ing|able)?|orders|(?:live|place|ib|ibkr) ?orders?|(?<!in )(?<!sort )order|in order(?! (?:to|that)\b)|(?:auto|copy)? ?trad(?:e(?! ?offs?\b)|es|ed|ing|ers?)|engines?\d*|execut(?:or|ors)|(?:vertex )?exec(?:ution)? ?(?:nodes?|services?)|vertex exec|(?:live|engine) nodes?|nautilus|(?:ib|ibkr|tws|quant ?vps) ?gateway|strateg(?:y|ies)|algos?|portfolios?|notional|exposures?|\w*leverag\w*|lever(?:s|ed|ing)? (?:up|down)|margins?|sizing|contracts|risk\w*|(?:kill\w*|panic) (?:the |all )?switch\w*|killswitch\w*|circuit ?breakers?|(?:safety|master|trip|emergency) (?:switch\w*|stops?)|(?<!data )loss(?:es)?|(?:max|daily|weekly)loss|\w*loss ?limits?|(?:enabl|unlock|activat)\w*(?: \w+){0,3} execution|(?:daily|weekly|trailing|hard) stops?|(?:widen|tighten|mov|rais|lower|remov)\w*(?: \w+){0,2} stops?|stop ?loss(?:es)?|stop ?outs?|draw ?downs?|los(?:e|es|ing) (?:more|less|up|money|at|the)|(?:limits?|caps?|thresholds?|stop|max|maximum|daily|weekly|monthly)(?: \w+){0,4} loss(?:es)?|go(?:es|ing|ne)?(?: \w+){0,2} ?live|went live|to live|paper live|live (?:1|true|on|enabled|cut ?over|launch\w*|roll ?out|deploy\w*|mode|now|money|cash|funds|capital|accounts?|execution)|real (?:accounts?|money|cash|funds|capital)|(?:launch|ship|get|activat|mak|put|tak|turn|switch|flip|set|bring|push|mov)\w*(?: \w+){0,4} live|(?:from|off|leav\w*|out of) paper|paper (?:to|off|false|0|mode|accounts?)|paper to real|(?:disabl|turn|switch|end|leav|remov|unset|without|no)\w*(?: \w+){0,3} dry ?run|dry ?run (?:off|false|0)|(?:paus|unpaus|resum|halt|unleash|unlock|activat|enabl|let|start|stop|turn|switch)\w*(?: \w+){0,3} bots?|(?:to|at|use|run|go) \d+ ?x|(?:position|contract|lot|bet) siz\w+|size (?:caps?|limits?)|max(?:imum)? (?:positions?|sizes?|legs?)|sell\w*|sold|go(?:es|ing)? (?:long|short)|hedg\w*|flatten\w*|gearing|var limits?|buy\w* the dip|liquidat\w*|buy(?:s|ing)? (?!(?:a|an|the|it|this|that|one|our|new|extra|another|now|access|credits?|plan|domain|paid|pro|team)\b)\w+|buy\w*(?: \w+){0,5} (?:calls?|puts?|shares?|stocks?|options?|contracts?|spreads?|leaps|etfs?|futures|crypto|bitcoin|btc|eth)|vertex|market ?watch\w*|broker\w*|ibkr|alpaca|schwab|tradier|robinhood|tastytrade|webull|fidelity|e ?trade|coinbase|binance|kraken|profit targets?|tak\w* profits?|(?:covered|naked) (?:calls?|puts?)|quant ?vps|copiers?|copy trad\w*|order bridge|(?:spy|spx|xsp|qqq|iwm|slv|gld|tlt|vix|tqqq|sqqq|soxl|tsla|nvda|aapl|amzn|msft|googl|pltr|mstr)|dry ?run(?: \w+){0,3} (?:off|false|0|no|disabled)|execution(?: \w+){0,2} (?:on|off|enabled|disabled|true|false|1|0)|(?:turn|switch|set|start|stop|allow|resum|paus|halt|disabl)\w*(?: \w+){0,3} execution|simulat\w*|sim mode|auto ?pilot|auto ?(?:entry|entries|exits?|buy|sell)|(?:allow|new|open|resum|paus|stop|block|halt)\w* (?:new )?entr(?:y|ies)|re ?entr(?:y|ies)|premiums?|breakers?|pre ?trade|va ?r (?:limits?|caps?)|value at risk|(?:delta|gamma|theta|vega) (?:caps?|limits?|targets?|bands?)|per ?(?:name|ticker|symbol|underlying|entry)|(?:daily|weekly|monthly) (?:max|maximum|caps?|limits?)|(?:max|maximum) (?:daily|weekly|monthly)|(?:submit|expir|assign|exercis|exit)\w*(?: \w+){0,3} (?:calls?|puts?|options?|leaps)|(?:get|got|getting) out of (?!(?:the|a|an|it|this|that|date|sync|scope|memory|disk|space|band)\b)\w+|(?:open|clos|roll|flatten|exit|enter|trim|unwind)\w*(?: \w+){0,3} (?:positions?|shares|contracts?|calls?|puts?|spreads?|legs?|leaps))\b/;

/** Lower-case words with one space between them, so "Kill-Switch", "risk_settings" and "killSwitch" read alike. */
export const plainWords = (s: string): string =>
  s.normalize("NFKC").replace(/([a-z])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3 $2$4").toLowerCase().replace(/[^a-z0-9]+/g, " ");

/**
 * Card gate-label-title-orders: an order to a title company (real estate) is no trading order. Only the phrase itself counts
 * ("title order", "mock-title orders", "titleOrders", "the order with the title company"), and only when the text names no other order and no trade.
 * It changes the label only: every text that kept the owner before still does (decider.ts gateInText). scripts/mc_gates.py reads these three literals from this file.
 */
export const TITLE_ORDER = /(?<![A-Za-z])(?:title(?:[ _-]?(?:compan(?:y|ies)|agen(?:cy|ts?)|insurance|search|commitment|policy|report))?(?:['’]s|s['’])?[ _-]?orders?(?![A-Za-z])(?![ _-]*(?:bridge|books?|rout\w*|tickets?|entr(?:y|ies)|placement|execut\w*|engines?|gateway|flow|siz\w*|fills?)(?![A-Za-z]))|orders?(?= (?:to|with|at|from|for)(?: (?:the|a|our|each|every|any|no|that|this))? title[ -]?(?:compan|agen|insurer)))/i;
/** An order of another kind, on plainWords() of the text without title orders. */
export const OTHER_ORDER = /\b(?:orders|(?<!in )(?<!sort )order|in order(?! (?:to|that)\b))\b/;
/** A trading word beside a title order, on plainWords(): "a limit order for the title insurer shares" is a trade in the stock of that company. */
export const TITLE_TRADE = /\b(?:(?:limit|market|stop|bracket) orders?|stocks?|shares?|(?:compan(?:y|ies)|insurers?|insurance) (?:calls?|puts?|options?)|buy|sell|gtc|fnf|faf|stc|ori|itic|\d+ at \d+|at (?:\d+ \d+|(?:the )?(?:market|open|limit)))\b/;
const TITLE_ORDERS = new RegExp(TITLE_ORDER.source, "gi");

/** `text` as the trading words read it: "title order" becomes "title request" when the text names no other order and no trade. */
export function withoutTitleOrders(text: string): string {
  const out = text.replace(TITLE_ORDERS, (m) => m.replace(/order(?=s?$)/i, "request"));
  return out !== text && (OTHER_ORDER.test(plainWords(out)) || TITLE_TRADE.test(plainWords(text))) ? text : out;
}

/**
 * The gates a card approval may cover, with the only text the first option may name for each (scripts/mc_gates.py
 * GATE_LABEL; a test compares the two). Every other gate, also an unknown one, stays an owner menu.
 */
export const APPROVABLE_GATES: Record<string, string> = {
  money: "money movement",
  security: "security, credentials and access",
  deletion: "deleting data or repos",
  "paid-cost": "new paid costs",
};
/** The card risks a card approval may cover ("" = none declared). */
const APPROVABLE_RISKS = ["", "code", "research", "kb-build", "service-deploy", "ingest-install", "money", "secrets", "destructive", "paid-cost"];

/** scripts/mc_decisions.py CARD_GATE_QUESTION (a test compares the two). */
export const CARD_GATE_QUESTION = "This card names an owner gate. How should it go on?";
/** The id in the leading "[card-id] " that scripts/mc_decisions.py ask_text puts before every question. */
export const leadCardId = (question: string): string | undefined => question.match(/^\[([\w.-]{1,80})\] /)?.[1];

/** The question is the R20 owner-gate menu of the card it names ("[card] <its note> → CARD_GATE_QUESTION"), with any options. */
export const isCardGateQuestion = (question: string): boolean => !!leadCardId(question) && question.trimEnd().endsWith(`→ ${CARD_GATE_QUESTION}`);

/**
 * The card id when the set is exactly the R20 question with no real choice, else null. The fixed text and options keep
 * the `cardGate` flag from approving any other question (a job's "Approve $20?" stays a menu).
 */
export function cardGateId(questions: AskQuestion[]): string | null {
  const q = questions[0];
  if (questions.length !== 1 || !q || q.cardGate !== true || q.multi) return null;
  const [approve, park, other] = q.options;
  const gate = q.gate ?? "";
  if (!Object.hasOwn(APPROVABLE_GATES, gate) || !q.question.endsWith(` → ${CARD_GATE_QUESTION}`)) return null;
  if (q.options.length !== 3 || approve !== `Approve: go ahead (owner gate: ${APPROVABLE_GATES[gate]})` || park !== "Keep it parked" || !isOtherOption(other!)) return null;
  return leadCardId(q.question) ?? null;
}

/**
 * Second check of the card itself: an owner errand, a gate card, a finished card, a card approved before, a trading card,
 * and a card with a trading or unknown risk is not approved. classifySet reads the words of the card.
 */
export function cardGateAllowed(it: Record<string, unknown> | undefined): boolean {
  if (!it || it.s === "done" || it.s === "running" || it.autoApproved) return false;
  const on = (v: unknown) => v === true || v === 1 || ["1", "true", "yes"].includes(String(v ?? "").trim().toLowerCase());
  if (on(it.owner) || on(it.gate) || /^\s*gate:/i.test(String(it.t ?? ""))) return false;
  const tags = Array.isArray(it.tags) ? it.tags.map((t) => String(t).toLowerCase()) : [];
  if (Array.isArray(it.gateSeen) && it.gateSeen.length) return false; // mc: an earlier note named a trading control or his no
  if ([it.stack, it.area, ...tags].some((v) => TRADING_CONTROL.test(plainWords(String(v ?? ""))))) return false; // as mc_gates.py approval_block
  if (!APPROVABLE_RISKS.includes(String(it.risk ?? "").trim().toLowerCase())) return false;
  return !tags.some((t) => t === "owner-manual" || t === "macos-manual");
}

/** The card this set approves, or undefined: then the set follows the normal rules. An unreadable tracker (null) approves nothing. */
export function approvedCard(questions: AskQuestion[], card: string | undefined, items: () => { id?: string }[] | null): string | undefined {
  const id = cardGateId(questions);
  if (!id || (card ?? id) !== id) return undefined;
  return cardGateAllowed(items()?.find((x) => x.id === id) as Record<string, unknown> | undefined) ? id : undefined;
}

/** approvedCard plus the title and note of that card, which classifySet checks for a trading control. One tracker read. */
export function cardGateOf(questions: AskQuestion[], card: string | undefined, read: () => { id?: string }[] | null): { cardGate?: string; cardText?: string } {
  const items = questions.some((q) => q.cardGate) ? read() : null;
  const cardGate = approvedCard(questions, card, () => items);
  const it = cardGate ? (items?.find((x) => x.id === cardGate) as Record<string, unknown> | undefined) : undefined;
  return it ? { cardGate, cardText: `${it.t ?? ""}\n${it.n ?? ""}` } : {};
}

/**
 * The mc calls that put a card back to waiting on the reversed menu (q first: mc refuses an owner action without a live
 * menu link). `approved` = the card when the decision was a card-gate approval: its release ends first and its note stays.
 */
export function reverseArgs(card: string, menuUrl: string, approved?: { n?: unknown }): string[][] {
  const note = `↩️ owner reversed the auto-decision${approved?.n ? `. Before: ${String(approved.n).trim()}` : ""}`;
  return [
    ...(approved ? [["field", card, "autostart", "-"]] : []),
    ["q", card, menuUrl],
    ["set", card, "waiting", note, "--action", "Pick in the reversed menu"],
  ];
}

/** A card's `risk` field, "" when it has none; null when the tracker could not be read (the caller fails closed). */
export function riskOf(items: { id?: string }[] | null, card: string): string | null {
  if (!items) return null;
  const it = items.find((x) => x.id === card) as Record<string, unknown> | undefined;
  return typeof it?.risk === "string" ? it.risk : "";
}

/** The owner's own errand stacks (scripts/mc_gates.py ERRAND_STACKS; a test compares the two). */
export const OWNER_STACKS = ["personal", "medical", "home", "fun"];

/** A trading card, a gate card or the owner's own errand: no question of it is a developer detail (decider.ts devDetailPick). */
export function ownerCard(items: { id?: string }[] | null, card: string | undefined): boolean {
  const it = card ? (items?.find((x) => x.id === card) as Record<string, unknown> | undefined) : undefined;
  return !!it && (!cardGateAllowed({ ...it, s: "" }) || OWNER_STACKS.includes(String(it.stack || it.area || "").trim().toLowerCase()));
}
