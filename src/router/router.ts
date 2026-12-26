/**
 * FIRSTMATE fan-out router (owner 2026-10-23, card fm-router).
 *
 * FIRSTMATE stays the one channel the owner writes in. Before a turn starts, each owner message in the
 * FIRSTMATE channel goes through a route filter to a domain stack ("sub-orchestrator"): trading, vertex,
 * example-org, infra, kb, personal, or the FIRSTMATE general stack (fallback).
 *
 * - Route filter: deterministic rules first (forced `stack:<name>` prefix, reply to a routed message,
 *   channel, referenced card area, keywords), then the JEV judge (OpenRouter decisions API, the OMP judge
 *   role model) for ambiguous messages. A judge answer below `judgeMinConfidence`, a timeout or an error
 *   falls back to the FIRSTMATE general stack.
 * - Each stack is a keyed serial queue: one persistent Discord thread under the FIRSTMATE channel per stack
 *   (queue key = thread id, one job at a time) and one OMP session (`stack-<name>`). Different stacks run in
 *   parallel, at most `maxParallelStacks` at once (JobQueue group "stack").
 * - Report up: the router reply in the FIRSTMATE channel shows the stack and its state (⏳ → ⚙️ → ✅/❌),
 *   the FIRSTMATE queue board lists every stack job, and `stacks.json` / `/health` carry the status.
 *
 * This file holds the pure parts (rules, judge, status) so they can be tested without Discord.
 */
import type { ClaudeCallOpts, JudgeInit } from "./claudejudge.ts";
import { stackKey } from "../core/chief.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { jobTransition, type FinalJobState, type JobState } from "../jobs/jobstate.ts";
import { redact } from "../security/redact.ts";
import { uniqueEmojis } from "./stackemoji.ts";

export type StackDef = {
  /** Slug: queue/session name (`stack-<name>`), `stack:<name>` prefix, board label. */
  name: string;
  emoji: string;
  title: string;
  /** One line for the judge: what belongs to this stack. */
  description: string;
  /** Work folder of the stack's OMP session. `~/` allowed. */
  cwd: string;
  /** Lower-case words or phrases; one point per distinct match. */
  keywords: string[];
  /** FIRSTMATE card areas (case-insensitive) that belong to this stack. */
  areas: string[];
  /** Discord channels whose own messages belong to this stack (they keep their own queue; the board tags them). */
  channelIds: string[];
};

export type RouterConfig = {
  enabled: boolean;
  /** Global cap: stack jobs running at the same time (the bot's MAX_CONCURRENT still applies on top). */
  maxParallelStacks: number;
  judgeMinConfidence: number;
  /** One Claude judge attempt (card router-judge-timeout, 2026-11-15: 8 s; 7-day p99 was 2.8 s). A timeout retries once. */
  judgeTimeoutMs: number;
  /** Hard cap for the whole judge step: Claude attempts, the retry and the JEV backup (default 1.5 × judgeTimeoutMs). */
  judgeTotalMs?: number;
  /** Stack used when nothing matches: the FIRSTMATE general stack (the existing FIRSTMATE session). */
  fallback: string;
  stacks: StackDef[];
};

export type RouteBy = "forced" | "inherit" | "channel" | "card" | "keyword" | "judge" | "fallback";
/** `alternatives`: other stacks the evidence pointed at when the pick was weak (the job menu offers them). */
/** `judgeFailed` (card fm-clean-channel): the judge threw, returned an HTTP error or timed out and no single keyword lead exists; the message stays in FIRSTMATE. */
export type RouteDecision = { stack: string; by: RouteBy; confidence: number; detail: string; alternatives?: string[]; judgeFailed?: string };
export type JudgeResult = { stack: string; confidence: number } | null;
/** `signal`: aborts the judge at the router's hard cap. `claude`: per-request Claude settings for `decisionsFetch`. */
export type JudgeCallOpts = { signal?: AbortSignal; claude?: ClaudeCallOpts };
export type Judge = (text: string, stacks: StackDef[], opts?: JudgeCallOpts) => Promise<JudgeResult>;

export const GENERAL = "firstmate";
/**
 * Card firstmate-stack-no-jobs (owner 2026-11-26): FIRSTMATE takes no jobs. Work about FIRSTMATE itself (the master
 * queue, orchestration, fm-spawn/autogrind, cards) goes to this stack and its own job channel; GENERAL stays for
 * coordination answers only.
 */
export const JOB_STACK = "meta-dev";
/** The stack a job really runs in: GENERAL (or nothing) becomes JOB_STACK, so no job is ever filed under FIRSTMATE. */
export const jobStack = (s: string | undefined | null): string => (!s || s === GENERAL || s === "general" ? JOB_STACK : s);

