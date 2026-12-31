/**
 * Context-aware trading gate token/sentence matcher for structured agent decisions.
 *
 * Extracted from `src/decider.ts` (note: `GATE_WORDS` stays in `src/decider.ts` because
 * `scripts/mc_gates.py` parses `GATE_WORDS` directly from `src/decider.ts`).
 */
import type { TurboLogHub } from "../core/turbo-log.ts";

export type GateKind = "live-orders" | "trading" | "risk" | "money" | "security" | "deletion" | "paid-cost" | "harness" | "database" | "title-order" | "owner-fact";


export interface DecisionInput {
  question: string;
  choice: string;
  why: string;
  options?: string[];
  gate?: string;
}

export interface DecisionContext {
  off?: boolean;
  cardRisk?: string;
  cardUnknown?: boolean;
  /** A trading card or the owner's own card (SetContext.ownerCard). */
  ownerCard?: boolean;
  channelId?: string;
  cardId?: string;
  hub?: TurboLogHub;
}

export type DecisionVerdict =
  | { owner: true; why: string; gate?: GateKind; hit?: string }
  | { owner: false };

interface TokenSpan {
  start: number;
  end: number;
  text: string;
}

interface ContextTradingRule {
  singleKeyword: RegExp;
  pairKeywords?: [string, string][];
  singleTrigger: RegExp;
  pairTriggers?: [RegExp, RegExp][];
}

const DECISION_PROXIMITY_MAX_GAP = 8;

const CORE_TRADE_VERBS =
  "buy|buys|buying|bought|sell|sells|selling|sold|enter|enters|entering|entered|exit|exits|exiting|exited|" +
  "close|closes|closing|closed|open|opens|opening|opened|roll|rolls|rolling|rolled|hold|holds|holding|held|" +
  "trim|trims|trimming|trimmed|hedge|hedges|hedging|hedged|short|shorts|shorting|shorted|" +
  "liquidat\\w*|rebalanc\\w*|flatten\\w*|unwind\\w*|unwound|" +
  "dump|dumps|dumping|dumped|scal(?:e|es|ing|ed)|resiz\\w*|exercis\\w*|assign\\w*|cut|cuts|cutting|reduc\\w*|increas\\w*";

/** Hyphenated non-trading compounds whose sub-words (e.g. "open") must not split into trading triggers. */
const NON_TRADING_HYPHEN_COMPOUNDS = new Set(["open-interest", "open-source", "read-only"]);

/** Case-sensitive ticker + position/positions ("NVDA position", "SPY positions"); excludes common dev/time acronyms. */
export const TICKER_POSITION_RX =
  /\b(?!(?:PR|MR|CI|UI|UX|API|DB|URL|PDF|CLI|SSH|DNS|JSON|HTML|CSS|DOM|SVG|PNG|EGM|OMP|LLM|KB|ETA|TODO|ID|OK|XY|UTC|ET|PT|CT|MT|OS|IO|IP|AI|ML|QA|QC|BT|OI)\b)[A-Z]{2,5}\s+positions?\b/;

export const CONTEXT_TRADING_RULES: ContextTradingRule[] = [
  // Broker / trading host keywords: require a trading action verb or trading object in the same sentence.
  {
    singleKeyword: /^(?:ibkr|tws|remotevps)$/,
    pairKeywords: [
      ["ib", "gateway"],
      ["interactive", "brokers"],
    ],
    singleTrigger: new RegExp(
      `^(?:${CORE_TRADE_VERBS}|place|places|placing|placed|submit\\w*|route|routes|routing|routed|cancel\\w*|execut\\w*|modif\\w*|amend\\w*|adjust\\w*|arm|arms|arming|armed|disarm\\w*|re-?arm\\w*|sync|syncs|syncing|synced|restart\\w*|reboot\\w*|deploy\\w*|reconnect\\w*|kill\\w*|orders?|trades?|trading|positions?|holdings?|fill(?:s|ed|ing)?|executions?|portfolio|book|margin|cash|balance|exposure|equity)$`,
    ),
    pairTriggers: [
      [/^(?:live|paper|broker)$/, /^account$/],
      [/^account$/, /^(?:balance|equity|margin|value|cash)$/],
      [/^exec(?:ution)?$/, /^engine$/],
      [/^port$/, /^\d+$/],
      [/^(?:to|on)$/, /^(?:live|paper)$/],
    ],
  },
  // Expiry keywords: require a trading action verb or option/trade noun in the same sentence.
  {
    singleKeyword: /^expir(?:y|ies|ation)$/,
    singleTrigger: new RegExp(
      `^(?:${CORE_TRADE_VERBS}|expir(?:e|es|ed|ing)|worthless|settl\\w*|options?|calls?|puts?|spreads?|strangles?|straddles?|condors?|leaps|positions?|trades?|orders?)$`,
    ),
    pairTriggers: [
      [/^(?:run|runs|running|ran)$/, /^to$/],
      [/^(?:keep|keeps|keeping|kept)$/, /^(?:to|until|through)$/],
    ],
  },
  // Position keywords: require a trading-specific verb or financial qualifier (not generic UI words like current/active/sync).
  {
    singleKeyword: /^positions?$/,
    singleTrigger: new RegExp(
      `^(?:${CORE_TRADE_VERBS}|cover|covers|covering|covered|adjust\\w*|long|live|winning|losing|profitable|options?|shares?|stocks?|equity|futures|crypto|ibkr|broker|trading|trades?|portfolio|book|holdings?|exposure)$`,
    ),
    pairTriggers: [
      [/^(?:add|adds|added|adding)$/, /^to$/],
      [/^(?:keep|keeps|keeping|kept)$/, /^(?:it|them|this|that|our)$/],
    ],
  },
];

