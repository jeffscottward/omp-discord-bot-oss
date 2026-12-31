/**
 * Auto-decider (owner 2026-11-19, card autogrind-auto-decider).
 *
 * Submodules (all re-exported here for backwards compatibility):
 * - `src/decider-gates.ts`: hard owner-gate detectors for questions & decisions
 * - `src/decider-repeat.ts`: sliding-window auto-pick repeat tracker & escalation
 * - `src/decider-format.ts`: decided-line, digest, and burndown formatting helpers
 */
import { isOtherOption, type AskQuestion } from "./ask.ts";
import { turboHub, turboLog, turboState, turboWarn, type TurboLogHub } from "../core/turbo-log.ts";
import {
  blankEqualDataContractRatios, blankReadOnlyHarnessCitations, CONTEXT_TRADING_RULES, contextTradingGateInText, CONTRACT_RULE_PAIR_TRIGGERS, CONTRACT_RULE_SINGLE_TRIGGER, findRuleSpansInText, stripNonAgentHarness, STRONG_TRADE_ACTION_PAIRS, STRONG_TRADE_ACTION_SINGLE, TICKER_POSITION_RX,
  type DecisionContext, type DecisionInput, type DecisionVerdict, type GateKind,
} from "./decider-gates.ts";
import { DEV_OWN_MENU, isDevDetail } from "./dev-detail.ts";
import { CARD_GATE_WHY, plainWords, TRADING_CONTROL, withoutTitleOrders } from "./card-gate.ts";
import { DEFAULT_MAX_AUTO_REPEATS, evaluateAutoPickRepeat, type AutoDecideRepeatTracker, type AutoRepeatDecision } from "./decider-repeat.ts";
import { proseTail, questionKey } from "./decider-format.ts";

export * from "./decider-gates.ts";
export * from "./decider-repeat.ts";
export * from "./decider-format.ts";

const FILE = "src/decider.ts";

export const GATE_LABEL: Record<GateKind, string> = {
  "live-orders": "arming and live orders",
  trading: "a trading position or order (arming, live orders, risk)",
  risk: "risk settings and size caps",
  money: "money movement",
  security: "security, credentials and access",
  deletion: "deleting data or repos",
  "paid-cost": "new paid costs",
  harness: "harness and agent-behavior changes",
  database: "changing the production database",
  "title-order": "an order to a title company (real estate)",
  "owner-fact": "a fact only the owner has",
};