export const DEFAULT_STACKS: StackDef[] = [
  {
    name: "trading",
    emoji: "💹",
    title: "Trading",
    description: "Trading: options, copy trading book, brokerage/IBKR orders and positions, market-watch-bot, trade alerts",
    cwd: "~/Github/trading",
    keywords: ["trade", "trades", "trading", "sell", "shares", "option", "options", "puts", "calls", "leaps", "copy trading", "ibkr", "broker", "brokerage", "portfolio", "position", "positions", "stop loss", "stops", "market-watch", "market watch", "nlv", "earnings", "ticker", "tickers", "spy", "qqq", "copy book", "desk note", "desk notes", "remotevps"],
    areas: ["trading"],
    channelIds: [],
  },
  {
    name: "vertex",
    emoji: "📈",
    title: "Vertex Research",
    description: "Vertex Research web app: charts, screeners, backtests, research UI, vertex-research-platform repo",
    cwd: "~/Github/trading/vertex-research-platform",
    keywords: ["vertex", "vertex research", "research app", "charts page", "chart", "charts", "candles", "backtest", "backtests", "screener", "quantlab", "strategy dsl", "lenses"],
    areas: ["vertex"],
    channelIds: [],
  },
  {
    name: "example-org",
    emoji: "🏛️",
    title: "Example Org",
    description: "Example Org OS / ExampleOrgAI client work: its web app, PlanetScale, marketing email, Delaware company docs",
    cwd: "~/Github/example-org",
    keywords: ["example org", "exampleorg", "example-org", "exampleorg", "exampleorgai", "planetscale"],
    areas: ["example org"],
    channelIds: [],
  },
  {
    name: "infra",
    emoji: "🛠️",
    title: "Infra / bot",
    description: "Infrastructure and tooling: the Discord bots and the owner's experience inside Discord (incl. the FX-Video Activity video player), OMP, Herdr, the rig and Mac, Omarchy/Hyprland, systemd services, Tailscale, GitLab CI, dashboards, disks",
    cwd: "~/Github/tools",
    keywords: ["discord bot", "the bot", "omp", "herdr", "heeler", "pane", "panes", "rig", "omarchy", "hyprland", "systemd", "service", "services", "tailscale", "sunshine", "moonlight", "gitlab", "pipeline", "btrfs", "disk", "dashboard", "fm-autoclear", "fm-spawn", "worktree", "restart", "channel", "channels", "thread", "threads", "ssh", "gpu", "discord", "activity", "discord activity", "fxplex", "framevid", "fx-video", "video player", "player", "bots"],
    areas: ["tools", "ops", "discord", "discord bot", "discord/herdr", "omp", "infra", "ai"],
    channelIds: [],
  },
  {
    name: "kb",
    emoji: "📚",
    title: "Knowledge / research",
    description: "Knowledge bases and research: transcription, YouTube/Instagram/TikTok/X scraping, research reports, papers, summaries",
    cwd: "~/Github/knowledge-bases",
    keywords: ["kb", "knowledge base", "knowledge bases", "transcribe", "transcription", "transcripts", "transcript", "youtube", "tiktok", "instagram", "podcast", "paper", "papers", "research", "summarize", "summary of", "scrape", "scraping", "x post", "tweet", "tweets"],
    areas: ["knowledge bases", "research", "transcription"],
    channelIds: [],
  },
  {
    name: "fun",
    emoji: "🎮",
    title: "Fun",
    description: "Games and hobby projects: Pilotwings 64, game mods, recomps, emulators, Halo, GoldenEye, fxplex video",
    cwd: "~/Github/fun",
    keywords: ["pilotwings", "game", "games", "mod", "mods", "recomp", "emulator", "n64", "halo", "goldeneye", "rocket belt", "fxplex"],
    areas: ["fun", "games"],
    channelIds: [],
  },
  {
    name: "personal",
    emoji: "🏠",
    title: "Personal",
    description: "Personal life: reminders, home devices (Nest, blinds, TV), shopping, appointments, travel, taxes, family",
    cwd: "~/Github",
    keywords: ["remind", "reminder", "reminders", "home", "nest", "blinds", "thermostat", "tv", "shopping", "buy", "order", "appointment", "doctor", "dentist", "trip", "travel", "flight", "taxes", "tax", "family", "birthday", "gift"],
    areas: ["personal", "home", "reminders", "taxes"],
    channelIds: [],
  },
  {
    name: JOB_STACK,
    emoji: "🧬",
    title: "Orchestrator / meta-dev",
    description: "Work on FIRSTMATE itself: the master queue board, orchestration, fm-spawn, fm-autogrind, fm tracker cards and receipts, stack routing, job flow",
    cwd: "~/Github/tools",
    keywords: ["master queue", "masterqueue", "orchestrator", "orchestration", "autogrind", "fm-autogrind", "fm receipt", "stack routing", "queued section", "job flow", "meta-dev"],
    areas: ["firstmate", "meta-dev", "orchestrator"],
    channelIds: [],
  },
  {
    name: GENERAL,
    emoji: "👷",
    title: "FIRSTMATE general",
    description: "Everything else: coordination, status questions, priorities, follow-ups to FIRSTMATE's own questions",
    cwd: "~/Github",
    keywords: [],
    areas: ["questions"],
    channelIds: [],
  },
];

export const DEFAULT_ROUTER: RouterConfig = {
  enabled: true,
  maxParallelStacks: 4,
  judgeMinConfidence: 0.6,
  judgeTimeoutMs: 8_000,
  fallback: GENERAL,
  stacks: DEFAULT_STACKS,
};

function expandHome(p: string): string {
  const home = homedir();
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return isAbsolute(p) ? p : join(home, p);
}

/** config.json `router` (every key optional). */
export type RouterConfigInput = Partial<Omit<RouterConfig, "stacks">> & { stacks?: Partial<StackDef>[] };

/**
 * Merge legacy config.json `router.stacks` and then the stack catalog (src/stackcatalog.ts, owner 2026-10-28) over
 * the defaults; the catalog wins. An entry with a known name replaces fields; a new name adds a stack.
 */
export function mergeStacks(entries: Partial<StackDef>[]): StackDef[] {
  const stacks = DEFAULT_STACKS.map((s) => ({ ...s }));
  for (const r0 of entries) {
    if (!r0?.name) continue;
    // A null field (e.g. "areas": null in config.json) keeps the default instead of breaking routing.
    const r = Object.fromEntries(Object.entries(r0).filter(([, v]) => v !== null && v !== undefined)) as Partial<StackDef>;
    const i = stacks.findIndex((s) => s.name === r.name);
    if (i >= 0) stacks[i] = { ...stacks[i]!, ...r } as StackDef;
    else stacks.push({ title: r.name, description: r.name, cwd: "~/Github", keywords: [], areas: [], channelIds: [], ...r } as StackDef);
  }
  // Owner 2026-11-07: every stack emoji is unique (no shared 🧩 fallback; later duplicates get a fresh one).
  return uniqueEmojis(stacks).map((s) => ({ ...s, cwd: expandHome(s.cwd) }));
}

export function routerConfig(raw?: RouterConfigInput, catalog: Partial<StackDef>[] = []): RouterConfig {
  const c: RouterConfig = { ...DEFAULT_ROUTER, ...raw, stacks: mergeStacks([...(raw?.stacks ?? []), ...catalog]) };
  if (!c.stacks.some((s) => s.name === c.fallback)) c.fallback = GENERAL;
  c.maxParallelStacks = Math.max(1, Math.floor(c.maxParallelStacks || 1));
  return c;
}

