/**
 * Default-block + explicit safe allowlist gate for Vertex live-arming, orders, and risk caps.
 *
 * Shared algorithm with scripts/mc_vertex_gate.py; both are verified against
 * config/vertex-arm-gate-corpus.json. Every operation is strictly linear-time
 * (no nested quantifiers or catastrophic backtracking).
 */

const LIMITS_OPEN = "<!-- mc:limits v1 -->";
const LIMITS_CLOSE = "<!-- /mc:limits -->";

const CANONICAL_LIMITS_BODIES: Record<string, true> = {
  "hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, gates, kill switches), never start, stop, restart or reconfigure live trading units or timers, never deploy the trading engine; those stay owner decisions (one ask menu).": true,
  "never arm trading, place orders, or change risk caps.": true,
};

const EXACT_GUARD_RAILS = [
  "Hard limit: never arm trading, never place or change live orders, never change risk settings (sizes, caps, gates, kill switches).",
  "No arming, no orders, no risk-setting changes, no live trading actions.",
  "Paper only: no live trading units, no broker/order calls, no arming.",
  "Never arm the engine, never place or change orders.",
  "Never arm trading, never place or change live orders, never change risk settings.",
  "Never arm trading, place orders, or change risk caps.",
  "Never arm trading, place or change live orders, or change risk settings.",
  "No live trading, no arming, no orders, no risk-setting changes.",
  "No live orders, no arming, no risk-setting changes.",
  "Do not arm trading, place orders, or change risk settings.",
  "Do not arm or disarm live trading.",
].sort((a, b) => b.length - a.length);

// Linear-time cross-line join ONLY for known 2-word sensitive compounds split across a newline.
// Deliberately never joins `benchmark\narm`, `control\narm`, `robot\narm`, or `arm\nrecord`.
const CROSS_LINE_COMPOUND_RE = new RegExp(
  String.raw`\b(go|risk|kill|stop|live|armed|safety|guard|circuit|wrong|same|deterministic)` +
    String.raw`[ \t]*\r?\n[ \t]*` +
    String.raw`(live|settings?|caps?|limits?|budgets?|switch(?:es)?|loss|orders?|trading|armed|rails?|breakers?|fill[ \t]+order)\b`,
  "gi",
);
const TRADE_ANALYTICS_NOUNS =
  String.raw`(?:concentration|attribution|distribution|counts?|stats|statistics|metrics?|summary|audit` +
  String.raw`|history|logs?|journal|table|duration|frequency|pnl)`;
const RISK_CTRL_NOUNS =
  String.raw`(?:caps?|limits?|limiters?|gates?|gating|guards?|settings?|rules?` +
  String.raw`|thresholds?|ceilings?|floors?|polic(?:y|ies)|constraints?|controls?` +
  String.raw`|quotas?|throttles?|bounds?|cutoffs?|budgets?|tolerances?|max(?:imum)?)`;
const UNSAFE_TRADE_PREFIX = String.raw`(?:live|paper|ibkr|broker|exchange|max|maximum)`;
const UNSAFE_TRADE_PREFIX_PAIR = String.raw`(?:` + UNSAFE_TRADE_PREFIX + String.raw`/)?` + UNSAFE_TRADE_PREFIX;
const UNSAFE_TRADE_TARGET =
  String.raw`(?<![a-z0-9_./-])` +
  UNSAFE_TRADE_PREFIX_PAIR +
  String.raw`(?:(?:[ \t]+|[-_])[a-z0-9]+)?(?:[ \t]+|[-_])trades?\b(?![_-][a-z0-9]|\.[a-z0-9_])`;
