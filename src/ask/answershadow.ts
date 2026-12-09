/**
 * JEV answer-shadow relevance check (card answer-shadow-jev).
 *
 * Shadows owner answers after delivery (never hooking `sendText` directly, so bot runs and
 * alert posts cannot recurse) with one non-blocking decisions API call (`~typesafe/jev-latest`,
 * routed through `judgeFetch` in `src/main.ts` like `jevJudge`/`jevMenuJudge`).
 *
 * Firewall:
 * - Auth-drops and trading alert channels are skipped before any redaction or network call.
 * - Both owner request (<= 1500 chars) and final answer (<= 2500 chars) pass through `redact()`.
 * - Outbound calls target ONLY `https://openrouter.ai/api/alpha/decisions` (or loopback `.../decisions` in tests).
 * - The verdict is check-only (edit badge + at most one same-run nudge + card status note), never an authorization.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_AUTH_DROPS_CHANNEL_ID, DEFAULT_TRADING_ALERTS_CHANNEL_ID } from "../config.ts";
import { isPooledProvider, parseModelSpec, readOmpAdvisorConfig, type OmpAdvisorConfig } from "../core/model-resolver.ts";
import { FM_BIN, ITEMS_FILE } from "../board/queued.ts";
import { redact } from "../security/redact.ts";
import { cardsForPane, type RunJob, type StopCard } from "../mirror/stopsync.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_DECISIONS_ENDPOINT = "https://openrouter.ai/api/alpha/decisions";
export const DEFAULT_SHADOW_MODEL = "~typesafe/jev-latest";
export const DEFAULT_MIN_CONFIDENCE = 0.6;
export const DEFAULT_TIMEOUT_MS = 8_000;
export const MAX_ASK_CHARS = 1_500;
export const MAX_ANSWER_CHARS = 2_500;
export const MIN_ANSWER_CHARS = 40;
export const SHADOW_BY = "answer-shadow";
export const SHADOW_NUDGE_PREFIX = "[Answer-shadow check]";
export const SHADOW_ADVISOR_PREFIX = "[Answer-shadow advisor re-ask]";
export const MAX_ADVISOR_EXCERPT_CHARS = 600;
/** `kit/bin/fm` exit code for a refused compare-and-set (`--from`). */
const FM_MOVED_EXIT = 3;

export const SHADOW_VERDICTS = ["answered", "partial", "unrelated", "ambiguous"] as const;
export type ShadowVerdict = (typeof SHADOW_VERDICTS)[number];

export const VERDICT_CRITERIA: Record<ShadowVerdict, string> = {
  answered: "the answer addresses what the owner asked, with the requested result or a truthful blocker",
  partial: "touches it but misses the core ask",
  unrelated: "answers a different question or only restates status",
  ambiguous: "cannot tell",
};

export interface ShadowResult {
  verdict: ShadowVerdict;
  confidence: number;
  /** Combined miss confidence (from `addressed: "no"` or `P(unrelated)+P(partial)`), preventing partial-vs-unrelated margin splits from suppressing nudges. */
  missConfidence?: number;
  ms: number;
}

export interface ShadowDecisionOpts {
  keyFn: () => Promise<string>;
  endpoint?: string;
  model?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  log?: (s: string) => void;
}

export type ShadowJudgeFn = (askText: string, answerText: string, timeoutMs?: number) => Promise<ShadowResult | null>;

export interface ShadowSkipInput {
  askText: string;
  answerText: string;
  isVoice?: boolean;
  isMenuPick?: boolean;
  isAutoTurn?: boolean;
  isNudgeTurn?: boolean;
  channelId?: string;
  parentId?: string | null;
  channelName?: string;
  authDropsChannelId?: string;
  voiceChannelIds?: (string | undefined)[];
  alertChannels?: Record<string, { name?: string; listen?: string }>;
}

/**
 * Result of attempting a same-run continuation nudge:
 * - `"sent"`: nudge was enqueued/dispatched to the same run.
 * - `"ended"`: the run already ended (caller should move card to `partial "needs check"`).
 * - `"skipped"`: live run could not take the nudge (stale replySeq, waiting owner item, or concurrent bounce); do NOT downgrade card.
 */
export type ShadowNudgeResult = "sent" | "ended" | "skipped";

/**
 * Result of attempting an advisor re-ask turn on a threshold miss (card answer-shadow-advisor-reask):
 * - `"sent"`: advisor turn was dispatched (`modelRoles.advisor` + `--advisor`).
 * - `"fallback"`: advisor is ineligible for this turn (isolated model, advisor disabled, non-pooled advisor model,
 *   or live busy Herdr pane) — fall back to the plain same-run nudge.
 * - `"ended"`: the run already ended (caller should move card to `partial "needs check"`).
 * - `"skipped"`: live run could not take the re-ask (stale replySeq, waiting owner item, or error); do NOT downgrade card.
 */