const norm = (t: string) => t.toLowerCase().replace(/[’']/g, "'");
/** Whole-word (or whole-phrase) match; a phrase may span hyphens/spaces. */
function hasWord(text: string, kw: string): boolean {
  const pat = norm(kw).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[\s-]+/g, "[\\s-]+");
  return new RegExp(`(^|[^a-z0-9])${pat}([^a-z0-9]|$)`).test(text);
}

export function keywordScores(text: string, stacks: StackDef[]): { stack: string; score: number; hits: string[] }[] {
  const t = norm(text);
  return stacks
    .map((s) => {
      const hits = [...new Set(s.keywords)].filter((k) => hasWord(t, k));
      return { stack: s.name, score: hits.length, hits };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
}

/**
 * Output-format words say how to show an answer, never which stack owns it. A stack whose only hits are format words
 * gets no keyword decision and is no keyword lead: "Can I get a chart printout of how many planned items and backlog
 * items are left" is a FIRSTMATE board question, not a Vertex chart (owner 2026-11-11, card
 * router-planned-backlog-misroute). Next to a real keyword of the same stack they still count.
 */
const FORMAT_WORDS = new Set(["chart", "charts", "graph", "graphs", "plot", "plots", "table", "tables", "printout"]);

export type RouteContext = {
  channelId?: string;
  parentId?: string | null;
  /** Stack of the message the owner replied to (or of a menu's source message), if known. */
  inherited?: string;
  /** Explicit stacks (`card.stack` in items.json) of FIRSTMATE cards the message or ask menu names. */
  cardStacks?: string[];
  /** Areas of FIRSTMATE cards the message names (⚓ item:, dashboard ?item=, replied card message). */
  cardAreas?: string[];
  /** True when the owner replied directly to a Master Queue board message in FIRSTMATE. */
  replyToMasterBoard?: boolean;
  /** True when the turn was relayed or forwarded from #❓-firstmate-questions. */
  fromQuestions?: boolean;
};

/** Owner directive 2026-12-01 (card router-never-run-mq-in-firstmate): Master Queue mentions route out of FIRSTMATE. */
export const MASTER_QUEUE_RE = /\b(?:master[\s-]?queue|masterqueue)\b/i;
export const isMasterQueueText = (text: string): boolean => MASTER_QUEUE_RE.test(text);

const MQ_CO_STACKS = new Set([JOB_STACK, "discord", "dashboard", "infra"]);

/** Stack that owns Master Queue work: meta-dev when configured, else discord, else null. */
export function masterQueueStack(stacks: StackDef[]): string | null {
  if (stacks.some((s) => s.name === JOB_STACK)) return JOB_STACK;
  if (stacks.some((s) => s.name === "discord")) return "discord";
  return null;
}

/**
 * Pre-fetch gate for FIRSTMATE routing (card router-never-run-mq-in-firstmate).
 * Deliberately does NOT block on /models channel overrides: stack threads inherit FIRSTMATE's override via parentId.
 */
export function canRouteFirstmateMessage(opts: {
  enabled: boolean;
  isGuildText: boolean;
  asOwner?: { fromVoice?: boolean; restored?: boolean; menuIds?: string[]; fromQuestions?: boolean; fromMasterQueue?: boolean };
  text: string;
}): boolean {
  if (!opts.enabled || !opts.isGuildText) return false;
  // Bot-written owner turns (Undo, handoff, non-relayed menu answers, restored jobs) stay with FIRSTMATE;
  // spoken call turns, relayed #firstmate-questions turns (card fm-route-ask-answers-to-stack),
  // and auto-moved Master Queue / Finished Jobs / Usage messages enter the stack router.
  if (opts.asOwner) {
    if (opts.asOwner.restored) return false;
    const isSpoken = Boolean(opts.asOwner.fromVoice && opts.asOwner.menuIds === undefined);
    const isRelayedQuestion = Boolean(opts.asOwner.fromQuestions);
    const isRelayedMasterQueue = Boolean(opts.asOwner.fromMasterQueue);
    if (!isSpoken && !isRelayedQuestion && !isRelayedMasterQueue) return false;
  }
  if (!opts.text.trim() || opts.text.startsWith("!") || opts.text.startsWith("/")) return false;
  return true;
}

/**
 * Post-fetch reply gate for FIRSTMATE routing (card router-never-run-mq-in-firstmate, fm-route-ask-answers-to-stack).
 * Replies to the Master Queue board, replies naming the Master Queue, and relayed #firstmate-questions turns
 * always enter the stack router.
 */
export function shouldKeepReplyInFirstmate(opts: {
  answering: boolean;
  replyToMasterBoard: boolean;
  inherited?: string;
  forced: boolean;
  text: string;
  fromQuestions?: boolean;
}): boolean {
  if (opts.fromQuestions) return false;
  return opts.answering && !opts.replyToMasterBoard && !opts.inherited && !opts.forced && !isMasterQueueText(opts.text);
}

const SYNTHETIC_ASK_HEADER_RE = /^(?:\[(?:Answers? to [^\]]+|Auto-decided by the bot[^\]]+|The owner reversed the auto-decision[^\]]+)\]\s*\n?)+/i;
const SYNTHETIC_AUTO_SET_RE = /\n?\(auto set [a-z0-9_-]+\)\s*$/i;
const SYNTHETIC_RE_LINK_RE = /^(Re:\s*"[\s\S]*?"[ \t]*)\(https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+\)[ \t]*\n?/i;
const SYNTHETIC_CANCEL_HEAD_RE = /^🚫\s*Owner cancelled question\s+/i;
const SYNTHETIC_CANCEL_TAIL_RE = /\. It no longer applies\. This is not an answer; do not ask it again unless it becomes relevant\.(?:\s*\nAnswers already given in the same menu set:)?/i;