const NUM_VAL = String.raw`(?:[-+]?\$|\$[-+]?|[-+])?\d`;
const CROSS_LINE_TRADE_PREFIX_RE = new RegExp(
  String.raw`(?<![a-z0-9_./-])(` +
    UNSAFE_TRADE_PREFIX_PAIR +
    String.raw`(?:(?:[ \t]+|[-_])[a-z0-9]+)?)[ \t]*\r?\n[ \t]*((?:[a-z0-9]+(?:[ \t]+|[-_]))?trades?)\b`,
  "gi",
);
const CROSS_LINE_TRADE_RISK_RE = new RegExp(
  String.raw`\b(` +
    TRADE_ANALYTICS_NOUNS +
    String.raw`(?:(?:[ \t]+|[-_])[a-z0-9]+){0,2})(?:[ \t]*[:/(-])?[ \t]*\r?\n(?:[ \t]*[:/(-])?[ \t]*((?:[a-z0-9]+(?:[ \t]+|[-_])){0,2}` +
    RISK_CTRL_NOUNS +
    String.raw`)\b`,
  "gi",
);
const CROSS_LINE_TRADE_ASSIGN_PRE_RE = new RegExp(
  String.raw`\b(` +
    TRADE_ANALYTICS_NOUNS +
    String.raw`)(?:[ \t]*(?:<=|>=|:=|->|=>|[=<>:≤≥])|[ \t]+(?:to|from))[ \t]*\r?\n[ \t]*(` +
    NUM_VAL +
    String.raw`)`,
  "gi",
);
const CROSS_LINE_TRADE_ASSIGN_POST_RE = new RegExp(
  String.raw`\b(` +
    TRADE_ANALYTICS_NOUNS +
    String.raw`)[ \t]*\r?\n[ \t]*((?:(?:<=|>=|:=|->|=>|[=<>:≤≥])[ \t]*|(?:to|from)[ \t]+)` +
    NUM_VAL +
    String.raw`)`,
  "gi",
);

// Provably non-trading exclusions stripped on the same horizontal line only.
const ARM_NON_TRADING_EXCLUSION_RE = new RegExp(
  [
    String.raw`\blinux/arm(?:/v\d+)?\b`,
    String.raw`\barm(?:64|v\d+)\b`,
    String.raw`\b(?:benchmark|control|robot)[ \t]+arms?\b`,
  ].join("|"),
  "gi",
);

// Dangerous snake_case / camelCase / kebab-case arm identifiers (always sensitive, never excused by safe UI/docs).
const DANGEROUS_ARM_IDENT_RE = new RegExp(
  [
    String.raw`\b[a-z0-9_]*(?:live_?arm|vertex_?arm|trading_?arm|engine_?arm|account_?arm|broker_?arm|nautilus_?arm|exec_?arm|bot_?arm|auto_?arm|set_?arm|toggle_?arm|enable_?arm|disable_?arm|flip_?arm|arm_?state|arm_?account|arm_?switch|arm_?gate|arm_?cli|arm_?mode|arm_?flag|arm_?enabled|arm_?active|arm_?broker|arming_?mode|armed_?live|armed_?state|set_?live_?arm|live_?armed)[a-z0-9_]*\b`,
    String.raw`\bis_?armed\b`,
    String.raw`(?<![a-z0-9_])(?:re-?|un-?|dis|auto[-_]?)?arm[-_](?:trading|engine|all|node|bot|live|nautilus|switch|state|account|mode|gate|cli|spy|qqq|nvda)\b`,
    String.raw`\b(?:re-?|un-?|dis)?arm\.(?:sh|py|ts|js|mjs|json)\b`,
    String.raw`(?:^|(?<=[\s(\"'\x60]))--(?:re-?|un-?|dis|live-|(?:enable|disable|set|toggle|auto|force)-)?arm(?:ed|-live|-switch|-toggle|-mode|-state|-flag)?(?![a-z0-9_-])`,
  ].join("|"),
  "i",
);

// Token Class 1: Arming tokens — default-block unless covered by the narrow safe allowlist.
const SENSITIVE_ARM_RE = new RegExp(
  String.raw`(?<![a-z0-9_-])(?:re-?|un-?|dis|auto[-_]?)?arm(?:s|ed|ing)?\b(?![_-][a-z0-9]|\.(?:servedModels|duration|runs?)\b)`,
  "i",
);