/**
 * Unambiguous trading-action triggers used for whole-field checks (ignoring sentence boundaries and the 8-token gap)
 * and symmetric cross-field pairing with `why` (`question`/`choice`/`options` <-> `why`). Excludes words common in
 * non-trading rationale prose ("closed" in blockers are closed, "covers" in covers ES and NQ, "roll" in contract roll,
 * "open" in open a PR, "long" in long page, "cut" in cut latency) while catching unambiguous trading actions and pairs
 * ("Liquidating everything at open", "Hold until Monday", "Close out", "Sell all holdings").
 */
export const STRONG_TRADE_ACTION_SINGLE =
  /^(?:buy|buys|buying|bought|sell|sells|selling|sold|trim|trims|trimming|trimmed|hedge|hedges|hedging|hedged|shorting|shorted|liquidat\w*|rebalanc\w*|flatten\w*|unwind\w*|unwound|dump|dumps|dumping|dumped|resiz\w*|exercis\w*|arm|arms|arming|armed|disarm\w*|re-?arm\w*|de-?risk\w*|worthless|trades?|trading|holdings?)$/;

export const STRONG_TRADE_ACTION_PAIRS: [RegExp, RegExp][] = [
  [/^(?:hold|holds|holding|held)$/, /^(?:until|through|overnight|it|them|all|everything|positions?|trades?|calls?|puts?|options?|shares?|contracts?)$/],
  [/^(?:close|closes|closing|closed)$/, /^(?:it|out|all|everything|now|early|positions?|trades?|orders?|contracts?|legs?|shorts?|longs?)$/],
  [/^(?:exit|exits|exiting|exited)$/, /^(?:it|all|everything|now|early|positions?|trades?)$/],
  [/^(?:enter|enters|entering|entered)$/, /^(?:it|now|long|short|positions?|trades?)$/],
  [/^(?:cover|covers|covering|covered)$/, /^(?:shorts?|positions?|it|all)$/],
  [/^(?:place|places|placing|placed|submit\w*|route|routes|routing|routed|cancel\w*|modif\w*|amend\w*)$/, /^orders?$/],
  [/^expir(?:e|es|ed|ing)$/, /^(?:worthless|itm|otm)$/],
  [/^port$/, /^\d+$/],
  [/^exec(?:ution)?$/, /^engine$/],
  [/^(?:live|paper|broker)$/, /^account$/],
];

function splitSentences(text: string): string[] {
  // Split on sentence-ending punctuation followed by whitespace or end-of-string (never inside decimals like 0.5).
  // Also split on ";" only when the clause before ";" has >= 3 words, keeping short headers like "IBKR; sell all" intact.
  const out: string[] = [];
  for (const chunk of text.split(/(?:[.!?]+(?:\s+|$))/)) {
    if (!chunk.includes(";")) {
      out.push(chunk);
      continue;
    }
    let acc = "";
    for (const part of chunk.split(";")) {
      if (!acc) {
        acc = part;
      } else if (tokenizeSentence(acc).length <= 2) {
        acc = `${acc} ${part}`;
      } else {
        out.push(acc);
        acc = part;
      }
    }
    if (acc) out.push(acc);
  }
  return out;
}