const HOLD_NOTE_RE = /\n?\[Open-item check by the bot:[^\n]*/g;

/** Text without the open-item note (channels/openitem.ts HOLD_MARK): the cards it names must not pick the stack or job. */
export const stripHoldNote = (text: string): string => text.replace(HOLD_NOTE_RE, "");

/**
 * Strip bot-generated ask-answer headers ("picked in Discord", "Auto-decided by the bot",
 * cancel boilerplate, synthetic "Re: ... (https://discord.com/...)") before keyword/judge stack routing so
 * boilerplate words like "Discord", "the bot", "ask", or "menu" never hijack cardless general ask turns.
 */
export function stripSyntheticAskHeader(text: string): string {
  return stripHoldNote(text)
    .replace(SYNTHETIC_ASK_HEADER_RE, "")
    .replace(SYNTHETIC_AUTO_SET_RE, "")
    .replace(SYNTHETIC_RE_LINK_RE, "$1\n")
    .replace(SYNTHETIC_CANCEL_HEAD_RE, "")
    .replace(SYNTHETIC_CANCEL_TAIL_RE, "")
    .trim();
}

const FORCED = /^\s*(?:stack:\s*|@)([a-z][a-z0-9-]*)\b[\s:,-]*/i;

/** Strip a leading `stack:<name>` / `@<name>` prefix when it names a stack. */
export function forcedStack(text: string, stacks: StackDef[]): { stack: string; rest: string } | null {
  const m = FORCED.exec(text);
  const name = stackKey(m?.[1]?.toLowerCase() ?? "");
  if (!m || !name) return null;
  const s = stacks.find((x) => x.name === name || (name === "general" && x.name === GENERAL));
  return s ? { stack: s.name, rest: text.slice(m[0].length).trim() } : null;
}

export function matchCardRule(ctx: Pick<RouteContext, "cardStacks" | "cardAreas" | "fromQuestions">, cfg: RouterConfig): RouteDecision | null {
  const cardStacks = [...new Set((ctx.cardStacks ?? []).map((s) => s.toLowerCase().trim()).filter(Boolean))];
  if (cardStacks.length) {
    let hit = cfg.stacks.filter((s) => cardStacks.includes(s.name.toLowerCase()));
    if (hit.length > 1) hit = hit.filter((s) => s.name !== GENERAL);
    if (hit.length > 1) return null;
    if (hit.length === 1 && hit[0]!.name !== GENERAL) {
      return { stack: hit[0]!.name, by: "card", confidence: 0.98, detail: `card stack ${hit[0]!.name}` };
    }
  }
  const areas = (ctx.cardAreas ?? []).map((a) => a.toLowerCase().trim()).filter(Boolean);
  if (areas.length) {
    let hit = cfg.stacks.filter((s) => s.areas.some((a) => areas.includes(a.toLowerCase())));
    if (hit.length > 1) hit = hit.filter((s) => s.name !== GENERAL);
    if (hit.length === 1 && (!ctx.fromQuestions || hit[0]!.name !== GENERAL)) {
      return { stack: hit[0]!.name, by: "card", confidence: 0.95, detail: `card area ${areas.join(",")}` };
    }
  }
  return null;
}

/** Owner rule 2026-10-24: a text with the word "vertex" belongs to the vertex stack (when that stack exists). */
export const namesVertex = (text: string, stacks: StackDef[]): boolean => /\bvertex\b/i.test(text) && stacks.some((s) => s.name === "vertex");

/** Deterministic rules only. `decision` null = ambiguous (judge next); `candidates` = tied keyword stacks. */
export function ruleRoute(text: string, ctx: RouteContext, cfg: RouterConfig): { decision: RouteDecision | null; candidates: string[] } {
  const f = forcedStack(text, cfg.stacks);
  if (f) return { decision: { stack: f.stack, by: "forced", confidence: 1, detail: `prefix ${f.stack}` }, candidates: [] };
  // Owner rule 2026-10-24: any message with the word "vertex" goes to the vertex stack (beats inherit, channel, card area and keyword ties; only a stack: prefix wins).
  if (namesVertex(text, cfg.stacks)) {
    return { decision: { stack: "vertex", by: "keyword", confidence: 0.95, detail: "word vertex (owner rule)" }, candidates: [] };
  }
  // Card fm-route-ask-answers-to-stack: for relayed #firstmate-questions turns, resolve card stack/area before any stale inherited message stack.
  if (ctx.fromQuestions) {
    const cardHit = matchCardRule(ctx, cfg);
    if (cardHit) return { decision: cardHit, candidates: [] };
  }
  const inh = ctx.inherited && cfg.stacks.some((s) => s.name === ctx.inherited) ? ctx.inherited : undefined;
  if (inh && inh !== GENERAL) return { decision: { stack: inh, by: "inherit", confidence: 1, detail: "reply to a routed message" }, candidates: [] };
  for (const id of [ctx.channelId, ctx.parentId]) {
    const s = id ? cfg.stacks.find((x) => x.channelIds.includes(id)) : undefined;
    if (s) return { decision: { stack: s.name, by: "channel", confidence: 1, detail: `channel ${id}` }, candidates: [] };
  }
  if (!ctx.fromQuestions) {
    const cardHit = matchCardRule(ctx, cfg);
    if (cardHit) return { decision: cardHit, candidates: [] };
  }
  const scores = keywordScores(text, cfg.stacks).filter((s) => s.hits.some((h) => !FORMAT_WORDS.has(norm(h))));
  const mq = masterQueueStack(cfg.stacks);
  const onlyBoardOrMeta = scores.every((s) => MQ_CO_STACKS.has(s.stack));
  // Owner rule 2026-12-01 (card router-never-run-mq-in-firstmate): Master Queue mentions route directly to meta-dev
  // unless financial/trading details or an external domain stack also matched.
  if (mq && isMasterQueueText(text) && !FINANCIAL_RE.test(text) && onlyBoardOrMeta) {
    return { decision: { stack: mq, by: "keyword", confidence: 0.95, detail: "master queue (owner rule)" }, candidates: [] };
  }
  const top = scores[0];
  const second = scores[1]?.score ?? 0;
  if (top && top.score > second) {
    const margin = top.score - second;
    const confidence = Math.min(0.95, 0.6 + 0.12 * margin + (second === 0 ? 0.1 : 0));
    // A lone weak hit next to a competing stack stays ambiguous: let the judge decide.
    if (second === 0 || margin >= 2) return { decision: { stack: top.stack, by: "keyword", confidence, detail: `keywords ${top.hits.join(", ")}` }, candidates: [] };
  }
  if (ctx.replyToMasterBoard && mq && !FINANCIAL_RE.test(text) && onlyBoardOrMeta) {
    return { decision: { stack: mq, by: "inherit", confidence: 0.9, detail: "reply to Master Queue board" }, candidates: [] };
  }
  if (inh === GENERAL && !scores.length && !ctx.fromQuestions) {
    return { decision: { stack: GENERAL, by: "inherit", confidence: 1, detail: "reply to a FIRSTMATE message" }, candidates: [] };
  }
  return { decision: null, candidates: scores.filter((s) => s.score === top?.score).map((s) => s.stack) };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | "timeout"> {
  const { promise, resolve } = Promise.withResolvers<"timeout">();
  const t = setTimeout(() => resolve("timeout"), ms);
  return Promise.race([p, promise]).finally(() => clearTimeout(t));
}

/**
 * Financial or account details never go to the external judge (owner privacy rule: no financial data to
 * JEV/TypeSafe). Such a message stays local: the first tied keyword stack, else the fallback.
 */
export const FINANCIAL_RE = new RegExp(
  [
    String.raw`[$€£]\s?\d`,
    String.raw`\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b`, // 52,300 / 4,812.33
    String.raw`\b\d+(?:\.\d+)?\s?[kmb]\b`, // 1.2M, 40k
    String.raw`\b\d[\d,.]*\s?(?:shares?|contracts?|usd|eur|dollars?|bucks)\b`,
    String.raw`\b(?:sell|buy|short|cover)\s+\d`,
    String.raw`\b[Uu]\d{6,}\b`, // IBKR-style account id
    String.raw`\baccount\s*(?:#|no\.?|number)?\s*\d{3,}`,
    String.raw`\b(?:balance|bank|banking|checking|savings|credit card|debit card|card number|salary|paycheck|net worth|p&l|pnl|ira|401k|roth|wire|transfer|loan|mortgage|invoice|tax return|iban|routing number|ssn|password|passcode|otp|2fa code)\b`,
  ].join("|"),
  "i",
);

/**
 * Text that must not be shown or sent to a model as-is: money, sizes or account data, and (with `stacks`) any trading
 * keyword, the same hits that keep a message local in routeMessage ("positions and orders are financial details").
 * Card mq-routed-list-gaps: the Master queue Routed row of such a prompt shows a neutral label.
 */
export function privateText(text: string, stacks?: StackDef[]): boolean {
  if (FINANCIAL_RE.test(text) || /\bacct\b|\baccount\b/i.test(text)) return true;
  return !!stacks && keywordScores(text, stacks).some((x) => x.stack === "trading");
}

/** Card subject for Discord (owner 2026-10-30: no "Trading card" prefix). Titles with money, sizes or account data show the card id. */
export function safeSubject(t: string | undefined, id: string): string {
  const s = (t ?? "").trim();
  return s && !privateText(s) ? s : id;
}

/** A judge answer below this that contradicts the keyword leader does not overrule it (card router-misfile-unsure-match). */
export const JUDGE_OVERRULES_KEYWORDS = 0.8;

/**
 * Owner 2026-11-07 (card router-misfile-unsure-match): a 0.62 judge sent a "Discord bot restart" rule (keywords:
 * discord 3, infra 2) to infra, where a weak job match then offered an unrelated infra job. Now a judge answer
 * below JUDGE_OVERRULES_KEYWORDS that names a stack outside the keyword leaders loses: a sole leader wins, a tie
 * goes to the fallback (FIRSTMATE decides). Weak picks carry `alternatives` (the other evidenced stacks) so the
 * job menu can offer them.
 */
function judgeOrLead(stack: string, confidence: number, leaders: string[], kwStacks: string[], fallback: string, tie: string): RouteDecision {
  const c = confidence.toFixed(2);
  const alts = (chosen: string, xs: string[]) => [...new Set(xs)].filter((x) => x !== chosen && x !== fallback).slice(0, 2);
  // A weak vote for the fallback (FIRSTMATE) is an "unsure" and keeps the message there, as before.
  if (confidence < JUDGE_OVERRULES_KEYWORDS && stack !== fallback && leaders.length && !leaders.includes(stack)) {
    if (leaders.length === 1) {
      const lead = leaders[0]!;
      return { stack: lead, by: "keyword", confidence: 0.6, detail: `keywords lead ${lead} over weak judge ${stack} ${c}`, alternatives: alts(lead, [stack, ...kwStacks]) };
    }
    return { stack: fallback, by: "fallback", confidence, detail: `weak judge ${stack} ${c} outside${tie}` };
  }
  const weak = confidence < JUDGE_OVERRULES_KEYWORDS ? alts(stack, kwStacks) : [];
  return { stack, by: "judge", confidence, detail: `judge ${stack} ${c}${tie}`, ...(weak.length ? { alternatives: weak } : {}) };
}

/** Rules, then the judge for ambiguous messages, then the fallback stack. Never throws. */
export async function routeMessage(text: string, ctx: RouteContext, cfg: RouterConfig, judge?: Judge): Promise<RouteDecision> {
  const r = ruleRoute(text, ctx, cfg);
  if (r.decision) return r.decision;
  const tie = r.candidates.length > 1 ? ` (keyword tie: ${r.candidates.join(", ")})` : r.candidates.length ? ` (keyword lead: ${r.candidates[0]})` : "";
  // Any trading keyword (top or runner-up) also keeps the message local (positions and orders are financial details).
  // An undecided message (tie or weak lead, conf <= 0.50) never takes the first keyword stack: it goes to the
  // fallback stack (card router-keyword-tie, 2026-10-31). Exception (card router-judge-timeout): when the judges fail,
  // a single keyword lead (no tie) routes there.
  const kwStacks = keywordScores(text, cfg.stacks).map((x) => x.stack);
  const tradingHit = kwStacks.includes("trading");
  if (FINANCIAL_RE.test(text) || tradingHit) {
    const local = cfg.fallback;
    return { stack: local, by: local === cfg.fallback ? "fallback" : "keyword", confidence: 0.5, detail: `financial details stay local, no judge${tie}` };
  }
  // Short follow-ups ("ok", "yes do it", "2") answer FIRSTMATE's last reply: no judge (it is confident even without context).
  if (!r.candidates.length && text.trim().split(/\s+/).length <= 3) return { stack: cfg.fallback, by: "fallback", confidence: 0, detail: "short follow-up, no judge" };
  if (judge && text.trim()) return judgeRoute(text, cfg, judge, r.candidates, kwStacks, tie);
  if (r.candidates.includes(JOB_STACK)) {
    return { stack: JOB_STACK, by: "keyword", confidence: 0.5, detail: `no judge; keyword tie includes ${JOB_STACK}${tie}` };
  }
  return { stack: cfg.fallback, by: "fallback", confidence: 0, detail: `no rule matched${tie}` };
}

/**
 * The judge step (card router-judge-timeout, 2026-11-15). Claude gets `judgeTimeoutMs` per attempt and one retry
 * after a timeout; the JEV backup keeps the last eighth of the hard cap (at most 1.5 s); the cap aborts the rest.
 * The detail lists every attempt with its latency. When the judges fail, one clear keyword lead (no tie) still
 * routes; a tie including meta-dev routes to meta-dev instead of firstmate (card router-never-run-mq-in-firstmate);
 * any other tie or no keyword stays in the fallback stack with `judgeFailed` (the notice).
 */
async function judgeRoute(text: string, cfg: RouterConfig, judge: Judge, leaders: string[], kwStacks: string[], tie: string): Promise<RouteDecision> {
  const totalMs = cfg.judgeTotalMs ?? Math.round(cfg.judgeTimeoutMs * 1.5);
  const trace: string[] = [];
  const ac = new AbortController();
  // Timed from here, so the OpenRouter key fetch in jevJudge (cache expired) does not eat the backup's share.
  const claude = { attemptMs: cfg.judgeTimeoutMs, retries: 1, until: performance.now() + totalMs - Math.min(1_500, totalMs / 8), trace };
  const hasMetaDevTie = leaders.includes(JOB_STACK);
  const failed = (why: string): RouteDecision =>
    leaders.length === 1
      ? { stack: leaders[0]!, by: "keyword", confidence: 0.5, detail: `${why}; keyword lead ${leaders[0]}` }
      : hasMetaDevTie
        ? { stack: JOB_STACK, by: "keyword", confidence: 0.5, detail: `${why}; keyword tie includes ${JOB_STACK}` }
        : { stack: cfg.fallback, by: "fallback", confidence: 0, detail: `${why}${tie}`, judgeFailed: why };
  let d: RouteDecision;
  try {
    const j = await withTimeout(judge(text, cfg.stacks, { signal: ac.signal, claude }), totalMs);
    if (j === "timeout") {
      ac.abort();
      d = failed("judge timeout");
    } else if (j && cfg.stacks.some((s) => s.name === j.stack)) {
      d = j.confidence >= cfg.judgeMinConfidence
        ? judgeOrLead(j.stack, j.confidence, leaders, kwStacks, cfg.fallback, tie)
        : { stack: cfg.fallback, by: "fallback", confidence: j.confidence, detail: `judge ${j.stack} ${j.confidence.toFixed(2)} below ${cfg.judgeMinConfidence}${tie}` };
    } else d = { stack: cfg.fallback, by: "fallback", confidence: 0, detail: `judge gave no answer${tie}` };
  } catch (e) {
    d = failed(`judge error ${(e as Error).message.slice(0, 80)}`);
  }
  if (hasMetaDevTie && d.stack === cfg.fallback) {
    d = { stack: JOB_STACK, by: "keyword", confidence: 0.5, detail: `${d.detail}; keyword tie includes ${JOB_STACK}` };
  }
  if (trace.length) d.detail += ` [${trace.join(", ")}]`;
  return d;
}

/**
 * JEV judge: OpenRouter decisions API with the OMP judge-role model (`~typesafe/jev-latest`), ~150-250 ms.
 * The API key comes from OMP's own credential store through `omp token openrouter` (kept in memory only,
 * never logged). The message is redacted (src/redact.ts) and cut to 1500 characters before it leaves.
 */
export function jevJudge(opts: {
  ompBin: string;
  endpoint?: string;
  model?: string;
  fetchFn?: typeof fetch;
  keyFn?: () => Promise<string>;
  log?: (s: string) => void;
}): Judge {
  const endpoint = opts.endpoint ?? "https://openrouter.ai/api/alpha/decisions";
  const model = opts.model ?? "~typesafe/jev-latest";
  const f = opts.fetchFn ?? fetch;
  let cached: { key: string; at: number } | null = null;
  const keyFn =
    opts.keyFn ??
    (async () => {
      const p = Bun.spawn([opts.ompBin, "token", "openrouter"], { stdout: "pipe", stderr: "ignore" });
      const out = (await new Response(p.stdout).text()).trim();
      if ((await p.exited) !== 0 || !out) throw new Error("no openrouter credential");
      return out;
    });
  return async (text, stacks, call) => {
    if (!cached || Date.now() - cached.at > 10 * 60_000) {
      const t = performance.now();
      cached = { key: await keyFn(), at: Date.now() };
      call?.claude?.trace?.push(`openrouter key ${Math.round(performance.now() - t)}ms`);
    }
    const criteria = Object.fromEntries(stacks.map((s) => [s.name, s.description]));
    const body = {
      model,
      state: { task: "Route one owner message to the work stack that should handle it.", message: redact(text).text.slice(0, 1500) },
      questions: {
        stack: {
          type: "choice",
          criteria,
          instructions: { goal: "Pick the stack whose domain best matches the message.", rules: [`${GENERAL} is ONLY for pure read-only status or coordination questions or short acknowledgements.`, `NEVER pick ${GENERAL} for any work item (fix, build, add, change, update, implement, refactor, investigate, route, deploy, Master Queue, board, or bot work): always pick the matching work stack (${JOB_STACK} for Master Queue, board, orchestration, fm-spawn, autogrind, or routing; discord for Discord bot UX; or the closest domain stack).`] },
        },
      },
    };
    const init: JudgeInit = { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${cached.key}` }, body: JSON.stringify(body), signal: call?.signal, claude: call?.claude };
    const res = await f(endpoint, init);
    if (res.status === 401 || res.status === 403) cached = null;
    if (!res.ok) throw new Error(`decisions HTTP ${res.status}`);
    const j = (await res.json()) as { answers?: { stack?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } } };
    const a = j.answers?.stack;
    const choice = typeof a?.choice === "string" ? a.choice : null;
    if (!choice) return null;
    const p = a?.probabilities?.[choice];
    const confidence = typeof a?.confidence === "number" ? a.confidence : typeof p === "number" ? p : 0;
    return { stack: choice, confidence };
  };
}

export type AskRouteMeta = {
  card?: string;
  messageIds?: Record<string, string>;
  partIds?: string[];
  answerIds?: string[];
  sourceId?: string;
  relay?: { channelId: string; messageId?: string };
  questions?: { id?: string; question?: string }[];
};

/**
 * Collect card ids, message ids, inherit ids, and question texts from asks.json records
 * for routing relayed #firstmate-questions turns (card fm-route-ask-answers-to-stack).
 */
export function collectAskRouteRefs(
  sets: AskRouteMeta[],
  extraCardIds: (string | undefined)[] = [],
  extraMessageIds: (string | undefined)[] = [],
): { itemIds: string[]; messageIds: string[]; inheritIds: string[]; questionTexts: string[] } {
  const itemIds = new Set<string>();
  const messageIds = new Set<string>();
  const inheritIds = new Set<string>();
  const questionTexts: string[] = [];
  for (const c of extraCardIds) if (c?.trim()) itemIds.add(c.trim());
  for (const m of extraMessageIds) if (m?.trim()) messageIds.add(m.trim());
  for (const s of sets) {
    if (s.card?.trim()) itemIds.add(s.card.trim());
    for (const m of Object.values(s.messageIds ?? {})) if (m) messageIds.add(m);
    for (const m of s.partIds ?? []) if (m) messageIds.add(m);
    for (const m of s.answerIds ?? []) if (m) messageIds.add(m);
    if (s.sourceId) {
      messageIds.add(s.sourceId);
      inheritIds.add(s.sourceId);
    }
    if (s.relay?.messageId) {
      messageIds.add(s.relay.messageId);
      inheritIds.add(s.relay.messageId);
    }
    for (const q of s.questions ?? []) {
      const qid = q.id?.trim();
      if (qid && !/^q\d+$/i.test(qid)) itemIds.add(qid);
      if (q.question?.trim()) questionTexts.push(q.question.trim());
    }
  }
  return { itemIds: [...itemIds], messageIds: [...messageIds], inheritIds: [...inheritIds], questionTexts };
}

export type CardRouteInfo = { cardIds: string[]; stacks: string[]; areas: string[] };

/**
 * Resolve matched card ids, explicit card stacks (`card.stack`), and card areas (`card.area`)
 * for cards matched by explicit item id, or whose `q`/`src` URL ends with one of `messageIds`.
 */
export function cardRoutesFor(
  items: { id?: string; stack?: string; area?: string; q?: string; src?: string }[],
  itemIds: string[],
  messageIds: string[],
): CardRouteInfo {
  const ids = new Set(itemIds.map((x) => x.trim()).filter(Boolean));
  const msgs = new Set(messageIds.map((x) => x.trim()).filter(Boolean));
  const tail = (u?: string) => /\/(\d{5,25})\/?$/.exec(u ?? "")?.[1];
  const cardIds = new Set<string>();
  const stacks = new Set<string>();
  const areas = new Set<string>();
  for (const c of items) {
    const q = tail(c.q);
    const s = tail(c.src);
    const matched = Boolean((c.id && ids.has(c.id)) || (q && msgs.has(q)) || (s && msgs.has(s)));
    if (!matched) continue;
    if (c.id) cardIds.add(c.id);
    if (c.stack?.trim()) stacks.add(c.stack.trim());
    if (c.area?.trim()) areas.add(c.area.trim());
  }
  return { cardIds: [...cardIds], stacks: [...stacks], areas: [...areas] };
}

/**
 * Find tracker card ids explicitly mentioned as whole tokens in ask/reply text (hyphenated slugs >= 6 chars).
 * Used as a fallback for relayed #firstmate-questions turns when asks.json `card` and `q`/`src` links do not match.
 */
export function cardIdsMentionedInText(items: { id?: string }[], text: string): string[] {
  const lower = text.toLowerCase();
  if (!lower.trim()) return [];
  const out: string[] = [];
  for (const c of items) {
    const id = c.id?.trim();
    if (!id || id.length < 6 || !id.includes("-")) continue;
    const idLow = id.toLowerCase();
    if (!lower.includes(idLow)) continue;
    const esc = idLow.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^a-z0-9-])${esc}($|[^a-z0-9-])`).test(lower)) out.push(id);
  }
  return out;
}

/** Areas of cards named by item id, or whose q/src message is one of the message ids. */
export function cardAreasFor(items: { id?: string; area?: string; q?: string; src?: string }[], itemIds: string[], messageIds: string[]): string[] {
  return cardRoutesFor(items, itemIds, messageIds).areas;
}

// ---------- status ("report up") ----------

export type StackJob = { id: string; stack: string; preview: string; link?: string; state: JobState; at: number; by: RouteBy; detail: string };
export type StackStatus = { stack: string; emoji: string; title: string; threadId?: string; running: StackJob[]; queued: StackJob[]; done: number; failed: number; last?: StackJob };

/**
 * Per-stack job states for the FIRSTMATE board, `/health` and `stacks.json`. In memory; the file is a
 * read-only snapshot for FIRSTMATE and other tools (written atomically).
 */
export class StackTracker {
  private readonly jobs = new Map<string, StackJob>();
  private readonly counts = new Map<string, { done: number; failed: number; last?: StackJob }>();
  threads: Record<string, string> = {};
  onChange?: () => void;
  constructor(
    private readonly cfg: RouterConfig,
    private readonly file?: string,
    private readonly now: () => number = Date.now,
  ) {}

  add(job: Omit<StackJob, "state" | "at">): void {
    this.jobs.set(job.id, { ...job, state: "queued", at: this.now() });
    this.changed();
  }
  start(id: string): void {
    const j = this.jobs.get(id);
    if (!j) return;
    j.state = jobTransition(j.state, { type: "start" });
    j.at = this.now();
    this.changed();
  }
  /** The job ended (src/jobstate.ts). A stopped job is removed without counting. */
  finish(id: string, state: FinalJobState): void {
    const j = this.jobs.get(id);
    if (!j) return;
    this.jobs.delete(id);
    if (state !== "stopped") {
      const c = this.counts.get(j.stack) ?? { done: 0, failed: 0 };
      if (state === "done") c.done++;
      else c.failed++;
      c.last = { ...j, state, at: this.now() };
      this.counts.set(j.stack, c);
    }
    this.changed();
  }
  get(id: string): StackJob | undefined {
    return this.jobs.get(id);
  }
  status(): StackStatus[] {
    return this.cfg.stacks.map((s) => {
      const mine = [...this.jobs.values()].filter((j) => j.stack === s.name);
      const c = this.counts.get(s.name);
      return {
        stack: s.name,
        emoji: s.emoji,
        title: s.title,
        ...(this.threads[s.name] ? { threadId: this.threads[s.name] } : {}),
        running: mine.filter((j) => j.state === "running"),
        queued: mine.filter((j) => j.state === "queued"),
        done: c?.done ?? 0,
        failed: c?.failed ?? 0,
        ...(c?.last ? { last: c.last } : {}),
      };
    });
  }
  /** Lines for the FIRSTMATE queue board: busy stacks only. `link(job)` renders one job. */
  boardLines(link: (j: StackJob) => string): string[] {
    const busy = this.status().filter((s) => s.running.length || s.queued.length);
    if (!busy.length) return [];
    const lines = ["🧭 **Stacks**"];
    for (const s of busy) {
      const rows = [...s.running.map((j) => `⚙️ ${link(j)}`), ...s.queued.map((j, n) => `${n + 1}. ${link(j)}`)];
      lines.push(`${s.emoji} **${s.stack}**: ${rows.join(" · ")}`);
    }
    return lines;
  }
  private changed(): void {
    this.onChange?.();
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ updatedAt: new Date(this.now()).toISOString(), stacks: this.status() }, null, 1)}\n`);
      renameSync(tmp, this.file);
    } catch {}
  }
}

// ---------- persistence: stack threads and routed message ids ----------

/** `kept`: FIRSTMATE's own answers and run notices (id -> time): a reply to one stays with FIRSTMATE (card fm-reply-to-report-stack-route). */
export type RouterState = { threads: Record<string, string>; msgs: Record<string, { stack: string; at: number }>; kept?: Record<string, number> };

export function loadRouterState(file: string): RouterState {
  try {
    if (existsSync(file)) {
      const d = JSON.parse(readFileSync(file, "utf8")) as Partial<RouterState>;
      const st: RouterState = { threads: d.threads ?? {}, msgs: d.msgs ?? {}, ...(d.kept ? { kept: d.kept } : {}) };
      applyReroute(file + ".reroute.json", st);
      return st;
    }
  } catch {}
  return { threads: {}, msgs: {} };
}

/**
 * Owner recategorization (2026-10-23): `<state>.reroute.json` = {"stack":"infra","ids":["<msg id>",...]}
 * moves already-routed messages to another stack at load time (replies to them then inherit it).
 * The in-memory state overwrites state.json on every save, so a manual edit while the bot runs is lost;
 * this file is applied at the next start and then removed.
 */
export function applyReroute(file: string, st: RouterState): number {
  if (!existsSync(file)) return 0;
  let n = 0;
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as { stack?: string; ids?: string[] };
    if (r.stack && Array.isArray(r.ids)) for (const id of r.ids) { st.msgs[id] = { stack: r.stack, at: st.msgs[id]?.at ?? Date.now() }; n++; }
    renameSync(file, file + ".applied");
  } catch {}
  return n;
}

/** Keep the newest 3000 routed message ids and 3000 kept answer ids, at most 30 days old. */
export function saveRouterState(file: string, st: RouterState, now = Date.now()): void {
  const keep = Object.entries(st.msgs)
    .filter(([, v]) => now - v.at < 30 * 86_400_000)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, 3000);
  st.msgs = Object.fromEntries(keep);
  if (st.kept) st.kept = Object.fromEntries(Object.entries(st.kept).filter(([, at]) => now - at < 30 * 86_400_000).sort((a, b) => b[1] - a[1]).slice(0, 3000));
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(st));
    renameSync(`${file}.tmp`, file);
  } catch {}
}

/** The router reply's text in the FIRSTMATE channel (edited in place as the job moves). */
export function routeNote(s: StackDef, d: RouteDecision, state: JobState, messageUrl: string, label = "open the routed message"): string {
  const icon = { queued: "⏳", running: "⚙️", done: "✅", failed: "❌", stopped: "🛑" }[state];
  const why = d.by === "judge"
    ? `judge ${Math.round(d.confidence * 100)}%`
    : d.by === "forced" && d.detail.startsWith("moved")
      ? d.detail
      : d.by === "fallback"
        ? "fallback"
        : d.by;
  return `🧭 → stack: ${s.emoji} **${s.name}** (${why})\n${icon} ${state}${messageUrl ? `\n[${label}](<${messageUrl}>)` : ""}`; // one item per line (owner 2026-11-15); link audit 2026-11-15
}

/**
 * Stack memory (owner 2026-11-04, card agent-coordination-protocol): one durable state file per stack. The stack
 * session reads it first and updates it after every turn, so the context survives compaction, session resets and
 * archived Discord threads (threads are only the UI; the OMP session log stays the full record).
 */
export function stackMemoryFile(name: string, dir = process.env.FM_STACKS_DIR ?? join(homedir(), ".local", "state", "fm-stacks")): string {
  return join(dir, `${name.replace(/[^\w.-]/g, "_")}.md`);
}

/** Create the stack memory file with its sections when it does not exist. Never overwrites. Returns the path. */
export function ensureStackMemory(s: StackDef, file = stackMemoryFile(s.name)): string {
  if (existsSync(file)) return file;
  mkdirSync(dirname(file), { recursive: true });
  const body = [
    `# Stack memory: ${s.emoji} ${s.name}`,
    "",
    "Read this first. Update it after every turn (newest first; replace stale lines; keep it short).",
    "The OMP session log (sessions/stack-" + s.name + "/*.jsonl) is the full record. Discord threads are only the UI.",
    "",
    "## Decisions (with message links)",
    "",
    "## Open cards",
    "",
    "## Running jobs (fm board --stack " + s.name + ")",
    "",
    "## Standing rules",
    "",
    "## Last 10 owner requests",
    "",
  ].join("\n");
  writeFileSync(`${file}.tmp`, body);
  renameSync(`${file}.tmp`, file);
  return file;
}