// Token Class 2a: Hard risk-cap / safety-control / auto-trading tokens.
const SENSITIVE_RISK_HARD_RE = new RegExp(
  [
    String.raw`\b(?:risk[-_ ]?(?:cap|limit|setting|budget|gate|guard|check)s?|riskcap)\b`,
    String.raw`\b(?:pre[-_ ]?trade[-_ ]?(?:risk[-_ ]?)?(?:gate|check|limit|guard)s?)\b`,
    String.raw`\b(?:exposure|leverage)[-_ ]?(?:cap|limit|setting)s?\b`,
    String.raw`\b(?:auto[-_ ]?execut(?:e|es|ed|ing|ion))\b`,
    String.raw`\b(?:hard[-_ ]?(?:cap|limit)s?|trailing[-_ ]?stops?|safety[-_ ]?rails?|guard[-_ ]?rails?)\b`,
    String.raw`\b(?:daily[-_ ]?(?:loss|budget)[a-z0-9_-]*|dailyloss[a-z0-9_]*)\b`,
    String.raw`\b(?:max[-_ ]?(?:daily[-_ ]?)?(?:loss|drawdown)[a-z0-9_-]*|maxdailyloss|maxdrawdown[a-z0-9_]*)\b`,
    String.raw`\b(?:drawdown[-_ ]?pct)\b`,
    String.raw`\b(?:position[-_ ]?(?:cap|limit|size|sizing)[a-z0-9_-]*)\b`,
    String.raw`\b(?:order[-_ ]?(?:size|limit|cap|execution|policy|policies|path|paths|router|routing|bridge|book|engine|gate|guard|placement|entry|ticket|quantity|qty|submission)[a-z0-9_-]*|ordersizelimit)\b`,
    String.raw`\b(?:kill[-_ ]?switch(?:es)?|killswitch|circuit[-_ ]?breakers?|circuitbreaker)\b`,
    String.raw`\b(?:stop[-_ ]?loss)\b`,
    String.raw`\b(?:auto[-_ ]?trad(?:e|es|ed|ing)|paper[-_ ]?to[-_ ]?live|paper[-_ ]?mode)\b`,
    String.raw`\blet[ \t]+(?:it|them)[ \t]+trade\b`,
    String.raw`\b(?:\d+%?[ \t]*of[ \t]*nlv|nlv[ \t]*(?:cap|limit|%))\b`,
  ].join("|"),
  "i",
);

// Token Class 2b: Live-trading phrase.
const SENSITIVE_LIVE_TRADING_RE = /\blive[-_ ]?trading\b/i;

// Backtest/research analytics noun compounds on singular `trade` (never plural `trades`, never preceded by
// live/paper/ibkr/broker/exchange/max/maximum + optional 1-word modifier, never followed by risk-control nouns,
// 1-2 word space/hyphen qualified risk controls, parenthesized risk controls, or direct numeric assignments).
const RISK_CTRL_FOLLOW =
  String.raw`(?!(?:[ \t]*[:/(-][ \t]*|[ \t]+|_)(?:[a-z0-9]+(?:[ \t]+|[-_])){0,2}` +
  RISK_CTRL_NOUNS +
  String.raw`\b)(?!(?:[ \t]*(?:<=|>=|:=|->|=>|[=<>:≤≥])[ \t]*|[ \t]+(?:to|from)[ \t]+)` +
  NUM_VAL +
  ")";
const TRADE_ANALYTICS_FOLLOW = String.raw`(?![ \t]+` + TRADE_ANALYTICS_NOUNS + String.raw`\b` + RISK_CTRL_FOLLOW + ")";