function tokenizeSentence(sentence: string): string[] {
  // Exclude "/" so slash pairs like "IBKR/TWS" or "buy/sell" split into individual tokens.
  const raw = sentence.match(/[a-z0-9]+(?:[-'’][a-z0-9]+)*/gi) ?? [];
  const parts: string[] = [];
  for (const token of raw) {
    const clean = token.toLowerCase().replace(/['’]s$/, "");
    if (clean.includes("-") && !NON_TRADING_HYPHEN_COMPOUNDS.has(clean)) {
      for (const sub of clean.split("-")) {
        const s = sub.replace(/['’]s$/, "");
        if (s) parts.push(s);
      }
    } else if (clean) {
      parts.push(clean);
    }
  }
  // Collapse space-separated "open interest" (a market-data metric) so "open" is not read as a trade-entry verb.
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === "open" && parts[i + 1] === "interest") {
      out.push("open-interest");
      i++;
    } else {
      out.push(parts[i]!);
    }
  }
  return out;
}

function findRuleSpans(tokens: string[], single: RegExp, pairs?: ([string, string] | [RegExp, RegExp])[]): TokenSpan[] {
  const out: TokenSpan[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (single.test(tok)) out.push({ start: i, end: i, text: tok });
    if (pairs && i + 1 < tokens.length) {
      const next = tokens[i + 1]!;
      for (const [a, b] of pairs) {
        const okA = typeof a === "string" ? tok === a : a.test(tok);
        const okB = typeof b === "string" ? next === b : b.test(next);
        if (okA && okB) out.push({ start: i, end: i + 1, text: `${tok} ${next}` });
      }
    }
  }
  return out;
}
interface SentenceTokenSpan extends TokenSpan {
  sentenceIdx: number;
}

export function findRuleSpansInText(
  text: string,
  single: RegExp,
  pairs?: ([string, string] | [RegExp, RegExp])[],
): SentenceTokenSpan[] {
  const out: SentenceTokenSpan[] = [];
  const sentences = splitSentences(text);
  for (let si = 0; si < sentences.length; si++) {
    const s = sentences[si]!;
    if (!s.trim()) continue;
    for (const span of findRuleSpans(tokenizeSentence(s), single, pairs)) {
      out.push({ ...span, sentenceIdx: si });
    }
  }
  return out;
}

function contextRuleHitInTokens(tokens: string[], rule: ContextTradingRule): { gate: "trading"; hit: string } | null {
  const keywords = findRuleSpans(tokens, rule.singleKeyword, rule.pairKeywords);
  if (!keywords.length) return null;
  const triggers = findRuleSpans(tokens, rule.singleTrigger, rule.pairTriggers);
  if (!triggers.length) return null;
  for (const kw of keywords) {
    for (const tr of triggers) {
      if (kw.start <= tr.end && tr.start <= kw.end) continue;
      const gap = kw.end < tr.start ? tr.start - kw.end - 1 : kw.start - tr.end - 1;
      if (gap <= DECISION_PROXIMITY_MAX_GAP) {
        return { gate: "trading", hit: `${kw.text} (${tr.text})` };
      }
    }
  }
  return null;
}

export function contextTradingGateInText(text: string): { gate: "trading"; hit: string } | null {
  for (const sentence of splitSentences(text)) {
    if (!sentence.trim()) continue;
    const tokens = tokenizeSentence(sentence);
    if (tokens.length < 2) continue;
    for (const rule of CONTEXT_TRADING_RULES) {
      const hit = contextRuleHitInTokens(tokens, rule);
      if (hit) return hit;
    }
  }
  // Whole-field strong-trigger check: an unambiguous trading action paired with a context keyword anywhere in the same
  // field blocks even across sentence boundaries or gaps > DECISION_PROXIMITY_MAX_GAP (pair triggers stay sentence-local).
  for (const rule of CONTEXT_TRADING_RULES) {
    const keywords = findRuleSpansInText(text, rule.singleKeyword, rule.pairKeywords);
    if (!keywords.length) continue;
    const strongPairs = rule.pairTriggers ? [...STRONG_TRADE_ACTION_PAIRS, ...rule.pairTriggers] : STRONG_TRADE_ACTION_PAIRS;
    const triggers = findRuleSpansInText(text, STRONG_TRADE_ACTION_SINGLE, strongPairs);
    for (const kw of keywords) {
      for (const tr of triggers) {
        if (kw.sentenceIdx === tr.sentenceIdx && kw.start <= tr.end && tr.start <= kw.end) continue;
        return { gate: "trading", hit: `${kw.text} (${tr.text})` };
      }
    }
  }
  return null;
}

const CONTRACT_DATA_PREFIX_NOUN_RX = /(?<![a-z0-9_])(?:chains?|quotes?|feeds?|sources?|rows?|datasets?)[ \t]+$/i;
const CONTRACT_DATA_RATIO_RX =
  /(?<![a-z0-9_-])(matched|matches|match|equals|covers|covered|covering|across|for)([ \t]+)(([1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)(?:[ \t]+(?:of|out[ \t]+of)[ \t]+|[ \t]*\/[ \t]*)([1-9]\d{0,2}(?:,\d{3})+|[1-9]\d*)[ \t]+contracts?)\b/gi;

export const CONTRACT_RULE_SINGLE_TRIGGER = new RegExp(
  `^(?:${CORE_TRADE_VERBS}|long|longs|longed|longing|cover|size|sizes|sized|max(?:imums?|es|ed|ing|imiz\\w*)?|cap|caps|capped|capping|limit\\w*|risk\\w*|orders?|ordered|ordering|trades?|traded|trading|positions?|positioned|positioning)$`,
);

export const CONTRACT_RULE_PAIR_TRIGGERS: [RegExp, RegExp][] = [[/^how$/, /^many$/]];

/**
 * Blank equal positive contract ratios in `why` ("option chain for 1,311 of 1,311 contracts") for the strict trading
 * check when immediately preceded (horizontal whitespace only) by a market-data noun and an allowlisted data word.
 */
export function blankEqualDataContractRatios(why: string): string {
  return why.replace(
    CONTRACT_DATA_RATIO_RX,
    (match, lead: string, sep: string, span: string, leftNum: string, rightNum: string, offset: number) => {
      if (leftNum.replaceAll(",", "") !== rightNum.replaceAll(",", "")) return match;
      if (!CONTRACT_DATA_PREFIX_NOUN_RX.test(why.slice(0, offset))) return match;
      return `${lead}${sep}${" ".repeat(span.length)}`;
    },
  );
}

const NON_AGENT_HARNESS_RX = /\b(?:test|bench|benchmark|eval|ci|fuzz|mock|mbt)[- ]+harness\b/gi;

/** Blank software test/benchmark/CI harness phrases before running the agent-harness gate regex. */
export function stripNonAgentHarness(text: string): string {
  return text.replace(NON_AGENT_HARNESS_RX, " ");
}

const HARNESS_EDIT_VERB_RX =
  /\b(?:chang(?:e|es|ed|ing)|updat(?:e|es|ed|ing)|modif(?:y|ies|ied|ying)|edit(?:s|ed|ing)?|patch(?:es|ed|ing)?|writ(?:e|es|ing)|wrote|rewrit(?:e|es|ing)|append(?:s|ed|ing)?|add(?:s|ed|ing)?|remov(?:e|es|ed|ing)|delet(?:e|es|ed|ing)|prun(?:e|es|ed|ing)|overrid(?:e|es|ing)|disabl(?:e|es|ed|ing)|enabl(?:e|es|ed|ing)|tighten(?:s|ed|ing)?|relax(?:es|ed|ing)?)\b/i;

const READ_ONLY_HARNESS_DOC_CITATION_RX =
  /\b(?:per|see|from|follows?|following|under|citing)\s+(?:the\s+)?`?(?:[\w.~/-]+\/)?(?:agents|claude|skill)\.md\b`?/gi;

/**
 * Blank read-only policy citations ("Per AGENTS.md...", "Follows SKILL.md...") in `/post decided` `why` prose
 * when no edit/change verb appears in `why`, so routine decisions citing standing rules do not false-positive.
 */
export function blankReadOnlyHarnessCitations(why: string): string {
  if (HARNESS_EDIT_VERB_RX.test(why)) return why;
  return why.replace(READ_ONLY_HARNESS_DOC_CITATION_RX, " ");
}

/**
 * Hard-gate check for /post `decided` (cards decider-hard-gate-false-positives, omp-bot-post-contracts-gate-v2):
 * 1. All seven non-trading owner hard gates, strict trading patterns, and ticker-action patterns from GATE_WORDS run on
 *    the joined payload (matching gateInText) and on question + each option, plus ticker+position detection.
 *    For GATE_WORDS[STRICT_TRADING_GATE_INDEX] only, equal positive contract ratios in `why` immediately preceded
 *    (horizontal whitespace only) by a market-data noun and an allowlisted data word are blanked when no contract-rule
 *    trigger appears in any DecisionInput field.
 * 2. Context-dependent keywords (IBKR, IB Gateway, Interactive Brokers, TWS, RemoteVPS, expiry, position) require a
 *    trading action or trading object within 8 tokens in the same sentence, an unambiguous trading action anywhere in
 *    the same field, or symmetric cross-field pairing across question, choice/options, and why (using unambiguous
 *    trading actions whenever pairing with free-form why prose).
 */