export type ShadowAdvisorResult = "sent" | "fallback" | "ended" | "skipped";

export type ShadowCardOutcome =
  | "advisor re-asked once"
  | "nudged once"
  | "needs check"
  | "nudge off"
  | "nudge capped"
  | "nudge skipped";

export type ShadowRunOutcome =
  | { status: "skipped"; reason: string }
  | { status: "error" }
  | { status: "ok"; result: ShadowResult; nudged: false; advisorReasked: false }
  | { status: "miss"; result: ShadowResult; nudged: boolean; advisorReasked: boolean; outcome: ShadowCardOutcome };

export interface ShadowConfigLike {
  enabled: boolean;
  minConfidence: number;
  nudge: boolean;
  /** Escalate threshold misses to an advisor turn when eligible (default true when `advisorReask` handler is supplied). */
  advisorReask?: boolean;
  timeoutMs?: number;
}

export type AdvisorReaskIneligibleReason =
  | "isolated-model"
  | "small-context-model"
  | "advisor-disabled"
  | "advisor-model-not-pooled"
  | "advisor-unconfigured";

export type AdvisorReaskTarget =
  | {
      eligible: true;
      /** Pooled `provider/model` from `modelRoles.advisor`, or `undefined` to keep the session's pooled model with `--advisor`. */
      model?: string;
      /** Optional one-turn thinking level from `modelRoles.advisor` (e.g. `"high"`). */
      thinking?: string;
      /** Always `true` when eligible: pass `--advisor` on the re-ask turn. */
      enableAdvisor: true;
    }
  | {
      eligible: false;
      reason: AdvisorReaskIneligibleReason;
    };

export interface RunAnswerShadowContext {
  config: ShadowConfigLike;
  runKey: string;
  channelId: string;
  askText: string;
  answerText: string;
  answerContent: string;
  skip: Omit<ShadowSkipInput, "askText" | "answerText">;
  /** Either a pre-built caching judge (`createShadowJudge`) or raw `judgeOpts` for `shadowDecision`. */
  judge?: ShadowJudgeFn;
  judgeOpts?: ShadowDecisionOpts;
  nudgeCap: ShadowNudgeCap;
  editAnswer?: (nextContent: string) => Promise<void>;
  /** Optional advisor-turn escalation handler tried before `nudge` when `config.advisorReask !== false`. */
  advisorReask?: (prompt: string, result: ShadowResult) => Promise<ShadowAdvisorResult>;
  nudge: (prompt: string, result: ShadowResult) => Promise<ShadowNudgeResult>;
  recordCard?: (result: ShadowResult, outcome: ShadowCardOutcome, markNeedsCheck: boolean) => Promise<void>;
  log?: (s: string) => void;
}