/** Guardrail header for non-stack turns that remain in FIRSTMATE (card router-never-run-mq-in-firstmate). */
export function firstmateNoWorkPreamble(): string {
  return [
    `[FIRSTMATE guardrail] FIRSTMATE is coordination-only and NEVER executes code, config, board, or investigation work directly.`,
    `For any work item (including Master Queue, board, router, or bot changes), create a card and spawn it in its own stack/channel with \`fm-spawn --stack <stack>\` (\`${JOB_STACK}\` for Master Queue/board/orchestrator/routing, \`discord\` for Discord bot UX; never \`--stack ${GENERAL}\`).`,
    `Job-start replies: include \`⚓ item:<card>\` (and \`channel_mention\` when \`fm-spawn\` prints one); NEVER tell the owner to "watch the channel" — the bot links the job channel automatically and adds a 💯 reaction once the card is done.`,
    "",
  ].join("\n");
}
/** Header the stack's run gets in front of the owner's text. */
export function stackPreamble(s: StackDef, d: RouteDecision, sourceUrl: string, memory = stackMemoryFile(s.name)): string {
  return [
    `[FIRSTMATE router] You are the ${s.emoji} ${s.title} stack (sub-orchestrator "${s.name}") under FIRSTMATE.`,
    `The router sent you this owner message from the FIRSTMATE channel (${d.by}: ${d.detail}). Source: ${sourceUrl}`,
    `Stack memory: read ${memory} FIRST (decisions with message links, open cards, running jobs, standing rules such as "no spawn during freeze", last 10 owner requests). After this turn, update it: add this request (with its link) to "Last 10 owner requests" (keep 10), record new decisions and rules, refresh open cards and running jobs (\`fm board --stack ${s.name}\`). It survives compaction and session resets; Discord threads are only the UI.`,
    "Work only on this domain; related work stays in this stack. Report up to FIRSTMATE: keep the FIRSTMATE tracker current (fm find/fm set; set `fm field <id> stack " + s.name + "` on cards you create or work), and end with a short result.",
    "If the message belongs to another domain, never drop it (owner 2026-10-30): hand it off yourself. Create a card (fm add <id> running <area> <title> --src <owner message link>), write a task file from ~/Documents/reports/web/firstmate/task-template.md (it must have a `Flow: full|short` line and a `## Acceptance check` section, see flow.md; fm-spawn refuses it otherwise; add a `Tags: a, b` line with clear theme tags such as api-keys, macos, macos-manual, instagram, trading, vertex, security, reminders: fm-spawn puts them on the card), start it with `fm-spawn --label <tab> --cwd <folder> --task <file> --card <id> --stack <right stack>`, and reply in one line with the stack, card id, and `⚓ item:<id>`. Never use --stack firstmate and never run the job in this FIRSTMATE channel (owner 2026-11-26, card firstmate-stack-no-jobs): FIRSTMATE takes only owner input and indicators; work on FIRSTMATE itself, the master queue, orchestration, fm-spawn or autogrind uses --stack meta-dev.",
    `Job-start replies: include \`⚓ item:<card>\` (and \`channel_mention\` when \`fm-spawn\` prints one); NEVER tell the owner to "watch the channel" — the bot links the job channel automatically and adds a 💯 reaction once the card is done.`,
    `Coordination: before you start a job that touches a repo area, PR, branch, deploy or service, run \`fm board --stack ${s.name}\` and \`fm claims\`; never spawn a second job for a card that has a live job (fm-spawn refuses it).`,
    "",
  ].join("\n");
}