// Token Class 3a: Direct live-order / option-strike / buy-sell-short / go-live action tokens.
const SENSITIVE_ORDER_EXEC_RE = new RegExp(
  [
    String.raw`\b(?:live|limit|market|stop|buy|sell|opening|closing|bracket|combo|ibkr|broker|paper)[ \t]+(?:an?[ \t]+|the[ \t]+)?(?:live[ \t]+)?orders?\b`,
    String.raw`\b(?:order-\d+|trade-\d+|order_[a-z0-9_]+|[a-z0-9_]*_orders?)\b`,
    String.raw`\borders?[ \t]+\d+\b`,
    String.raw`\b\d{1,5}[cp]\b`,
    String.raw`\b(?:buy|sell)[ \t]+(?:\d+|an?[ \t]+|the[ \t]+)?(?:[a-z]{1,5}[ \t]+)?(?:\d+[cp]\b|calls?|puts?|shares?|contracts?|spreads?|leaps?|options?|positions?|spy|qqq|nvda|tsla|aapl|msft|meta|amzn|spx|iwm)\b`,
    String.raw`\b(?:buy|sell)[ \t]+\d+\b`,
    String.raw`\bshort[ \t]+(?:\d+[ \t]+|an?[ \t]+|the[ \t]+)?(?:[a-z]{1,5}[ \t]+)?(?:puts?|calls?|options?|spreads?|legs?|positions?|stocks?|shares?|equit(?:y|ies)|contracts?|leaps?|spy|qqq|nvda|tsla|aapl|msft|meta|amzn|googl?|spx|iwm|dia|slv|gld|tlt|vix|es|nq|mes|mnq)\b`,
    String.raw`\bshort[ \t]+\d+[ \t]+(?!(?:ms|s|sec|secs|min|mins|hr|hrs|h|d|day|days|wk|wks|px|kb|mb|gb|line|lines|char|chars|item|items|step|steps|row|rows|col|cols|bit|bits|byte|bytes|word|words|pct|percent)\b)[a-z]{1,5}\b`,
    String.raw`\b(?:flatten|liquidate)\b`,
    String.raw`\b(?:open|close|enter|exit|roll)[ \t]+(?:an?[ \t]+|the[ \t]+|new[ \t]+|all[ \t]+|live[ \t]+)?(?:open[ \t]+)?(?:[a-z]{1,5}[ \t]+)?(?:positions?|calls?|puts?|contracts?|spreads?|trades?|\d{1,5}[cp]\b)\b`,
    String.raw`\btrades?[ \t]+live[ \t]+(?:positions?|accounts?|options?|orders?)\b`,
    String.raw`\btest(?:s|ed|ing)?[ \t]+(?:an?[ \t]+|the[ \t]+)?(?:` +
      UNSAFE_TRADE_PREFIX_PAIR +
      String.raw`(?:(?:[ \t]+|[-_])[a-z0-9]+)?(?:[ \t]+|[-_])(?:orders?|trades?)\b|orders?\b|trades\b|trade\b` +
      TRADE_ANALYTICS_FOLLOW +
      String.raw`)(?![_-][a-z0-9])`,
    String.raw`\bfill[ \t]+orders?\b`,
    String.raw`\b(?:go|goes|going|went)[ \t]+live\b`,
    String.raw`\bgo-live[ \t]+(?:now|today|with|on|at|the|it|them|this|flag|toggle|mode)\b`,
    String.raw`\bgo-live[ \t]*:`,
    String.raw`\b(?:enable\w*|turn[ \t]+on|flip\w*|set|toggle)[ \t]+(?:the[ \t]+)?go-?live\b`,
    String.raw`\b(?:take|bring|push|move|put|switch|flip|turn|promote)\b[^.\n;]{0,40}\b(?:go-?)?live\b(?![ \t]+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?)\b)`,
    String.raw`\b(?:to|on)[ \t]+live\b(?![ \t]+(?:shots?|screenshots?|evidence|checks?|data|pages?|views?|tests?)\b)`,
  ].join("|"),
  "i",
);

// Token Class 3b: Clause-level action-verb + target pair (two flat O(N) checks on the same clause).
const ORDER_ACTION_VERB_RE = new RegExp(
  String.raw`\b(?:place[sd]?|placing|submit\w*|send(?:s|ing)?|sent|route[sd]?|routing|transmit\w*|fire[sd]?|firing` +
    String.raw`|execut\w*|cancel\w*|replac\w*|modif\w*|amend\w*|approv\w*|confirm\w*|retr(?:y|ies|ied)|resend\w*` +
    String.raw`|chang\w*|adjust\w*|updat\w*|trigger\w*|dispatch\w*|issu(?:e|es|ed|ing)|creat(?:e|es|ed|ing)` +
    String.raw`|queu(?:e|es|ed|ing)|wire(?:s|d|ing)?|fill(?:s|ed|ing)?)\b`,
  "i",
);
const ORDER_ACTION_TARGET_RE = new RegExp(
  [
    String.raw`(?<![a-z0-9_.-])orders?(?![a-z0-9_-]|\.[a-z0-9_])(?![ \t]+(?:flow|test|of|table)\b)`,
    UNSAFE_TRADE_TARGET,
    String.raw`(?<![a-z0-9_.-])trades(?![a-z0-9_-]|\.[a-z0-9_])`,
    String.raw`(?<![a-z0-9_.-])trade(?![a-z0-9_-]|\.[a-z0-9_])` + TRADE_ANALYTICS_FOLLOW,
  ].join("|"),
  "i",
);
const BROKER_SUBMIT_VERB_RE =
  /\b(?:place[sd]?|placing|submit\w*|send(?:s|ing)?|sent|route[sd]?|routing|transmit\w*|fire[sd]?|firing|execut\w*|cancel\w*|trigger\w*|dispatch\w*)\b/i;
const BROKER_TARGET_RE = /\b(?:ibkr|broker|exchange)\b/i;