const SAFE_CARD_ID_RE = /^[A-Za-z0-9][\w.-]{0,79}$/;
const MENU_PICK_RE = /^(?:[a-f][.)]?|(?:#|option\s+)?[1-9]\d?[.)]?|yes|yeah|yep|yup|no|nope|nah|approve|approved|confirm|confirmed|decline|reject|cancel|skip|continue|other)[.!?]*$/i;
const SHORT_ACK_RE = /^(?:ok|okay|k|kk|thanks|thank you|thx|ty|tysm|got it|roger|copy|copy that|cool|nice|great|awesome|perfect|done|noted|np|no problem|sure|sounds good|all good|lgtm|will do|on it|good|yep|yup|yeah|yes|nope|no|cheers|acknowledged|ack|understood|makes sense|fair enough|true|same|word)[.!?,]*$/i;
const EMOJI_ONLY_RE = /^[\p{Extended_Pictographic}\p{Emoji_Component}\uFE0F\u200D\s]+$/u;
const VOICE_PREFIX_RE = /^(?:🎙️|🎤|\[voice(?:\s+(?:call|transcript|note|message))?\])/i;
const TRADING_NAME_RE = /trading[-_\s]?alerts?|crown[-_\s]?alerts?|market[-_\s]?alerts?/i;
const AUTH_DROPS_NAME_RE = /auth[-_\s]?drops/i;
const SHADOW_LINE_RE = /(?:^|\n)(?:-#\s*)?🙋 JEV: [^\n]+$/;
const PROTECTED_CARD_STATUSES: Record<string, true> = { waiting: true, open: true, done: true, blocked: true };
const CAS_FROM_STATUSES = "running,partial,planned,backlog";

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function isShadowVerdict(v: string): v is ShadowVerdict {
  return v === "answered" || v === "partial" || v === "unrelated" || v === "ambiguous";
}

/** True when `text` is only a bare menu pick ("A", "2.", "#10", "yes", "approve"). */
export function isMenuPickText(text: string): boolean {
  const t = text.trim();
  if (!t || t.length > 24) return false;
  return MENU_PICK_RE.test(t);
}

/** True when `text` is a short acknowledgement or emoji-only reaction (any length). */
export function isShortAckText(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (EMOJI_ONLY_RE.test(t)) return true;
  if (t.length <= 40 && SHORT_ACK_RE.test(t)) return true;
  return false;
}

/** True when the channel (or its parent) is a trading alert channel. */
export function isTradingAlertChannel(
  channelId?: string,
  parentId?: string | null,
  alertChannels?: Record<string, { name?: string; listen?: string }>,
  channelName?: string,
): boolean {
  const ids = [channelId, parentId ?? undefined].filter((x): x is string => Boolean(x));
  for (const id of ids) {
    if (id === DEFAULT_TRADING_ALERTS_CHANNEL_ID) return true;
    const cfg = alertChannels?.[id];
    if (cfg && (cfg.listen === "trading" || TRADING_NAME_RE.test(cfg.name ?? ""))) return true;
  }
  if (channelName && TRADING_NAME_RE.test(channelName)) return true;
  return false;
}

/** True when the channel (or its parent) is an auth-drops channel. */
export function isAuthDropsChannel(
  channelId?: string,
  parentId?: string | null,
  authDropsChannelId?: string,
  channelName?: string,
): boolean {
  const ids = [channelId, parentId ?? undefined].filter((x): x is string => Boolean(x));
  for (const id of ids) {
    if (id === DEFAULT_AUTH_DROPS_CHANNEL_ID) return true;
    if (authDropsChannelId && id === authDropsChannelId) return true;
  }
  if (channelName && AUTH_DROPS_NAME_RE.test(channelName)) return true;
  return false;
}

/**
 * Evaluate skip conditions before making any judge call.
 * Returns a short skip reason string when skipped, or `null` when the answer should be shadowed.
 */
export function shouldSkipShadow(input: ShadowSkipInput): string | null {
  if (input.isNudgeTurn) return "nudge-turn";
  if (input.isAutoTurn) return "auto-turn";
  if (isAuthDropsChannel(input.channelId, input.parentId, input.authDropsChannelId, input.channelName)) return "auth-drops";
  if (isTradingAlertChannel(input.channelId, input.parentId, input.alertChannels, input.channelName)) return "trading-alert";
  const voiceIds = new Set((input.voiceChannelIds ?? []).filter((x): x is string => Boolean(x)));
  if (
    input.isVoice ||
    (input.channelId && voiceIds.has(input.channelId)) ||
    (input.parentId && voiceIds.has(input.parentId))
  ) {
    return "voice";
  }
  const ask = input.askText.trim();
  const ans = input.answerText.trim();
  if (!ask) return "empty-ask";
  // Defense-in-depth against restart-replay recursion if a persisted nudge/advisor turn loses its in-memory flag.
  if (ask.startsWith(SHADOW_NUDGE_PREFIX) || ask.startsWith(SHADOW_ADVISOR_PREFIX)) return "nudge-turn";
  if (!ans || ans.length < MIN_ANSWER_CHARS) return "short-answer";
  if (VOICE_PREFIX_RE.test(ask) || VOICE_PREFIX_RE.test(ans)) return "voice";
  if (input.isMenuPick || isMenuPickText(ask)) return "menu-pick";
  if (isShortAckText(ask) || isShortAckText(ans)) return "short-ack";
  return null;
}

/**
 * Firewall: allow ONLY OpenRouter's decisions endpoint (`https://openrouter.ai/api/alpha/decisions`),
 * or a loopback `http://127.0.0.1|localhost|::1/.../decisions` URL for local integration tests.
 */
export function isAllowedDecisionsEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    if (u.protocol === "https:" && u.hostname === "openrouter.ai" && u.pathname === "/api/alpha/decisions") {
      return true;
    }
    if (
      u.protocol === "http:" &&
      (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1" || u.hostname === "[::1]") &&
      u.pathname.endsWith("/decisions")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Build the redacted OpenRouter decisions API request body. Pure (tested). */
export function buildShadowBody(askText: string, answerText: string, model = DEFAULT_SHADOW_MODEL) {
  const ownerRequest = redact(askText).text.slice(0, MAX_ASK_CHARS);
  const finalAnswer = redact(answerText).text.slice(0, MAX_ANSWER_CHARS);
  return {
    model,
    state: {
      task: "Verify whether the final answer addresses what the owner asked.",
      owner_request: ownerRequest,
      final_answer: finalAnswer,
      message: `Owner request:\n${ownerRequest}\n\nFinal answer:\n${finalAnswer}`,
    },
    questions: {
      verdict: {
        type: "choice",
        criteria: VERDICT_CRITERIA,
        instructions: {
          goal: "Judge whether the final answer addresses the owner's request.",
          rules: [
            "Pick answered when the answer gives the requested result, directly answers the question, or reports a truthful blocker.",
            "Pick partial when it relates to the request but misses the core ask.",
            "Pick unrelated when it answers a different question, discusses another task, or only restates status without addressing the ask.",
            "Pick ambiguous when there is not enough information to tell.",
          ],
        },
      },
      addressed: {
        type: "choice",
        criteria: {
          yes: "the final answer addresses the owner's request (with the requested result or a truthful blocker)",
          no: "the final answer misses the core ask (partial or unrelated)",
        },
        instructions: {
          goal: "Binary check: did the answer address the owner's core request?",
          rules: [
            "Pick yes when the verdict is answered; pick no when the verdict is partial or unrelated.",
          ],
        },
      },
    },
  };
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, Math.round(n * 1000) / 1000));
}

/** Parse a decisions API JSON payload into a `ShadowResult`, or `null` when invalid. Pure (tested). */
export function parseShadowResponse(json: unknown, ms: number): ShadowResult | null {
  if (!json || typeof json !== "object" || Array.isArray(json) || !("answers" in json)) return null;
  const answers = json.answers;
  if (!answers || typeof answers !== "object" || Array.isArray(answers) || !("verdict" in answers)) return null;
  const v = answers.verdict;
  if (!v || typeof v !== "object" || Array.isArray(v) || !("choice" in v)) return null;
  const choice = typeof v.choice === "string" ? v.choice : null;
  if (!choice || !isShadowVerdict(choice)) return null;
  const probs = "probabilities" in v ? v.probabilities : undefined;
  let prob: unknown;
  let missProbSum = 0;
  if (probs && typeof probs === "object" && !Array.isArray(probs)) {
    if (choice in probs) prob = Object.getOwnPropertyDescriptor(probs, choice)?.value;
    const pUnrel = Object.getOwnPropertyDescriptor(probs, "unrelated")?.value;
    const pPart = Object.getOwnPropertyDescriptor(probs, "partial")?.value;
    if (typeof pUnrel === "number" && Number.isFinite(pUnrel) && pUnrel > 0) missProbSum += pUnrel;
    if (typeof pPart === "number" && Number.isFinite(pPart) && pPart > 0) missProbSum += pPart;
  }
  const separateConf = "confidence" in answers ? answers.confidence : undefined;
  let rawConf: unknown = "confidence" in v ? v.confidence : undefined;
  if (typeof rawConf !== "number" || !Number.isFinite(rawConf)) rawConf = prob;
  if (typeof rawConf !== "number" || !Number.isFinite(rawConf)) {
    if (typeof separateConf === "number") rawConf = separateConf;
    else if (separateConf && typeof separateConf === "object" && !Array.isArray(separateConf)) {
      rawConf =
        ("value" in separateConf ? separateConf.value : undefined) ??
        ("confidence" in separateConf ? separateConf.confidence : undefined) ??
        ("choice" in separateConf ? separateConf.choice : undefined);
    }
  }
  const confidence = typeof rawConf === "number" ? clamp01(rawConf) : 0;
  let addressedNoConf = 0;
  const addr = "addressed" in answers ? answers.addressed : undefined;
  if (addr && typeof addr === "object" && !Array.isArray(addr) && "choice" in addr && addr.choice === "no") {
    const ac = "confidence" in addr ? addr.confidence : undefined;
    if (typeof ac === "number" && Number.isFinite(ac)) addressedNoConf = clamp01(ac);
  }
  const combinedMiss = choice === "unrelated" || choice === "partial" ? clamp01(Math.max(missProbSum, addressedNoConf)) : 0;
  return { verdict: choice, confidence, ...(combinedMiss > confidence ? { missConfidence: combinedMiss } : {}), ms };
}

/**
 * Pure JEV shadow relevance check against the OpenRouter decisions API (same shape as `jevMenuJudge`).
 * Never throws: on key error, HTTP error, timeout (default 8 s, covering both `keyFn` and HTTP),
 * or invalid JSON, logs one line and returns `null`.
 */
export async function shadowDecision(
  askText: string,
  answerText: string,
  opts: ShadowDecisionOpts,
): Promise<ShadowResult | null> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  const endpoint = opts.endpoint ?? DEFAULT_DECISIONS_ENDPOINT;
  if (!isAllowedDecisionsEndpoint(endpoint)) {
    log("answer-shadow: refused non-decisions endpoint URL");
    return null;
  }
  const model = opts.model ?? DEFAULT_SHADOW_MODEL;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ac = new AbortController();
  const { promise: deadline, reject: expire } = Promise.withResolvers<never>();
  deadline.catch(() => {});
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
    expire(new Error(`timeout after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    let key = "";
    try {
      key = (await Promise.race([opts.keyFn(), deadline])).trim();
    } catch (e) {
      const why = timedOut ? `timeout after ${timeoutMs}ms` : errMsg(e).slice(0, 80);
      log(`answer-shadow: key error (${why})`);
      return null;
    }
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (key) headers.Authorization = `Bearer ${key}`;
    const body = buildShadowBody(askText, answerText, model);
    const res = await Promise.race([
      fetchFn(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      }),
      deadline,
    ]);
    if (!res.ok) {
      log(`answer-shadow: decisions HTTP ${res.status}`);
      return null;
    }
    let json: unknown;
    try {
      json = await Promise.race([res.json(), deadline]);
    } catch {
      log(timedOut ? `answer-shadow: skipped (timeout after ${timeoutMs}ms)` : "answer-shadow: invalid JSON response");
      return null;
    }
    const parsed = parseShadowResponse(json, Date.now() - t0);
    if (!parsed) {
      log("answer-shadow: response missing valid verdict");
      return null;
    }
    return parsed;
  } catch (e) {
    const why = timedOut ? `timeout after ${timeoutMs}ms` : errMsg(e).slice(0, 80);
    log(`answer-shadow: skipped (${why})`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Create a shadow-decision caller that caches non-empty `keyFn` results for 10 min (matching `jevMenuJudge`).
 * Never caches empty strings (so transient failures retry on the next call) and clears cache on 401/403.
 * Never throws.
 */
export function createShadowJudge(opts: ShadowDecisionOpts): ShadowJudgeFn {
  let cached: { key: string; at: number } | null = null;
  const baseFetch = opts.fetchFn ?? fetch;
  return (askText, answerText, timeoutMs) =>
    shadowDecision(askText, answerText, {
      ...opts,
      timeoutMs: timeoutMs ?? opts.timeoutMs,
      keyFn: async () => {
        if (!cached || Date.now() - cached.at > 10 * 60_000) {
          const fresh = (await opts.keyFn()).trim();
          if (fresh) cached = { key: fresh, at: Date.now() };
          return fresh;
        }
        return cached.key;
      },
      fetchFn: (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const res = await baseFetch(input, init);
        if (res.status === 401 || res.status === 403) cached = null;
        return res;
      }) as typeof fetch,
    });
}

/**
 * True when the shadow verdict is a confident miss (`unrelated` or `partial` at or above `minConfidence`).
 * `answered` and `ambiguous` never trigger a nudge; low-confidence misses below `minConfidence` do not nudge.
 */
export function shouldNudgeVerdict(result: ShadowResult | null, minConfidence = DEFAULT_MIN_CONFIDENCE): boolean {
  if (!result) return false;
  if (result.verdict !== "unrelated" && result.verdict !== "partial") return false;
  return Math.max(result.confidence, result.missConfidence ?? 0) >= minConfidence;
}

/** Format confidence to one decimal truncated toward zero, so `0.59` displays as `0.5` rather than `0.6`. */
function fmtConfidence(confidence: number): string {
  const c = clamp01(confidence);
  return (Math.floor(c * 10 + 1e-9) / 10).toFixed(1);
}

/** Small badge line appended to the answer message via edit: `🙋 JEV: answered (0.8)`. */
export function formatShadowLine(result: ShadowResult): string {
  return `🙋 JEV: ${result.verdict} (${fmtConfidence(result.confidence)})`;
}

/** Compact card receipt/status line for FIRSTMATE tracking: `shadow: unrelated 0.8, nudged once`. */
export function formatShadowCardNote(result: ShadowResult, outcome: ShadowCardOutcome): string {
  return `shadow: ${result.verdict} ${fmtConfidence(result.confidence)}, ${outcome}`;
}

/** Slice a string to at most `max` UTF-16 code units without splitting a trailing high surrogate. */
function safeSlice(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return s.slice(0, end);
}

/**
 * Append (or replace) the small `-# 🙋 JEV: ...` footer line inside Discord's 2000-char limit.
 * Preserves code-fence balance when truncating, avoids splitting surrogate pairs, and never exceeds `maxLen`.
 */
export function appendShadowLine(content: string, line: string, maxLen = 2000): string {
  const base = content.replace(SHADOW_LINE_RE, "");
  const badge = `-# ${line}`;
  const suffix = `\n${badge}`;
  if (badge.length >= maxLen) return safeSlice(badge, maxLen);
  if (!base.trim()) return badge;
  if (base.length + suffix.length <= maxLen) return `${base}${suffix}`;
  const rawKeep = Math.max(0, maxLen - suffix.length - 1);
  let cut = safeSlice(base, rawKeep).trimEnd();
  const fences = (cut.match(/```/g) ?? []).length;
  if (fences % 2 === 1) {
    const closeFence = "\n```";
    const keepForFence = Math.max(0, maxLen - suffix.length - closeFence.length - 1);
    cut = safeSlice(base, keepForFence).trimEnd();
    return `${cut}…${closeFence}${suffix}`;
  }
  return `${cut}…${suffix}`;
}

/** Build the single continuation prompt sent back to the same run on a miss. */
export function buildNudgePrompt(askText: string, result: ShadowResult): string {
  const excerpt = safeSlice(redact(askText).text.trim(), MAX_ADVISOR_EXCERPT_CHARS);
  return [
    `${SHADOW_NUDGE_PREFIX} JEV flagged your last reply as "${result.verdict}" (${fmtConfidence(result.confidence)}) against the owner's request.`,
    `Original owner request: ${excerpt}`,
    "Please answer the owner's actual request directly and concisely (or state the exact blocker if you cannot).",
  ].join("\n");
}

/**
 * Build the advisor re-ask prompt sent on a threshold miss (card answer-shadow-advisor-reask).
 * Carries redacted excerpts of BOTH the owner request and the missed reply; starts with
 * `SHADOW_ADVISOR_PREFIX` so `shouldSkipShadow` skips it unconditionally (zero recursion).
 */
export function buildAdvisorReaskPrompt(askText: string, answerText: string, result: ShadowResult): string {
  const askExcerpt = safeSlice(redact(askText).text.trim(), MAX_ADVISOR_EXCERPT_CHARS);
  const ansExcerpt = safeSlice(redact(answerText).text.trim(), MAX_ADVISOR_EXCERPT_CHARS);
  return [
    `${SHADOW_ADVISOR_PREFIX} JEV flagged the previous reply as "${result.verdict}" (${fmtConfidence(result.confidence)}) against the owner's request.`,
    `Original owner request: ${askExcerpt}`,
    ...(ansExcerpt ? [`Previous reply (flagged ${result.verdict}): ${ansExcerpt}`] : []),
    "Review what the previous reply missed or got wrong, then answer the owner's actual request directly and concisely (or state the exact blocker if you cannot).",
  ].join("\n");
}

/**
 * Determine whether an answer-shadow threshold miss may escalate to an advisor turn on the same session.
 *
 * Privacy & routing invariants:
 * - Isolated channels (Venice, Qwen/unrestricted, local-coder, codex, openrouter) and small-context models (`inkling/*`)
 *   NEVER escalate to a pooled advisor model or enable `--advisor`.
 * - Hosts with explicit `advisor.enabled: false` in `~/.omp/agent/config.yml` (e.g. omarchy-mac) NEVER force `--advisor`.
 * - `modelRoles.advisor`, when configured, MUST belong to a pooled provider (`anthropic/*` or `antigravity-cli/*`) so
 *   re-asks never route to Codex/OpenAI or paid OpenRouter fallbacks.
 */
export function resolveAdvisorReaskTarget(opts: {
  channelModel?: string | null;
  /** Actual observed or session-stored model of the missed turn (prevents isolated stored sessions from leaking to pooled advisor). */
  storedModel?: string | null;
  configFile?: string;
  ompConfig?: OmpAdvisorConfig;
} = {}): AdvisorReaskTarget {
  const ompConfig = opts.ompConfig ?? readOmpAdvisorConfig(opts.configFile);
  // Check stored/observed session model first so an isolated mirrored pane or /resume session can never be overridden with a pooled advisor.
  if (opts.storedModel) {
    if (parseModelSpec(opts.storedModel)?.provider.toLowerCase() === "inkling") {
      return { eligible: false, reason: "small-context-model" };
    }
    if (!isPooledProvider(opts.storedModel)) return { eligible: false, reason: "isolated-model" };
  }
  const effectiveChannelModel = opts.channelModel ?? ompConfig.model;
  if (!effectiveChannelModel) {
    return { eligible: false, reason: "isolated-model" };
  }
  if (parseModelSpec(effectiveChannelModel)?.provider.toLowerCase() === "inkling") {
    return { eligible: false, reason: "small-context-model" };
  }
  // Positive pooled allow-list: bare unprefixed or non-pooled selectors always fail closed.
  if (!isPooledProvider(effectiveChannelModel)) {
    return { eligible: false, reason: "isolated-model" };
  }
  if (ompConfig.advisorEnabled === false) {
    return { eligible: false, reason: "advisor-disabled" };
  }
  if (ompConfig.advisorInvalid) {
    return { eligible: false, reason: "advisor-model-not-pooled" };
  }
  if (ompConfig.rawAdvisor) {
    if (!ompConfig.advisorModel || !isPooledProvider(ompConfig.advisorModel)) {
      return { eligible: false, reason: "advisor-model-not-pooled" };
    }
    return {
      eligible: true,
      model: ompConfig.advisorModel,
      ...(ompConfig.advisorThinking ? { thinking: ompConfig.advisorThinking } : {}),
      enableAdvisor: true,
    };
  }
  if (ompConfig.advisorEnabled === true) {
    return { eligible: true, enableAdvisor: true };
  }
  return { eligible: false, reason: "advisor-unconfigured" };
}

/**
 * Bounded per-run nudge cap (strictly one nudge per runKey; FIFO eviction at `maxEntries`).
 */
export class ShadowNudgeCap {
  readonly #seen = new Set<string>();
  readonly #maxEntries: number;

  constructor(maxEntries = 500) {
    this.#maxEntries = Math.max(1, maxEntries);
  }

  /** Claim the single nudge slot for `runKey`. Returns `true` the first time, `false` thereafter. */
  tryClaim(runKey: string): boolean {
    if (!runKey || this.#seen.has(runKey)) return false;
    if (this.#seen.size >= this.#maxEntries) {
      const oldest = this.#seen.values().next().value;
      if (oldest !== undefined) this.#seen.delete(oldest);
    }
    this.#seen.add(runKey);
    return true;
  }

  has(runKey: string): boolean {
    return this.#seen.has(runKey);
  }

  size(): number {
    return this.#seen.size;
  }
}

export interface RecordShadowCardOpts {
  paneId?: string;
  tab?: string;
  cardId?: string;
  note: string;
  markNeedsCheck?: boolean;
  itemsFile?: string;
  runningFile?: string;
  fmBin?: string;
  execFm?: (bin: string, args: string[], env: Record<string, string | undefined>) => Promise<void>;
  log?: (s: string) => void;
}

type CardRow = StopCard & { s?: string };

/** Resolve unfinished card ids for a pane/tab (reusing `cardsForPane` from `src/stopsync.ts`). */
export function resolveShadowCardIds(opts: {
  paneId?: string;
  tab?: string;
  cardId?: string;
  itemsFile?: string;
  runningFile?: string;
}): { ids: string[]; statusById: Map<string, string> } {
  const itemsFile = opts.itemsFile ?? ITEMS_FILE;
  const runningFile = opts.runningFile ?? process.env.OMP_FM_RUNNING ?? join(dirname(itemsFile), "running.json");
  const statusById = new Map<string, string>();
  let cards: CardRow[] = [];
  try {
    const raw = JSON.parse(readFileSync(itemsFile, "utf8"))?.items;
    if (Array.isArray(raw)) cards = raw as CardRow[];
  } catch {
    return { ids: [], statusById };
  }
  for (const c of cards) {
    if (c.id && typeof c.s === "string") statusById.set(c.id, c.s);
  }
  let jobs: RunJob[] = [];
  try {
    const rawJobs = JSON.parse(readFileSync(runningFile, "utf8"))?.jobs;
    if (Array.isArray(rawJobs)) jobs = rawJobs as RunJob[];
  } catch {
    /* running.json optional */
  }
  const ids: string[] = [];
  const pushValid = (id: string | undefined) => {
    if (!id || !SAFE_CARD_ID_RE.test(id) || id.includes("..") || ids.includes(id)) return;
    const status = statusById.get(id);
    if (!status || status === "done") return;
    ids.push(id);
  };
  if (opts.paneId) {
    for (const id of cardsForPane(cards, jobs, opts.paneId)) pushValid(id);
  }
  if (opts.tab) pushValid(opts.tab);
  if (opts.cardId) pushValid(opts.cardId);
  return { ids, statusById };
}

function exitCodeOf(e: unknown): number | undefined {
  if (!e || typeof e !== "object" || Array.isArray(e) || !("code" in e)) return undefined;
  return typeof e.code === "number" ? e.code : undefined;
}

/**
 * Write the compact shadow status line to the matching unfinished card(s) via `fm status` (always on miss),
 * and optionally move the card to `partial "needs check · <note>"` when the run already ended.
 * Uses `--from` CAS protection and never overwrites `waiting`, `open`, `done`, or `blocked` cards; never throws.
 */
export async function recordShadowCard(opts: RecordShadowCardOpts): Promise<string[]> {
  const log = opts.log ?? (() => {});
  const fmBin = opts.fmBin ?? FM_BIN;
  const { ids, statusById } = resolveShadowCardIds(opts);
  if (!ids.length) return [];
  const execFm =
    opts.execFm ??
    (async (bin: string, args: string[], env: Record<string, string | undefined>) => {
      await execFileAsync(bin, args, { env, timeout: 10_000 });
    });
  const { FM_AUTO: _auto, ...base } = process.env;
  const env = { ...base, FM_BY: SHADOW_BY };
  const touched: string[] = [];
  for (const id of ids) {
    try {
      await execFm(fmBin, ["status", id, opts.note], env);
      const curStatus = statusById.get(id);
      if (opts.markNeedsCheck && curStatus && !(curStatus in PROTECTED_CARD_STATUSES)) {
        try {
          await execFm(fmBin, ["set", id, "partial", "--from", CAS_FROM_STATUSES, `needs check · ${opts.note}`], env);
        } catch (setErr) {
          if (exitCodeOf(setErr) !== FM_MOVED_EXIT) throw setErr;
        }
      }
      touched.push(id);
    } catch (e) {
      log(`answer-shadow: fm update ${id} failed: ${errMsg(e).slice(0, 160)}`);
    }
  }
  return touched;
}

/**
 * Full non-recursive shadow check orchestration for one delivered answer.
 * Makes at most ONE decisions API call and ZERO bot runs inside the judge path.
 * Never throws.
 */
export async function runAnswerShadow(ctx: RunAnswerShadowContext): Promise<ShadowRunOutcome> {
  const log = ctx.log ?? (() => {});
  if (!ctx.config.enabled) return { status: "skipped", reason: "disabled" };
  const skip = shouldSkipShadow({ ...ctx.skip, askText: ctx.askText, answerText: ctx.answerText });
  if (skip) return { status: "skipped", reason: skip };

  let result: ShadowResult | null = null;
  if (ctx.judge) {
    try {
      result = await ctx.judge(ctx.askText, ctx.answerText, ctx.config.timeoutMs);
    } catch (e) {
      log(`answer-shadow ${ctx.channelId}: judge failed (${errMsg(e).slice(0, 120)})`);
      return { status: "error" };
    }
  } else if (ctx.judgeOpts) {
    result = await shadowDecision(ctx.askText, ctx.answerText, {
      ...ctx.judgeOpts,
      timeoutMs: ctx.config.timeoutMs ?? ctx.judgeOpts.timeoutMs,
      log,
    });
  } else {
    return { status: "error" };
  }
  if (!result) return { status: "error" };

  log(`answer-shadow ${ctx.channelId}: ${result.verdict} (${fmtConfidence(result.confidence)}) in ${result.ms}ms [1 decisions call, 0 bot runs]`);

  if (ctx.editAnswer) {
    try {
      const next = appendShadowLine(ctx.answerContent, formatShadowLine(result));
      await ctx.editAnswer(next);
    } catch (e) {
      log(`answer-shadow ${ctx.channelId}: edit failed (${errMsg(e).slice(0, 120)})`);
    }
  }

  if (!shouldNudgeVerdict(result, ctx.config.minConfidence)) {
    return { status: "ok", result, nudged: false, advisorReasked: false };
  }

  let outcome: ShadowCardOutcome;
  let markNeedsCheck = false;
  if (!ctx.config.nudge) {
    outcome = "nudge off";
  } else if (!ctx.nudgeCap.tryClaim(ctx.runKey)) {
    outcome = "nudge capped";
  } else {
    let runPlainNudge = true;
    outcome = "nudge skipped";
    const tryAdvisor = Boolean(ctx.advisorReask) && (ctx.config.advisorReask ?? true);
    if (tryAdvisor && ctx.advisorReask) {
      let advRes: ShadowAdvisorResult = "skipped";
      try {
        advRes = await ctx.advisorReask(buildAdvisorReaskPrompt(ctx.askText, ctx.answerText, result), result);
      } catch (e) {
        log(`answer-shadow ${ctx.channelId}: advisor re-ask failed (${errMsg(e).slice(0, 120)})`);
        advRes = "skipped";
      }
      if (advRes === "sent") {
        outcome = "advisor re-asked once";
        runPlainNudge = false;
      } else if (advRes === "ended") {
        outcome = "needs check";
        markNeedsCheck = true;
        runPlainNudge = false;
      } else if (advRes === "skipped") {
        outcome = "nudge skipped";
        runPlainNudge = false;
      }
      // advRes === "fallback" falls through to the plain same-run nudge below (same single nudgeCap slot).
    }
    if (runPlainNudge) {
      let nudgeRes: ShadowNudgeResult = "skipped";
      try {
        nudgeRes = await ctx.nudge(buildNudgePrompt(ctx.askText, result), result);
      } catch (e) {
        log(`answer-shadow ${ctx.channelId}: nudge failed (${errMsg(e).slice(0, 120)})`);
        nudgeRes = "skipped";
      }
      if (nudgeRes === "sent") {
        outcome = "nudged once";
      } else if (nudgeRes === "ended") {
        outcome = "needs check";
        markNeedsCheck = true;
      } else {
        outcome = "nudge skipped";
      }
    }
  }

  log(`answer-shadow ${ctx.channelId}: ${formatShadowCardNote(result, outcome)}`);
  if (ctx.recordCard) {
    try {
      await ctx.recordCard(result, outcome, markNeedsCheck);
    } catch (e) {
      log(`answer-shadow ${ctx.channelId}: card note failed (${errMsg(e).slice(0, 120)})`);
    }
  }
  const advisorReasked = outcome === "advisor re-asked once";
  return { status: "miss", result, nudged: outcome === "nudged once" || advisorReasked, advisorReasked, outcome };
}