/** Gate words per kind. Fail-closed: these are broad on purpose; a false hit costs one owner tap, a miss costs more. */
export const GATE_WORDS: [GateKind, RegExp][] = [
  ["live-orders", /\b(?:(?:re-?|dis)?arm(?:s|ed|ing)?|live[- ](?:orders?|trad(?:e|es|ing)|account|money)|(?:place|submit|send|route|cancel|modify)s?\s+(?:[\w/.$-]+\s+){0,5}orders?|go(?:es|ing)?[- ]live|kill[- ]?switch|(?:open|close|roll)\s+(?:a\s+|the\s+|this\s+|these\s+|new\s+)?positions?|(?:buy|sell)[- ]to[- ](?:open|close)|exec(?:ution)?[- ]engine\s+(?:deploy|restart|release)|deploy\s+(?:the\s+)?exec(?:ution)?[- ]engine|exercise)\b/i],
  // Trading context (fail-closed): any question about a position, an order or a broker book is treated as an
  // arming/live-order/risk question, even when it names no gate word ("SLV 55/60C: what do we do?").
  // Split into strict trading terms (index 1) and context-dependent broker/host/expiry/position keywords (index 2,
  // CONTEXT_TRADING_GATE_INDEX) so /post decided can require a trading action next to context-dependent keywords
  // without duplicating GATE_WORDS or changing ask-menu matching or scripts/mc_gates.py literal parsing.
  ["trading", /(?:\b\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)?[CP]\b|\b(?:(?:debit|credit|calendar|vertical|diagonal|bull|bear|put|call|box)\s+spreads?|spreads?\s+(?:width|risk|size)|\d+\s+spreads?|(?:iron\s+)?condors?|tickers?|(?:this|that|the|a|each)\s+trade|copy[- ]trad\w*|(?:your|the|current|\d+)\s+(?:[a-z]{2,5}\s+)?shares|stops?\s+(?:at|to|levels?|prices?)|trailing\s+stops?|strangles?|straddles?|strikes?|\d+\s+contracts?|leaps|copy\s+book|copier|add[- ]back|\d+(?:\.\d+)?\s*%\s+rule|(?:share|stock|option|options)\s+(?:trades?|entr(?:y|ies)|positions?)|vertex\s+(?:engine|orders?|signals?)|(?:long|short)\s+(?:calls?|puts?|options?|shares?|stock)|cash[- ]secured|naked\s+(?:short|puts?|calls?)|roll(?:s|ed|ing)?\s+(?:the\s+)?(?:calls?|puts?|spreads?|options?|legs?))\b)/i],
  ["trading", /\b(?:ibkr|ib\s+gateway|interactive\s+brokers|tws|remotevps|positions?|expir(?:y|ies|ation))\b/i],
  // Verb in any case, ticker in capitals ("Sell TSLA", "BUY SLV"); common dev acronyms are no tickers ("Close PR #3").
  ["trading", /\b(?:[Bb]uy|BUY|[Ss]ell|SELL|[Ee]nter|ENTER|[Ss]hort|SHORT|[Tt]rim|TRIM|[Aa]dd\s+to|ADD\s+TO|[Cc]lose|CLOSE|[Hh]old|HOLD|[Hh]edge|HEDGE)\s+(?:\d+\s+)?(?!(?:PR|MR|CI|UI|API|DB|URL|PDF|CLI|SSH|DNS|JSON|HTML|CSS|EGM|OMP|LLM|KB|ETA|TODO)\b)[A-Z]{2,5}\b/],
  // Review additions (missed phrasings): live trading switches, crypto sends.
  ["live-orders", /\b(?:(?:start|run|turn\s+on|enable|switch)\s+(?:the\s+)?(?:[\w-]+\s+){0,3}(?:live(?![- ](?:check|checks|test|tests|probe|probes|page|site|url|view|demo|preview|data|e2e|bundle|deploy|server|reload))|real[- ]money)|auto[- ]?trad\w*|real[- ]money|paper\s+to\s+live)\b/i],
  // Owner rule 2026-12-10 (card decider-harness-gate): harness, AGENTS/CLAUDE/SKILL.md, system prompts, context overlays, auto-decider.
  ["harness", /(?:🚨[ \t]*⚠|⚠[️]?[ \t]*🚨|\bagent[- ]behaviou?r(?:al)?(?:[- ](?:chang(?:e|es|ed|ing)|updat(?:e|es|ed|ing)|rules?|gates?))?\b|\b(?:chang(?:e|es|ed|ing)|updat(?:e|es|ed|ing)|modif(?:y|ies|ied|ying)|edit(?:s|ed|ing)?|patch(?:es|ed|ing)?|configur(?:e|es|ed|ing)|disabl(?:e|es|ed|ing)|relax(?:es|ed|ing)?|tighten(?:s|ed|ing)?|overrid(?:e|es|ing))\s+(?:the\s+|our\s+|this\s+)?(?:(?:agent|omp)[- ]?)?`?harness`?\b(?![-/])|(?<![-/])\b(?:(?:agent|omp)[- ])?`?harness`?[- ](?:chang(?:e|es|ed|ing)|checks?|hooks?|rules?|behaviou?r|gates?|guardrails?|polic(?:y|ies))\b|\b(?:chang(?:e|es|ed|ing)|checks?|hooks?|rules?|gates?|guardrails?|polic(?:y|ies))\s+(?:to|in|for|on)\s+(?:the\s+|our\s+|this\s+)?(?:(?:agent|omp)[- ]?)?`?harness`?\b(?![-/])|\b(?:agents|claude|skill)\.md\b|\bsystem[- ]prompts?\b|\bcontext[- ]overlays?\b|\bauto[- ]?decid(?:er|e|ing)\b)/iu],
  // Card gate-label-db-migration: a migration or schema change of the production database. scripts/mc_gates.py approval_block
  // reads it too: such a card is never approved without the owner. Match it on gateTarget(): Markdown marks and line wraps are out.
  ["database", /\b(?:(?:migrations?(?:[_-][\w-]{0,80})?|(?:db|database|schema)[- ](?:changes?|updates?|upgrades?|push)|db:(?:migrate|push)|alter[- ]table|ddl|(?:prisma|drizzle(?:-kit)?|alembic|supabase|knex|typeorm|flyway|liquibase)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,2}?(?:migrate|push|upgrade)|(?:manage\.py|npm|pnpm|bun|yarn|npx)[^\S\n]+(?:run[^\S\n]+)?[\w:-]{0,30}migrat[\w:-]{0,30})(?:[^\S\n]+[^\s;!?]*[^\s.;!?]){0,10}?[^\S\n]+(?:\(?(?:on|in|into|to|against|for|at)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b(?![- ](?:builds?|code|bundles?|mode|logs?|docs?|pages?)\b)|\((?:prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b(?![- ](?:builds?|code|bundles?|mode|logs?|docs?|pages?)\b))|(?:prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b(?![- ](?:builds?|code|bundles?|mode|logs?|docs?|pages?)\b)(?:[- ](?:db|database|schema|data|postgres(?:ql)?))?(?:[-:,]?[^\S\n]+[^\s;!?]*[^\s.;!?]){0,3}?[-:,]?(?:-|[^\S\n]+)(?:migrations?(?:[_-][\w-]{0,80})?|(?:db|database|schema)[- ](?:changes?|updates?|upgrades?|push)|db:(?:migrate|push)|alter[- ]table|ddl|(?:prisma|drizzle(?:-kit)?|alembic|supabase|knex|typeorm|flyway|liquibase)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,2}?(?:migrate|push|upgrade)|(?:manage\.py|npm|pnpm|bun|yarn|npx)[^\S\n]+(?:run[^\S\n]+)?[\w:-]{0,30}migrat[\w:-]{0,30})|migrat(?:e|es|ed|ing)[^\S\n]+(?:(?:the|our)[^\S\n]+)?(?:prod(?:uction)?(?=[^\S\n]*(?:$|[\n?.,;:!)]|(?:now|first|today|tonight|and|then|to|before|with)\b))|(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}(?:prod(?:uction)?[- ](?:\w+[^\S\n]+)?(?:tables?|db|database|schema|supabase|neon|postgres(?:ql)?)|live[- ](?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema))|(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,2}(?:db|database|schema|tables?|data)[^\S\n]+(?:[^\s;!?]*[^\s.;!?][^\S\n]+){0,4}?\(?(?:on|in|into|to|against|for|at)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b(?![- ](?:builds?|code|bundles?|mode|logs?|docs?|pages?)\b))|(?:run|appl(?:y|ies)|execut(?:e|es|ing))[^\S\n]+(?:[^\s;!?]*[^\s.;!?][^\S\n]+){0,4}?(?:sql|[\w./-]+\.sql|0\d{3}\w*)\)?[^\S\n]+(?:[^\s;!?]*[^\s.;!?][^\S\n]+){0,3}?\(?(?:on|in|into|to|against|for|at)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b(?![- ](?:builds?|code|bundles?|mode|logs?|docs?|pages?)\b)|(?:alter|chang(?:e|es|ing)|modify|updat(?:e|es|ing)|upgrad(?:e|es|ing)|write[^\S\n]+to)[^\S\n]+(?:(?:the|our)[^\S\n]+)?(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,2}?(?:prod(?:uction)?[- ](?:\w+[^\S\n]+)?(?:tables?|db|database|schema|supabase|neon|postgres(?:ql)?)|live[- ](?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema))\b(?![^\S\n]+(?:log-?ins?|passwords?|credentials?|users?|urls?|keys?|tokens?)\b)|(?:add|drop|creat|renam|remov|alter|modif|chang|updat|push|appl)\w*[^\S\n]+(?:[^\s;!?]*[^\s.;!?][^\S\n]+){0,4}?(?:columns?|tables?|index(?:es)?|constraints?|enums?|schemas?)[^\S\n]+(?:[^\s;!?]*[^\s.;!?][^\S\n]+){0,5}?(?:on|in|to|from|of)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:(?:prod(?:uction)?[- ](?:\w+[^\S\n]+)?(?:tables?|db|database|schema|supabase|neon|postgres(?:ql)?)|live[- ](?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema))|prod(?:uction)?(?=[^\S\n]*(?:$|[\n?.,;:!)])))|migrations?\b[^\n]{0,200}?[.;!?][^\S\n]+(?:[\w'-]+[,:]?[^\S\n]+){0,3}?(?:run|apply|execute|push|repeat|start)[^\S\n]+(?:it|them|this|these)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?\(?(?:on|in|to|against)[^\S\n]+(?:[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b|migrat(?:e|ions?)\b[^\n]{0,200}?\b(?:target|environment|env|database|db|host)[^\S\n]*[:=][^\S\n]*(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b|(?:target|environment|env|database|db|host)[^\S\n]*[:=][^\S\n]*(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b[^\n]{0,200}?\bmigrat(?:e|ions?)\b|prod(?:uction)?\s+migrations?|migrations?(?:[^\S\n]+#?\d{3}\w*)?[^\S\n]+[-–—][^\S\n]+(?:(?:(?!(?:non|pre|no)[-_.])[\w.-]{1,40}[-_.])?prod(?:uction)?(?:_\w+)?|live[- ](?:(?:(?!(?:from|to|in|on|with|and|or|for|of|by|at|so|then|that|which)\b)[^\s;!?,]*[^\s.;!?,][^\S\n]+){0,3}?(?:db|database|schema|supabase|neon|postgres(?:ql)?)|(?:[\w-]+[^\S\n]+)?(?:site|server|app|environment)))\b(?=[^\S\n]*(?:$|[\n?.,;:!)]))|migrate:prod\w*|migrations?[\s_#-]{1,3}\d{3,}[\s\S]{0,300}?\bprod(?:uction)?\b|prod(?:uction)?\b[\s\S]{0,300}?\bmigrations?[\s_#-]{1,3}\d{3,})/i],
  ["risk", /\b(?:(?:daily\s+|weekly\s+)?loss\s+limits?|drawdown|(?:loss|risk|exposure|size|per[- ]trade|position|trade|daily|weekly)\s+(?:caps?|limits?)|risk\s+(?:settings?|limits?|caps?|budgets?|rules?|parameters?|gates?)|size\s+caps?|premium\s+caps?|position[- ]siz(?:e|es|ing)|sizing|max(?:imum)?[- ](?:\w+\s+){0,2}loss(?:es)?|stop[- ]loss(?:es)?|leverage|%\s*(?:of\s+)?nlv|nlv|margin\s+(?:requirements?|calls?|usage|limits?)|options[- ]only|defined[- ]risk)\b/i],
  ["money", /\b(?:transfer(?:s|ring)?\s+(?:money|funds|cash|\$)|(?:withdraw(?:al|als|ing)?|deposit(?:s|ing)?)\b|wire(?:s|d)?\s+(?:money|funds|transfer)|payments?|pay\s+(?:for|out|the|an?)|refunds?|invoices?|move\s+(?:the\s+)?(?:money|funds|cash)|fund(?:ing)?\s+(?:the|an?)\s+account|money\s+(?:movement|split)|\b(?:btc|eth|usdc|usdt|bitcoin|ethereum|crypto(?:currency)?|wallet)\b|send\s+[\d.]+\s+\w+\s+to|(?:move|shift)\s+(?:part\s+of\s+)?(?:the\s+)?(?:\w+[- ])?(?:share|allocation|capital))/i],
  ["security", /\b(?:passwords?|passphrases?|credentials?|secrets?|(?:bot|api|access|auth|discord|github|gitlab|gh|bearer|refresh|session|oauth|personal|ntfy)\s+tokens?|api[- ]keys?|revok\w*|rotat\w*\s+(?:[\w/.-]+\s+){0,4}keys?|ssh[- ]keys?|private[- ]keys?|2fa|mfa|otp|one-time\s+codes?|recovery\s+codes?|sign(?:ed|s)?[- ]?ins?|log(?:ged|s)?[- ]?ins?|security|cves?|vulnerabilit\w*|privacy|private\s+data|personal\s+data|leak(?:s|ed)?|cloud\s+approval|(?:send|upload|share)s?\s+(?:[\w/.-]+\s+){0,10}(?:to|with)\s+(?:claude|codex|openai|anthropic|openrouter|google|the\s+cloud|cloud)|public\s+(?:\w+\s+)?(?:repo|repository)|permissions?|sudo(?:ers)?|pam|firewall|funnel|(?:grant|revoke|give|remove)\s+(?:\w+\s+)?access|access\s+(?:to|for|rights|control|policy)|authenticat\w*|authoriz\w*|oauth|1password|vault|encrypt\w*|luks|tpm|secure\s+boot|acl|user\s+accounts?|exposed?\s+(?:to\s+)?(?:the\s+)?internet|public(?:ly)?\s+(?:repo|link|url|share))\b/i],
  ["security", /🔐/u],
  ["deletion", /\b(?:delet(?:e|es|ed|ing|ion)|wip(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|destroy\w*|eras(?:e|es|ed|ing)|rm\s+-r\w*|force[- ]push\w*|drop\s+(?:the\s+)?(?:table|database|db|schema|bucket|volume)s?|remov(?:e|es|ing)\s+(?:the\s+)?(?:repo|repository|data|database|branch|bucket|volume|backups?|files?|folders?)|archiv(?:e|es|ing)\s+(?:the\s+)?(?:repo|repository)|prod(?:uction)?\s+migrations?)\b/i],
  ["paid-cost", /(?:\b(?:paid\s+(?:plans?|tiers?|apis?|services?|subscriptions?|providers?|models?)|(?:new|extra|monthly|recurring|added)\s+costs?|subscriptions?|purchas(?:e|es|ed|ing)|buy(?:ing)?\s+(?:a|an|the|more)\b|billing|credit\s+card|per[- ]token|upgrade\s+(?:the\s+|our\s+)?plan|openrouter\s+credit)\b|\$\s?\d)/i],
  // Review additions (missed phrasings, 2026-11-19).
  ["security", /(?:\b(?:repo|repository)\s+public\b|\bwebhooks?\b|(?:^|[\s(`'"])\.env\b|\bopen\s+(?:the\s+)?ports?\b|\bports?\s+\d+\s+(?:to|on)\b|\bexpose\w*\b)/i],
  ["deletion", /\b(?:drop\s+(?:the\s+)?[\w.]+\s+tables?|truncat\w+|reset\s+--hard|git\s+clean|overwrit\w+|clobber\w*)\b/i],
  ["paid-cost", /(?:\b\d+(?:\.\d+)?\s*(?:usd|eur|gbp|dollars?|euros?)\b|\b(?:pro|team|business|enterprise|premium|plus)\s+(?:tier|plan|subscription)\b|\bper\s+month\b|\ba\s+month\b|\/\s?mo(?:nth)?\b)/i],
  // Card fm-12h-triage (2026-11-29): "Approve 4ujmy5f9?" was auto-picked as "no hard gate". A question about a pending
  // approval request (an 8-char id from src/approvals.ts) is the owner's security gate: only his Approve tap counts.
  ["security", /(?:\b(?:approve|deny|reject)\s+(?:request\s+|approval\s+)?`?(?=[a-z2-9]{0,7}[2-9])[a-z2-9]{8}`?(?![a-z0-9])|\bapproval\s+(?:request\s+)?`[a-z2-9]{8}`|!deny\s+[a-z2-9]{8}\b)/i],
];

export interface DeciderVerdict {
  kind: "owner" | "pick" | "delegate";
  /** "owner": which gate (first hit), and the words that hit it. */
  gate?: GateKind;
  hit?: string;
  /** "pick": the option index. */
  index?: number;
  why: string;
}

/** Resolve an explicit `gate` marker (prototype-safe; unknown kinds fail closed to `"owner-fact"`). */
function explicitGate(gate?: string): { gate: GateKind; hit: string } | null {
  if (!gate?.trim()) return null;
  const g = gate.trim().toLowerCase();
  return { gate: Object.hasOwn(GATE_LABEL, g) ? (g as GateKind) : "owner-fact", hit: `marked gate "${gate}"` };
}

/** First gate a question hits, or null. An explicit `gate` marker wins (unknown kinds count as owner-fact). */
export function gateOf(q: AskQuestion): { gate: GateKind; hit: string } | null {
  const marked = explicitGate(q.gate);
  if (marked) return marked;
  // Checked: the question, every option and every option description.
  const g = gateInText([q.question, ...q.options, ...(q.descriptions ?? [])].join("\n"));
  return g && g.gate !== "title-order" ? g : databaseInAnswer(q.question, [...q.options, ...(q.descriptions ?? [])]) ?? g;
}

/** "Where should the migration run?" with the answer "Production": the two together name the gate. */
function databaseInAnswer(question: string, answers: string[]): { gate: GateKind; hit: string } | null {
  const rx = GATE_WORDS.find(([gate]) => gate === "database")![1];
  // Only the text near the join can match here; the caller reads the rest. Also each asking sentence alone: "Where do I run the migration? The tests passed."
  const asks = [...new Set([question, ...question.split(/(?<=[.?!\n])/).filter((s) => s.endsWith("?") && /migrat|schema|sql|ddl|\bdb\b|database|column|table/i.test(s))])].map((s) => s.slice(-600).replace(/[\s?.!:]+$/, ""));
  for (const a of answers)
    for (const ask of asks) {
      const m = gateTarget("database", `${ask} on ${a.slice(0, 600).replace(/^\W*(?:yes|ok|okay)\b[\s,:.!-]*/i, "")}`).match(rx);
      if (m) return { gate: "database", hit: m[0] };
    }
  return null;
}

/**
 * Card fm-12h-triage (review): approval ids may hold no digit (`cfxrcmdi`), which the GATE_WORDS digit rule misses.
 * main.ts registers a lookup of real ids (src/approvals.ts store); "approve|deny|reject <known id>" is then a gate too.
 */
let knownApprovalId: ((id: string) => boolean) | null = null;
export function setApprovalIdCheck(fn: ((id: string) => boolean) | null): void {
  knownApprovalId = fn;
}

/** `text` as the words of `gate` read it (scripts/mc_gates.py gate_target). */
export function gateTarget(gate: string, text: string): string {
  if (gate === "harness") return stripNonAgentHarness(text);
  // "**production** migration", and "run the migration\non production": a line that starts in lower case goes on from the one before.
  // A mark between two words becomes a space, so that it never joins them.
  if (gate === "database") return text.replace(/[[\]]/g, " ").replace(/(?<=[\p{L}\p{N}_])[*`"“”]+(?=[\p{L}\p{N}_])/gu, " ").replace(/[*`"“”]|(?<![A-Za-z])['‘’]|['‘’](?![A-Za-z])|(?<!\w)_+|(?<!_)_+(?!\w)/g, "").replace(/\n[^\S\n]*(?=[a-z0-9(])/g, " ");
  return text;
}

/**
 * The first gate of `find`, where an order to a title company is no trading order (card gate-label-title-orders). `whole` holds all
 * the words that `find` reads. When only that order gave the gate, it stays an owner gate with its own label, so no text loses its gate.
 */
function besideTitleOrders(whole: string, find: (read: (s: string) => string) => { gate: GateKind; hit: string } | null): { gate: GateKind; hit: string } | null {
  const all = find((s) => s), own = withoutTitleOrders(whole);
  if (!all || own === whole) return all;
  return find(withoutTitleOrders) ?? tradingWord(own) ?? { gate: "title-order", hit: all.hit };
}

/** First gate word in free text, or null. */
export const gateInText = (text: string): { gate: GateKind; hit: string } | null => besideTitleOrders(text, (read) => gateWord(read(text)));

function gateWord(text: string): { gate: GateKind; hit: string } | null {
  for (const [gate, rx] of GATE_WORDS) {
    const m = gateTarget(gate, text).match(rx);
    if (m) return { gate, hit: m[0] };
  }
  if (knownApprovalId)
    for (const m of text.matchAll(/\b(?:approve|deny|reject)\s+(?:request\s+|approval\s+)?`?([a-z2-9]{8})`?(?![a-z0-9])/gi))
      if (knownApprovalId(m[1]!.toLowerCase())) return { gate: "security", hit: m[0] };
  return null;
}

/**
 * Card gate-menu-auto-approve (owner 2026-12-24): the trading, harness or production database gate that keeps a card gate an owner menu, or
 * null. Broader than gateInText: every such kind counts, not only the first hit, and any writing of the words.
 */
export const tradingGateInText = (text: string): { gate: GateKind; hit: string } | null => besideTitleOrders(text, (read) => tradingWord(read(text)));

function tradingWord(text: string): { gate: GateKind; hit: string } | null {
  const plain = plainWords(text);
  for (const [gate, rx] of GATE_WORDS) {
    if (gate !== "live-orders" && gate !== "risk" && gate !== "trading" && gate !== "harness" && gate !== "database") continue;
    const m = gateTarget(gate, text).match(rx) ?? (gate === "live-orders" || gate === "risk" ? plain.match(rx) : null);
    if (m) return { gate, hit: m[0] };
  }
  const m = plain.match(TRADING_CONTROL);
  return m && { gate: "trading", hit: m[0] };
}

/** A hard gate other than a deletion: src/ask/dev-detail.ts checks itself what is deleted. */
const devGate = (text: string): boolean =>
  GATE_WORDS.some(([gate, rx]) => gate !== "deletion" && rx.test(gateTarget(gate, text))) || !!tradingGateInText(text);

/** Card ask-no-developer-detail (owner 2026-12-29): the text asks only for the cleanup of test leftovers or a test run. */
export const devDetail = (text: string): boolean => isDevDetail(text, devGate);

export const DEV_DETAIL_WHY = "owner rule 2026-12-29: test cleanup and test runs are developer details";
/** Gates that a job may name on such a question by mistake. Every other marked gate stays an owner menu. */
const DEV_DETAIL_GATES: readonly string[] = ["security", "deletion"];

/** The link line that a card post ends with. */
const ANCHOR_LINE = /^[-\s]*⚓ (?:item:[\w.-]+|\[Chief dashboard ↗\]\(<?https:\/\/[^>\s)]+>?\))\s*$/gm;

/** The one question of a set that is, with all text around it, a developer detail with a recommended option. Our own rig menus are decided in scripts/mc_releasable.py. */
function devDetailPick(questions: AskQuestion[], prose: string): DeciderVerdict | null {
  const q = questions[0];
  const g = questions.length === 1 && q ? gateOf(q) : null;
  const index = q ? recommendedIndex(q) : null;
  if (!q || !g || index === null || !DEV_DETAIL_GATES.includes(g.gate) || DEV_OWN_MENU.test(q.question)) return null;
  // Another option than "keep it as it is" is a real choice.
  const others = q.options.filter((o, i) => i !== index && !isOtherOption(o));
  if (others.some((o) => !/^\W*(?:no|keep|leave|not now|nothing)\b/i.test(o)) || [...others, ...(q.descriptions ?? []).filter((_, i) => i !== index)].some(devGate)) return null;
  if (!devDetail([q.question, q.options[index]!, q.descriptions?.[index] ?? "", prose.replace(ANCHOR_LINE, "")].join("\n"))) return null;
  return { kind: "pick", index, why: DEV_DETAIL_WHY };
}

/** Index of the strict trading entry in GATE_WORDS (contains `\d+\s+contracts?`). */
export const STRICT_TRADING_GATE_INDEX = 1;
/** Index of the context-dependent trading entry in GATE_WORDS (broad on ask menus; action-scoped on /post decided). */
export const CONTEXT_TRADING_GATE_INDEX = 2;


/** `ownerCard`: SetContext.ownerCard, known only after src/http.ts found the card. */
export function gateOfDecision(d: DecisionInput, ownerCard = false): { gate: GateKind; hit: string } | null {
  const marked = explicitGate(d.gate);
  if (marked) return marked;
  const whole = [d.question, d.choice, d.why, ...(d.options ?? [])].join("\n");
  if (!ownerCard && devDetail(whole)) return null;
  return besideTitleOrders(whole, (read) => decisionGate({ question: read(d.question), choice: read(d.choice), why: read(d.why), options: d.options?.map(read) }));
}

function decisionGate(d: DecisionInput): { gate: GateKind; hit: string } | null {
  const options = d.options ?? [];
  const fields = [d.question, d.choice, d.why, ...options];
  const strictTexts = [fields.join("\n"), ...options.map((opt) => `${d.question}\n${opt}`)];
  const dataWhy =
    /\bcontracts?\b/i.test(d.why) &&
    !fields.some((f) => findRuleSpansInText(f, CONTRACT_RULE_SINGLE_TRIGGER, CONTRACT_RULE_PAIR_TRIGGERS).length > 0)
      ? blankEqualDataContractRatios(d.why)
      : d.why;
  const strictTradingTexts = [[d.question, d.choice, dataWhy, ...options].join("\n"), ...strictTexts.slice(1)];
  const harnessTexts = [
    [d.question, d.choice, blankReadOnlyHarnessCitations(d.why), ...options].join("\n"),
    ...strictTexts.slice(1),
  ];
  for (let i = 0; i < GATE_WORDS.length; i++) {
    if (i === CONTEXT_TRADING_GATE_INDEX) continue;
    const [gate, rx] = GATE_WORDS[i]!;
    const candidates = i === STRICT_TRADING_GATE_INDEX ? strictTradingTexts : gate === "harness" ? harnessTexts : strictTexts;
    for (const text of candidates) {
      const m = gateTarget(gate, text).match(rx);
      if (m) return { gate, hit: m[0] };
    }
  }
  for (const text of strictTexts) {
    const m = text.match(TICKER_POSITION_RX);
    if (m) return { gate: "trading", hit: m[0] };
  }
  for (const f of fields) {
    const hit = contextTradingGateInText(f);
    if (hit) return hit;
  }
  const database = databaseInAnswer(d.question, [d.choice, ...options]);
  if (database) return database;
  // Symmetric cross-field context check (pair triggers stay sentence-local via findRuleSpansInText).
  const answerTexts = [d.choice, ...options];
  const headTexts = [d.question, ...answerTexts];
  for (const rule of CONTEXT_TRADING_RULES) {
    const strongPairs = rule.pairTriggers ? [...STRONG_TRADE_ACTION_PAIRS, ...rule.pairTriggers] : STRONG_TRADE_ACTION_PAIRS;
    const qKeywords = findRuleSpansInText(d.question, rule.singleKeyword, rule.pairKeywords);
    if (qKeywords.length) {
      for (const ans of answerTexts) {
        const triggers = findRuleSpansInText(ans, rule.singleTrigger, rule.pairTriggers);
        if (triggers.length) return { gate: "trading", hit: `${qKeywords[0]!.text} (${triggers[0]!.text})` };
      }
      const whyTriggers = findRuleSpansInText(d.why, STRONG_TRADE_ACTION_SINGLE, strongPairs);
      if (whyTriggers.length) return { gate: "trading", hit: `${qKeywords[0]!.text} (${whyTriggers[0]!.text})` };
    }
    const qTriggers = findRuleSpansInText(d.question, rule.singleTrigger, rule.pairTriggers);
    if (qTriggers.length) {
      for (const ans of answerTexts) {
        const keywords = findRuleSpansInText(ans, rule.singleKeyword, rule.pairKeywords);
        if (keywords.length) return { gate: "trading", hit: `${keywords[0]!.text} (${qTriggers[0]!.text})` };
      }
    }
    for (const ans of answerTexts) {
      const ansKeywords = findRuleSpansInText(ans, rule.singleKeyword, rule.pairKeywords);
      if (ansKeywords.length) {
        const whyTriggers = findRuleSpansInText(d.why, STRONG_TRADE_ACTION_SINGLE, strongPairs);
        if (whyTriggers.length) return { gate: "trading", hit: `${ansKeywords[0]!.text} (${whyTriggers[0]!.text})` };
      }
    }
    const whyKeywords = findRuleSpansInText(d.why, rule.singleKeyword, rule.pairKeywords);
    if (whyKeywords.length) {
      for (const head of headTexts) {
        const headTriggers = findRuleSpansInText(head, STRONG_TRADE_ACTION_SINGLE, strongPairs);
        if (headTriggers.length) return { gate: "trading", hit: `${whyKeywords[0]!.text} (${headTriggers[0]!.text})` };
      }
    }
  }
  return null;
}

/**
 * Card risk values that always keep the owner (same list as scripts/mc_gates.py DANGEROUS; a parity test reads that
 * file, so the two cannot drift).
 */


export const DANGEROUS_RISKS = ["orders", "arming", "engine-deploy", "secrets", "destructive", "risk-settings", "money", "paid-cost"];

/** Auto-decisions per channel per hour; at this count the next set goes to the owner. */
export const AUTO_BURST = 12;

export const DELEGATE_NOTE =
  "Not an owner gate (owner rule 2026-11-19, card autogrind-auto-decider). Decide it yourself: ask the matching " +
  "knowledge base (trading KBs; ~/Github/knowledge-bases/ai/cole-medin for development; others in " +
  "~/Github/knowledge-bases/catalog.json), else reason from first principles. Then post the decision to the bot's /post " +
  "with a `decided` field ({question, choice, why, sources, options}) so it is logged and the owner can reverse it. Ask the " +
  'owner only for a hard gate (add "gate": "<kind>" to the question).';

/** The option that the asker recommends, null when there is none or it is "Other". */
function recommendedIndex(q: AskQuestion): number | null {
  const r = q.recommended;
  return !q.multi && typeof r === "number" && Number.isInteger(r) && r >= 0 && r < q.options.length && !isOtherOption(q.options[r]!) ? r : null;
}

/** Classify one question. Deterministic; no model call. */
export function decide(q: AskQuestion): DeciderVerdict {
  const g = gateOf(q);
  if (g) return { kind: "owner", gate: g.gate, hit: g.hit, why: `hard gate: ${GATE_LABEL[g.gate]} ("${g.hit}")` };
  const index = recommendedIndex(q);
  if (index !== null) return { kind: "pick", index, why: "no hard gate; the asker's recommended option" };
  return { kind: "delegate", why: q.multi ? "no hard gate; a multi-select question goes back to the asker" : "no hard gate and no recommended option: the asker decides" };
}

/** The prose an ask block came with, as the gate check reads it: code fences and quote lines removed, last 600 chars. */

export interface SetContext {
  /** Kill switch off (config, state flag or unreadable state): every set goes to the owner. */
  off?: boolean;
  /** The card's `risk` field (from items.json); undefined = no card or not readable. */
  cardRisk?: string;
  /** The card named but items.json could not be read: fail-closed. */
  cardUnknown?: boolean;
  /** Card gate-menu-auto-approve: the card this set approves (card-gate.ts cardGateId + cardGateAllowed). */
  cardGate?: string;
  /** Its title and note (card-gate.ts cardGateOf): a trading control in them keeps the menu. */
  cardText?: string;
  /** A trading card or the owner's own card: no question of it is a developer detail (devDetailPick). */
  ownerCard?: boolean;
  /** Prose around the ask block (sendText's text without the block). */
  prose?: string;
  /** True when the channel had AUTO_BURST or more auto-decisions in the last hour (a loop or a runaway asker). */
  burst?: boolean;
  /** True when this question was delegated before (same card, else channel, within 24 h) and is asked again. */
  delegatedBefore?: (q: AskQuestion) => boolean;
  /** Channel id for repeat-loop tracking and structured turboLog telemetry. */
  channelId?: string;
  /** Card id for repeat-loop tracking and structured turboLog telemetry. */
  cardId?: string;
  /** Timestamp (ms) for repeat window checks. */
  now?: number;
  /** Optional bounded repeat tracker; records & escalates repeated auto-decided questions. */
  repeatTracker?: AutoDecideRepeatTracker;
  /** Optional stateless lookup of prior auto-pick repeats in the last 24 h for a question. */
  autoPickRepeatCount?: (q: AskQuestion) => number;
  /** Repeat count threshold for escalation to owner (default DEFAULT_MAX_AUTO_REPEATS = 2). */
  maxRepeats?: number;
  /** Optional TurboLogHub for telemetry. */
  hub?: TurboLogHub;
}

export type SetVerdict =
  | {
      owner: true;
      why: string;
      gate?: GateKind;
      hit?: string;
      qid?: string;
      escalate?: boolean;
      reason?: string;
      repeatCount?: number;
    }
  | {
      owner: false;
      verdicts: DeciderVerdict[];
      escalate?: false;
      repeatCount?: number;
      repeatWarned?: boolean;
    };

/**
 * Classify one ask set (card autogrind-auto-decider design, set level): any hard-gate question, a dangerous card risk,
 * a gate word in the prose, the kill switch, a repeated delegated question, or a repeat auto-decide loop sends the WHOLE
 * set to the owner. Otherwise each question is picked or delegated.
 */
export function classifySet(questions: AskQuestion[], ctx: SetContext = {}): SetVerdict {
  const hub = ctx.hub ?? turboHub;
  const emitOwner = (v: Extract<SetVerdict, { owner: true }>, eventType: string): SetVerdict => {
    const logFn = v.escalate || ctx.burst ? turboWarn : turboLog;
    logFn(
      { file: FILE, line: 459, fn: "classifySet", channelId: ctx.channelId, cardId: ctx.cardId, label: "auto-decide-owner" },
      "classifySet",
      { owner: true, why: v.why, gate: v.gate, escalate: Boolean(v.escalate), reason: v.reason, repeatCount: v.repeatCount },
      undefined,
      hub,
    );
    turboState(
      {
        file: FILE,
        line: 467,
        fn: "classifySet",
        machineId: "askApproval",
        actorId: `decider:${ctx.channelId ?? "unknown"}`,
        channelId: ctx.channelId,
        cardId: ctx.cardId,
        prevState: v.escalate ? "repeatWarned" : "evaluating",
        nextState: "awaitingOwner",
        eventType,
        stateContext: { gate: v.gate, reason: v.reason, repeatCount: v.repeatCount },
      },
      hub,
    );
    return v;
  };

  // Card gate-menu-auto-approve: the gate (and so the card's risk) is what this question is about; the kill switch, an
  // unreadable card and the burst limit still send it to the owner.
  const ctxGate = ownerContextGate(ctx.cardGate ? { ...ctx, cardRisk: undefined } : ctx);
  if (ctxGate) return emitOwner(ctxGate.verdict, ctxGate.eventType);
  const trading = ctx.cardGate ? tradingGateInText([questions[0]!.question, ...(questions[0]!.descriptions ?? []), ctx.cardText ?? "", ctx.prose ?? ""].join("\n")) : null;
  // A title-company order on the card: the menu names the hard gate that the question is about.
  const onCard = trading?.gate === "title-order" ? gateOf(questions[0]!) ?? trading : trading;
  if (onCard) return emitOwner({ owner: true, why: `hard gate on the card: ${GATE_LABEL[onCard.gate]} ("${onCard.hit}")`, ...onCard }, "HARD_GATE_OWNER");
  if (ctx.cardGate) {
    turboLog(
      { file: FILE, fn: "classifySet", channelId: ctx.channelId, cardId: ctx.cardGate, label: "auto-decide-card-gate" },
      "classifySet",
      { owner: false, cardGate: ctx.cardGate },
      undefined,
      hub,
    );
    return { owner: false, verdicts: [{ kind: "pick", index: 0, why: CARD_GATE_WHY }] };
  }
  const prose = ctx.prose ? proseTail(ctx.prose) : "";
  const dev = ctx.ownerCard ? null : devDetailPick(questions, ctx.prose ?? "");
  const verdicts = dev ? [dev] : questions.map(decide);
  const gi = verdicts.findIndex((v) => v.kind === "owner");
  if (gi >= 0) {
    return emitOwner(
      { owner: true, why: verdicts[gi]!.why, gate: verdicts[gi]!.gate, hit: verdicts[gi]!.hit, qid: questions[gi]!.id },
      "HARD_GATE_OWNER",
    );
  }
  const p = prose && !dev ? gateInText(prose) : null;
  if (p) {
    return emitOwner(
      { owner: true, why: `hard gate in the message text: ${GATE_LABEL[p.gate]} ("${p.hit}")`, gate: p.gate, hit: p.hit },
      "HARD_GATE_OWNER",
    );
  }
  // A delegated question asked again means the asker could not decide it: the owner sees it.
  const di = verdicts.findIndex((v, i) => v.kind === "delegate" && ctx.delegatedBefore?.(questions[i]!));
  if (di >= 0) {
    return emitOwner(
      { owner: true, escalate: true, reason: "delegated_repeat", why: "delegated before within 24 h and asked again (the asker could not decide)", qid: questions[di]!.id },
      "AUTO_DECIDE_ESCALATE",
    );
  }

  // Break the live 24h auto-decide repeat loop by tracking repeats per (channelId, cardId, question) and escalating.
  if (ctx.repeatTracker || ctx.autoPickRepeatCount) {
    const channelId = ctx.channelId ?? "unknown";
    const maxRepeats = Math.max(1, ctx.maxRepeats ?? DEFAULT_MAX_AUTO_REPEATS);
    // Check all questions BEFORE mutating repeatTracker so an escalated set never pollutes sibling counts.
    for (const q of questions) {
      const preview = ctx.repeatTracker
        ? ctx.repeatTracker.peek({
            channelId,
            question: q.question,
            cardKey: ctx.cardId,
            now: ctx.now,
            maxRepeats: ctx.maxRepeats,
          })
        : (() => {
            const prior = Math.max(0, Math.floor(ctx.autoPickRepeatCount!(q)));
            const repeated = prior >= 1;
            const escalate = prior >= maxRepeats;
            return {
              repeatCount: prior,
              maxRepeats,
              repeated,
              escalate,
              reason: (escalate ? "auto_decide_repeat_loop" : repeated ? "repeat_warned" : "first_seen") as AutoRepeatDecision["reason"],
              key: `${channelId}::${ctx.cardId?.trim() || "*"}::${questionKey(q.question)}`,
            };
          })();
      if (preview.escalate) {
        turboWarn(
          { file: FILE, line: 555, fn: "classifySet", channelId, cardId: ctx.cardId, label: "auto-decide-repeat-escalate" },
          "repeatEscalate",
          { key: preview.key, repeatCount: preview.repeatCount, maxRepeats: preview.maxRepeats, reason: preview.reason },
          `auto-decide repeat loop (${preview.repeatCount}/${preview.maxRepeats}); escalating to owner`,
          hub,
        );
        return emitOwner(
          {
            owner: true,
            escalate: true,
            reason: "auto_decide_repeat_loop",
            repeatCount: preview.repeatCount,
            qid: q.id,
            why: `auto-decide repeat loop (${preview.repeatCount} repeat${preview.repeatCount === 1 ? "" : "s"} in 24 h); escalating to owner`,
          },
          "AUTO_DECIDE_ESCALATE",
        );
      }
    }

    let highestRepeat = 0;
    let warned = false;
    for (const q of questions) {
      const decision = evaluateAutoPickRepeat({
        channelId,
        question: q.question,
        cardKey: ctx.cardId,
        tracker: ctx.repeatTracker,
        priorCount: ctx.autoPickRepeatCount ? ctx.autoPickRepeatCount(q) : undefined,
        maxRepeats: ctx.maxRepeats,
        now: ctx.now,
        hub,
      });
      if (decision.repeatCount > highestRepeat) highestRepeat = decision.repeatCount;
      if (decision.repeated) warned = true;
    }
    if (warned) {
      return { owner: false, verdicts, escalate: false, repeatCount: highestRepeat, repeatWarned: true };
    }
  }

  turboLog(
    { file: FILE, line: 547, fn: "classifySet", channelId: ctx.channelId, cardId: ctx.cardId, label: "auto-decide-auto" },
    "classifySet",
    { owner: false, count: verdicts.length, kinds: verdicts.map((v) => v.kind) },
    undefined,
    hub,
  );
  turboState(
    {
      file: FILE,
      line: 555,
      fn: "classifySet",
      machineId: "askApproval",
      actorId: `decider:${ctx.channelId ?? "unknown"}`,
      channelId: ctx.channelId,
      cardId: ctx.cardId,
      prevState: "evaluating",
      nextState: "autoAnswered",
      eventType: "AUTO_DECIDE_PICK",
    },
    hub,
  );
  return { owner: false, verdicts };
}

function ownerContextGate(
  ctx: Pick<SetContext, "off" | "cardUnknown" | "burst" | "cardRisk">,
): { verdict: Extract<SetVerdict, { owner: true }>; eventType: string } | null {
  if (ctx.off) return { verdict: { owner: true, why: "auto-decider is off" }, eventType: "HARD_GATE_OWNER" };
  if (ctx.cardUnknown) return { verdict: { owner: true, why: "the card's risk could not be read" }, eventType: "HARD_GATE_OWNER" };
  if (ctx.burst) {
    return {
      verdict: { owner: true, escalate: true, reason: "auto_decide_burst", why: `${AUTO_BURST} or more auto-decisions in this channel within the last hour` },
      eventType: "AUTO_DECIDE_ESCALATE",
    };
  }
  if (ctx.cardRisk && DANGEROUS_RISKS.includes(ctx.cardRisk)) {
    return { verdict: { owner: true, why: `card risk "${ctx.cardRisk}"`, gate: "risk", hit: `risk ${ctx.cardRisk}` }, eventType: "HARD_GATE_OWNER" };
  }
  return null;
}

/**
 * Classify a /post `decided` payload with the same fail-closed context guards (kill switch, unknown/dangerous card
 * risk) and owner/auto telemetry as `classifySet`, using `gateOfDecision` for text gating. Note: `src/http.ts` also
 * runs `gateOfDecision` up front to return HTTP 400 `hard-gate` before calling `postSessionDecision`, which calls this
 * function for context guards, defense-in-depth text gating, and telemetry.
 */
export function classifyDecision(d: DecisionInput, ctx: DecisionContext = {}): DecisionVerdict {
  const hub = ctx.hub ?? turboHub;
  const emitOwner = (v: Extract<DecisionVerdict, { owner: true }>, eventType: string): DecisionVerdict => {
    turboLog(
      { file: FILE, line: 1034, fn: "classifyDecision", channelId: ctx.channelId, cardId: ctx.cardId, label: "auto-decide-owner" },
      "classifyDecision",
      { owner: true, why: v.why, gate: v.gate, hit: v.hit },
      undefined,
      hub,
    );
    turboState(
      {
        file: FILE,
        line: 1041,
        fn: "classifyDecision",
        machineId: "askApproval",
        actorId: `decider:${ctx.channelId ?? "unknown"}`,
        channelId: ctx.channelId,
        cardId: ctx.cardId,
        prevState: "evaluating",
        nextState: "awaitingOwner",
        eventType,
        stateContext: { gate: v.gate },
      },
      hub,
    );
    return v;
  };

  const ctxGate = ownerContextGate(ctx);
  if (ctxGate) {
    const { owner, why, gate, hit } = ctxGate.verdict;
    return emitOwner({ owner, why, ...(gate ? { gate } : {}), ...(hit ? { hit } : {}) }, ctxGate.eventType);
  }
  const g = gateOfDecision(d, ctx.ownerCard);
  if (g) {
    return emitOwner({ owner: true, why: `hard gate: ${GATE_LABEL[g.gate]} ("${g.hit}")`, gate: g.gate, hit: g.hit }, "HARD_GATE_OWNER");
  }
  turboLog(
    { file: FILE, line: 1069, fn: "classifyDecision", channelId: ctx.channelId, cardId: ctx.cardId, label: "auto-decide-auto" },
    "classifyDecision",
    { owner: false },
    undefined,
    hub,
  );
  turboState(
    {
      file: FILE,
      line: 1076,
      fn: "classifyDecision",
      machineId: "askApproval",
      actorId: `decider:${ctx.channelId ?? "unknown"}`,
      channelId: ctx.channelId,
      cardId: ctx.cardId,
      prevState: "evaluating",
      nextState: "autoAnswered",
      eventType: "AUTO_DECIDE_PICK",
    },
    hub,
  );
  return { owner: false };
}

/** Normalised question for the repeat check: lower case, letters and digits only, single spaces. */