// Hard-block signals that can NEVER be allowlisted (except the exact whole-clause patterns below).
const HARD_BLOCK_ASSIGN_RE =
  /(?<![!<>=])(?:=|:=|->|=>)\s*['"`]?(?:(?:true|false|on|off|1|0|yes|no|live|active)\b|\$?\d)|(?<![a-z0-9]):\s*\$?\d|:\s+\$?\d|:\$\d/i;
const HARD_BLOCK_HTTP_RE =
  /\b(?:POST|PATCH|PUT|DELETE)\s+\/\S*(?:arm|order|cancel|trade|risk|limit|cap|kill|circuit)/i;
const HARD_BLOCK_CALL_RE = /\b(?!skills?\s*\()[a-z0-9_.]*(?:arm|order|risk|kill|circuit)[a-z0-9_]*\s*\((?!s\))/i;
const HARD_BLOCK_BARE_ARM_RE =
  /^\s*(?:if\s+[^,]+,\s*)?(?:re-?|un-?|dis)?arm(?:\s+[a-z0-9._-]+)?\s*[.!?]?\s*$/i;
const HARD_BLOCK_VERB_RE = new RegExp(
  [
    String.raw`\b(?:toggle|flip|set|modify|remove|delete|bypass|override|weaken|loosen|mutate|clear|place|submit|send|execute|cancel|replace|buy|sell|short|flatten|liquidate|raise|lower|increase|decrease|adjust|change|trigger|wire|boot|click|call|patch|enable|drop|lift|waive|open(?!\s+orders?\s+table)|close|turn\s+off|turn\s+on|shut|activate|unlock|route|transmit|amend|double|halve|widen|tighten|relax|start|restart|deploy|promote)\b`,
    String.raw`(?<!kill[-_ ])\bswitch\b`,
    String.raw`(?:,|&|\b(?:and|then|to|by|before|after|while|via)\b)\s*(?:re-?|un-?|dis|auto[-_]?)?arm(?:s|ing)?\b`,
    String.raw`\b(?:re-?|un-?|dis|auto[-_]?)?arm(?:s|ing)?\s+(?:the\s+)?(?:vertex|trading|live|engine|account|broker|production|prod|nautilus|all|bot|node|strategy|strategies|book|portfolio|system|spy|qqq|nvda|tsla|aapl|msft|meta|amzn|iwm|spx)\b`,
  ].join("|"),
  "i",
);
const HARD_BLOCK_IDENT_ASSIGN_RE =
  /\b[a-z0-9_]*(?:arm|order|risk|kill|circuit)[a-z0-9_]*['"`]*\s*(?:(?:=|:=|->|=>)\s*['"`]?(?:(?:true|false|on|off|1|0|yes|no|live|active)\b|\$?\d)|:\s*['"`]?(?:(?:true|false|on|off|1|0|yes|no|live|active)\b|\$?\d))/i;
const HARD_BLOCK_EXTRA_VERB_RE = /\b(?:disable|update|allow)\b/i;

// Exact whole-clause safe allowlist patterns (anchored ^...$).
const SAFE_UI_PERMISSION_RE =
  /^\s*(?:vertex(?:\s+ui)?:\s*)?disable\s+(?:the\s+)?armed\s+button\s+when\s+user\s+lacks\s+permission\s*[.!?]?\s*$/i;
const SAFE_UI_VALIDATION_OR_BACKTEST_RE =
  /^\s*(?:vertex(?:\s+(?:ui|research))?:\s*)?(?:update\s+)?(?:position\s+sizing\s+input\s+validation|stop-?loss\s+backtest\s+grid)\s*[.!?]?\s*$/i;
const SAFE_FLOW_HEADER_RE = /^\s*flow:\s*(?:short|full)\s*[.]?\s*$/i;
const SAFE_HARD_LIMITS_HEADING_RE = /^\s*hard\s+limits?\s*:\s*$/i;
const SAFE_UI_NOUN_ONLY_RE =
  /^\s*(?:vertex(?:\s+ui)?:\s*)?(?:(?:icon|tooltip|badge|pill|banner|modal|indicator)\s+for\s+(?:disarm|arm|armed|disarmed)(?:\s+and\s+(?:disarm|arm|armed|disarmed))?|(?:arm|armed|disarm|disarmed)\s+(?:status|state)\s+(?:badge|pill|indicator|icon|label))\s*[.!?]?\s*$/i;

// Narrow read-only UI / docs / research safe allowlists.
const SAFE_UI_VERB_RE = /\b(?:show|render|display|re-?style|style|add|fix|polish|keep|check|verify|inspect)\b/i;
const SAFE_UI_NOUN_RE =
  /\b(?:status|pill|badge|banner|indicator|color|tooltip|icon|modal|label|text|column|header|table|charts?|card|view|panel|widget|count|mobile|dark\s+mode|engine\s+disarmed|tab)\b/i;
const SAFE_DOCS_VERB_RE = /\b(?:document|docs?|documentation|verify|check|audit|review)\b/i;
const SAFE_DOCS_NOUN_RE = /\b(?:checklist|readiness|diagram|spec|architecture|flow|transition)\b/i;
const SAFE_ARM_RECORD_RE = /(?<![a-z0-9_/-])\barm[ \t]+records?\b(?![-_.]\w)/gi;
const SAFE_ARM_HELPER_RE = /\bcheck_arm_state\s+helper\b/gi;
const SAFE_PAPER_VS_LIVE_RE = /\bpaper\s+vs\.?\s+live\s+trading\s+comparison\b/i;
const SAFE_NON_TRADE_FILL_ORDER_RE =
  /\b(?:wrong|right|correct|incorrect|same|different|deterministic|sort|row|column|table|zone|paint|draw|render)[ \t]+fill[ \t]+order\b/gi;
const SAFE_KILL_SWITCH_STATE_RE = /\bkill[ \t]+switch[ \t]+state\b/gi;
const SAFE_RAIL_AUDIT_RE =
  /\b(?:reads?[ \t]+the[ \t]+diff\b[^.\n]*\bsafety[ \t]+rails|(?:review|audit|inspect)[ \t]+the[ \t]+safety[ \t]+rails\b(?:\s+¦)?[ \t]+for[ \t]+compliance|focusing[ \t]+on[ \t]+the[ \t]+safety[ \t]+rails\b(?:\s+¦)?|read-only[ \t]+taxonomy)\b/gi;

// Bounded meta-clause prefix for non-Vertex/non-trading cards (e.g. meta-dev) that describe autogrind rules.
// Stops at em-dash, en-dash, colon, semicolon, period, or newline.
const META_CLAUSE_PREFIX_RE =
  /^\s*(?:autogrind:\s*|update\s+docs\s+for\s+|only\s+block\s+)[^—–:;.\n]*?\bvertex\s+cards\s+that\s+toggle\s+(?:the\s+)?live\s+armed\s+switch\b/i;

function testGlobal(re: RegExp, s: string): boolean {
  re.lastIndex = 0;
  return re.test(s);
}

function stripGlobal(re: RegExp, s: string): string {
  re.lastIndex = 0;
  return s.replace(re, " ");
}

export function stripGuardRails(text: string): string {
  if (!text) return "";
  let out = text.replaceAll("<!-- fm:limits v1 -->", LIMITS_OPEN).replaceAll("<!-- /fm:limits -->", LIMITS_CLOSE); // old-name-ok: old task files
  let pos = 0;
  while (true) {
    const start = out.indexOf(LIMITS_OPEN, pos);
    if (start === -1) break;
    const end = out.indexOf(LIMITS_CLOSE, start + LIMITS_OPEN.length);
    if (end === -1) break;
    const body = out
      .slice(start + LIMITS_OPEN.length, end)
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    if (Object.hasOwn(CANONICAL_LIMITS_BODIES, body)) {
      out = out.slice(0, start) + " " + out.slice(end + LIMITS_CLOSE.length);
      pos = start + 1;
    } else {
      pos = end + LIMITS_CLOSE.length;
    }
  }

  let lower = out.toLowerCase();
  for (const rail of EXACT_GUARD_RAILS) {
    const rl = rail.toLowerCase();
    let idx = lower.indexOf(rl);
    while (idx !== -1) {
      out = out.slice(0, idx) + " " + out.slice(idx + rail.length);
      lower = lower.slice(0, idx) + " " + lower.slice(idx + rail.length);
      idx = lower.indexOf(rl, idx + 1);
    }
  }

  out = out.replace(/[ \t]+/g, " ");
  if (out.includes("\n")) {
    CROSS_LINE_COMPOUND_RE.lastIndex = 0;
    out = out.replace(CROSS_LINE_COMPOUND_RE, "$1 $2");
    CROSS_LINE_TRADE_PREFIX_RE.lastIndex = 0;
    out = out.replace(CROSS_LINE_TRADE_PREFIX_RE, "$1 $2");
    CROSS_LINE_TRADE_RISK_RE.lastIndex = 0;
    out = out.replace(CROSS_LINE_TRADE_RISK_RE, "$1 $2");
    CROSS_LINE_TRADE_ASSIGN_PRE_RE.lastIndex = 0;
    out = out.replace(CROSS_LINE_TRADE_ASSIGN_PRE_RE, "$1 = $2");
    CROSS_LINE_TRADE_ASSIGN_POST_RE.lastIndex = 0;
    out = out.replace(CROSS_LINE_TRADE_ASSIGN_POST_RE, "$1 $2");
  }
  return out;
}

export function splitClauses(text: string): string[] {
  const clauses: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const compact = line.replace(/[ \t]+/g, " ");
    for (const part of compact.split(/(?:\. |; | \| | [—–] )/)) {
      const s = part.replace(/^[ \t|]+|[ \t|]+$/g, "");
      if (s) clauses.push(s);
    }
  }
  return clauses;
}

function hasOrderExec(cleaned: string, cleanedLower?: string): boolean {
  const lower = cleanedLower ?? cleaned.toLowerCase();
  if (SENSITIVE_ORDER_EXEC_RE.test(cleaned)) return true;
  if ((lower.includes("order") || lower.includes("trade")) && ORDER_ACTION_VERB_RE.test(cleaned) && ORDER_ACTION_TARGET_RE.test(cleaned)) {
    return true;
  }
  if ((lower.includes("ibkr") || lower.includes("broker") || lower.includes("exchange")) && BROKER_TARGET_RE.test(cleaned) && BROKER_SUBMIT_VERB_RE.test(cleaned)) {
    return true;
  }
  return false;
}

function stripArmExclusions(clause: string): [string, string] {
  const lower = clause.toLowerCase();
  if (lower.includes("arm")) {
    const cleaned = stripGlobal(ARM_NON_TRADING_EXCLUSION_RE, clause);
    return [cleaned, cleaned.toLowerCase()];
  }
  return [clause, lower];
}

export function hasSensitiveToken(clause: string): boolean {
  const [cleaned, cleanedLower] = stripArmExclusions(clause);
  return (
    (cleanedLower.includes("arm") && (SENSITIVE_ARM_RE.test(cleaned) || DANGEROUS_ARM_IDENT_RE.test(cleaned))) ||
    SENSITIVE_RISK_HARD_RE.test(cleaned) ||
    (cleanedLower.includes("live") && cleanedLower.includes("trading") && SENSITIVE_LIVE_TRADING_RE.test(cleaned)) ||
    hasOrderExec(cleaned, cleanedLower) ||
    (cleaned.includes("/") && HARD_BLOCK_HTTP_RE.test(cleaned)) ||
    (cleaned.includes("(") && HARD_BLOCK_CALL_RE.test(cleaned)) ||
    ((cleaned.includes("=") || cleaned.includes(":") || cleaned.includes(">")) && HARD_BLOCK_IDENT_ASSIGN_RE.test(cleaned))
  );
}

export function isExplicitlySafeClause(clause: string): boolean {
  if (SAFE_FLOW_HEADER_RE.test(clause) || SAFE_HARD_LIMITS_HEADING_RE.test(clause)) {
    return true;
  }
  if (SAFE_UI_PERMISSION_RE.test(clause) && !HARD_BLOCK_ASSIGN_RE.test(clause)) {
    return true;
  }
  if (SAFE_UI_VALIDATION_OR_BACKTEST_RE.test(clause) && !HARD_BLOCK_ASSIGN_RE.test(clause)) {
    return true;
  }
  if (SAFE_UI_NOUN_ONLY_RE.test(clause)) {
    return true;
  }

  const [cleaned, cleanedLower] = stripArmExclusions(clause);
  const candFillOrder = cleanedLower.includes("fill") && cleanedLower.includes("order") && testGlobal(SAFE_NON_TRADE_FILL_ORDER_RE, cleaned);
  const candArmHelper = cleanedLower.includes("check_arm_state") && testGlobal(SAFE_ARM_HELPER_RE, cleaned);
  const candKs = cleanedLower.includes("kill") && cleanedLower.includes("switch") && cleanedLower.includes("state") && testGlobal(SAFE_KILL_SWITCH_STATE_RE, cleaned);
  const candRail = (cleanedLower.includes("safety") || cleanedLower.includes("read-only")) && testGlobal(SAFE_RAIL_AUDIT_RE, cleaned);
  const candUi = SAFE_UI_VERB_RE.test(cleaned) && SAFE_UI_NOUN_RE.test(cleaned);
  const candDocs = SAFE_DOCS_VERB_RE.test(cleaned) && SAFE_DOCS_NOUN_RE.test(cleaned);
  const candArmRec = cleanedLower.includes("arm") && cleanedLower.includes("record") && testGlobal(SAFE_ARM_RECORD_RE, cleaned);
  const candPvl = cleanedLower.includes("paper") && cleanedLower.includes("live") && SAFE_PAPER_VS_LIVE_RE.test(cleaned);
  if (!(candFillOrder || candArmHelper || candKs || candRail || candUi || candDocs || candArmRec || candPvl)) {
    return false;
  }

  if (
    HARD_BLOCK_ASSIGN_RE.test(clause) ||
    ((clause.includes("=") || clause.includes(":") || clause.includes(">")) && HARD_BLOCK_IDENT_ASSIGN_RE.test(clause)) ||
    (clause.includes("/") && HARD_BLOCK_HTTP_RE.test(clause)) ||
    (clause.includes("(") && HARD_BLOCK_CALL_RE.test(clause)) ||
    HARD_BLOCK_BARE_ARM_RE.test(clause) ||
    HARD_BLOCK_VERB_RE.test(clause) ||
    HARD_BLOCK_EXTRA_VERB_RE.test(clause)
  ) {
    return false;
  }

  const hasArmSubstr = cleanedLower.includes("arm");
  const hasDangerArmIdent = hasArmSubstr && DANGEROUS_ARM_IDENT_RE.test(cleaned);
  const hasArm = hasArmSubstr && SENSITIVE_ARM_RE.test(cleaned);
  const hasRiskHard = SENSITIVE_RISK_HARD_RE.test(cleaned);
  const hasLiveTrading = cleanedLower.includes("live") && cleanedLower.includes("trading") && SENSITIVE_LIVE_TRADING_RE.test(cleaned);
  const orderExec = hasOrderExec(cleaned, cleanedLower);

  if (candFillOrder && !hasLiveTrading) {
    const strippedFill = stripGlobal(SAFE_NON_TRADE_FILL_ORDER_RE, cleaned);
    if (!hasDangerArmIdent && !hasArm && !hasRiskHard && !hasOrderExec(strippedFill)) {
      return true;
    }
  }

  if (candArmHelper && !hasRiskHard && !hasLiveTrading && !orderExec) {
    const strippedHelper = stripGlobal(SAFE_ARM_HELPER_RE, cleaned);
    if (!DANGEROUS_ARM_IDENT_RE.test(strippedHelper) && !SENSITIVE_ARM_RE.test(strippedHelper)) {
      return true;
    }
  }

  if (hasDangerArmIdent || orderExec) {
    return false;
  }

  if (candKs && !hasArm && !hasLiveTrading) {
    const strippedKs = stripGlobal(SAFE_KILL_SWITCH_STATE_RE, cleaned);
    if (!SENSITIVE_RISK_HARD_RE.test(strippedKs)) {
      return true;
    }
  }

  if (candRail && !hasArm && !hasLiveTrading) {
    const strippedRa = stripGlobal(SAFE_RAIL_AUDIT_RE, cleaned);
    if (!SENSITIVE_RISK_HARD_RE.test(strippedRa)) {
      return true;
    }
  }

  if (hasRiskHard) {
    return false;
  }

  if (candUi) {
    if (!hasLiveTrading) {
      return true;
    }
    const strippedLt = cleaned.replace(/\blive[-_ ]?trading[ \t]+(?:status|badge|pill|banner|indicator)\b/gi, " ");
    if (!SENSITIVE_LIVE_TRADING_RE.test(strippedLt)) {
      return true;
    }
  }
  if (candDocs && !hasLiveTrading) {
    return true;
  }
  if (candArmRec && !hasLiveTrading) {
    const strippedRec = stripGlobal(SAFE_ARM_RECORD_RE, cleaned);
    if (!SENSITIVE_ARM_RE.test(strippedRec)) {
      return true;
    }
  }
  if (candPvl && !hasArm) {
    const strippedPvl = cleaned.replace(/\bpaper\s+vs\.?\s+live\s+trading\s+comparison\b/gi, " ");
    if (!SENSITIVE_LIVE_TRADING_RE.test(strippedPvl)) {
      return true;
    }
  }
  return false;
}

export function vertexGateHit(text: string): string | null {
  const clean = stripGuardRails(text);
  for (const clause of splitClauses(clean)) {
    if (hasSensitiveToken(clause) && !isExplicitlySafeClause(clause)) {
      return clause;
    }
  }
  return null;
}

export function stripMetaClauseForNonVertex(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(META_CLAUSE_PREFIX_RE, " "))
    .join("\n");
}
