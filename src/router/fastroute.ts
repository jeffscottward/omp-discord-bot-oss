/**
 * Fast replies (card jev-fast-router, owner plan 2026-11-10 "faster replies plan (JEV router inside omp)").
 *
 * Every owner message still runs through omp. Before today's path, one router decision (the existing judge route:
 * `decisionsFetch` = Claude Haiku first, OpenRouter `~typesafe/jev-latest` as backup; message text only, redacted,
 * max 1500 chars) sorts the message:
 * - light: casual chat. omp runs with the fastest Claude model, no tools, no thinking, a short system prompt and a
 *   short context (recent channel messages), and the text streams into one Discord message (edits ~1 per second).
 * - medium / heavy: today's path, unchanged (channel model, tools, one final answer after the ⚙️ Working… message).
 * The router never answers. A router failure, a slow router (> timeoutMs) or a low confidence = today's path.
 * The light model may hand a message back (`<<HEAVY>>`); then today's path runs as if the router had said heavy.
 *
 * Light runs use the real ~/.omp/agent (the one Anthropic login; nothing is copied). Only mcp.json is hidden from
 * the light process (bwrap read-only bind of an empty file), so no MCP server starts and no tool schema is sent.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { extractAsk } from "../ask/ask.ts";
import { stripTokens } from "../board/dashlink.ts";
import { findCharts, hideDiagrams } from "../format/chartrender.ts";
import { prepareOutbound } from "../format/outbound.ts";
import { redact } from "../security/redact.ts";
import { attachTail, buildTail } from "../format/replytail.ts";
import { findTables } from "../format/tablerender.ts";

import type {
  ContextLine,
  EligibilityInput,
  FastRouterSettings,
  PromptEffort,
  RouteDecision,
  Tier,
} from "./fastroute-types.ts";
export type {
  ContextLine,
  EligibilityInput,
  FastRouterSettings,
  PromptEffort,
  RouteDecision,
  Tier,
} from "./fastroute-types.ts";

export const LIGHT_MODEL = "anthropic/claude-haiku-4-5";
export const FAST_ROUTER_DEFAULTS: FastRouterSettings = {
  timeoutMs: 2_000,
  minConfidence: 0.7,
  maxChars: 600,
  lightModel: LIGHT_MODEL,
  lightTimeoutMs: 20_000,
  editEveryMs: 1_000,
  settle: true,
  settleQuietMs: 15_000,
  settleMaxMs: 120_000,
  settleCallQuietMs: 4_000,
  ackWaitMs: 4_000,
  warm: true,
  speakEarly: true,
  disabledChannelIds: [],
};

/** Defaults plus the config's knobs; a knob of the wrong type (null, a string, a negative time) is ignored. */
export function fastSettingsFrom(input: Partial<FastRouterSettings> | undefined): FastRouterSettings {
  const out: FastRouterSettings = { ...FAST_ROUTER_DEFAULTS, disabledChannelIds: [...FAST_ROUTER_DEFAULTS.disabledChannelIds] };
  for (const [k, def] of Object.entries(FAST_ROUTER_DEFAULTS) as [keyof FastRouterSettings, FastRouterSettings[keyof FastRouterSettings]][]) {
    const v = input?.[k];
    if (Array.isArray(def)) {
      if (Array.isArray(v)) Object.assign(out, { [k]: v.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean) });
      continue;
    }
    const ok = typeof def === "number" ? typeof v === "number" && Number.isFinite(v) && v >= 0 : typeof v === typeof def;
    if (ok) Object.assign(out, { [k]: v });
  }
  return out;
}

/** Fill the owner's routing object from the router's two answers (tier, input complete). */
export function decisionFor(tier: Tier, complete: boolean, by: RouteDecision["by"], confidence: number, ms: number, detail?: string): RouteDecision {
  const base = { by, confidence, ms, ...(detail ? { detail } : {}) };
  if (tier === "light") return { tier, model: "haiku", reasoning: "none", tools: false, delivery: "stream", wait_for_complete_input: !complete, ...base };
  // medium/heavy: today's path decides model and thinking (channel /models, /mode); only the label differs.
  return { tier, model: "opus", reasoning: tier === "heavy" ? "high" : "low", tools: true, delivery: "final_only", wait_for_complete_input: !complete, ...base };
}

/** Today's path, used whenever the router cannot be used. */
export function fallbackDecision(ms: number, detail: string, by: RouteDecision["by"] = "fallback"): RouteDecision {
  return decisionFor("heavy", true, by, 0, ms, detail);
}

/** null = may ask the router; otherwise the reason today's path runs without a router call. */
/** Discord message links and `⚓ item:` card tokens (src/main.ts responseRefs reads the same kinds). */
export const REF_RE = /discord(?:app)?\.com\/channels\/\d+\/\d+\/\d+|⚓\s*item:/i;

/**
 * Short answers that steer earlier work (a go-ahead, a yes/no, a correction, "continue"): the router sees only the
 * text, so "yes do it" would look like small talk. They always run today's path, where the session knows the proposal.
 */
export const STEER_RE =
  /^(?:y(?:es|ep|eah|up)?|no(?:pe)?|ok(?:ay)?|k|sure|go(?: ahead| for it| on)?|do it|ship it|continue|proceed|approved?|merge|deploy|push|retry|again|stop|wait|hold|cancel|lgtm|sounds good|let'?s (?:go|do it)|please do|right|correct|wrong|not that|instead)\b/i;

/** "ok thanks", "sure, makes sense", "right, cool 👍": an acknowledgement only, casual (a pending bot question is caught by botAsked). */
export const THANKS_RE =
  /^(?:ok(?:ay)?|k|sure|right|yes|yep|yeah|got it)[\s,.!-]*(?:thanks?(?: a lot| so much)?|thank you|thx|ty|cheers|makes sense|nice|great|cool|perfect|awesome|got it)[\s.!\p{Extended_Pictographic}\ufe0f]*$/iu;
/** A pick from offered options: "1", "2.", "b", "option b", "both", "the first one", "all of them". */
export const PICK_RE = /^(?:(?:option|choice|number|#)\s*)?(?:\d{1,2}|[a-e])[.)]?$|^(?:both|all|none|neither|either)(?: of (?:them|those))?(?: please)?[.!]?$|^(?:the )?(?:first|second|third|last|other) (?:one|option)\b/i;
/** Emoji-only messages (👍, 🚀 …) answer earlier work far more often than they chat. */
export const EMOJI_ONLY_RE = /^[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Emoji_Component}\u200d\ufe0f\s]+$/u;

/**
 * The newest bot message in the context asks the owner something (a line ending in "?" before the model tail):
 * the new message is probably the answer, so the agent that asked must get it.
 */
export function botAsked(context: ContextLine[]): boolean {
  // Only the newest line counts (the owner may have answered already), and never a light reply's own small talk
  // ("What's up?"): that would send the rest of a casual chat to the slow path.
  const last = context.at(-1);
  if (!last || last.who !== "OMP" || last.light || isLightMessageText(last.text)) return false;
  const lines = last.text.split("\n").map((l) => l.trim()).filter((l) => l && !/^- (?:🧠|⚓|🧩|⚡)/u.test(l));
  return lines.some((l) => /\?\**\)?$/.test(l));
}

const LVL = String.raw`(?:[\s-]+level)?[\s-]+(?:thinking|reasoning|effort)\b`;
const EFFORT_RES: [PromptEffort, RegExp][] = [
  ["max", new RegExp(String.raw`\b(?:max(?:imum)?|highest)${LVL}|\bultra-?think\b`, "i")],
  ["xhigh", new RegExp(String.raw`\b(?:x-?high|extra[\s-]+high)${LVL}|\b(?:at|use|in|on)\s+x-?high\b`, "i")],
  ["high", new RegExp(String.raw`\bhigh${LVL}|\bthink(?:\s+really)?\s+hard\b(?=\s*(?:[.,;:!?]|about\b|on\b|$))`, "i")],
  ["low", new RegExp(String.raw`\blow${LVL}`, "i")],
];
/**
 * Card discord-prompt-effort-keyword (owner 2026-11-19: "use max level thinking" still ran at low effort):
 * the reasoning level the prompt asks for, or null. That turn skips the router and runs at this effort
 * (one turn only; a /mode pin stays). Code blocks and inline code are ignored.
 */
export function promptEffort(text: string): PromptEffort | null {
  const t = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
  for (const [e, re] of EFFORT_RES) if (re.test(t)) return e;
  return null;
}

/** CLI args without any `--thinking <level>` or `--thinking=<level>` flag. */
export function withoutThinking(args: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === "--thinking") {
      if (k + 1 < args.length && !args[k + 1]!.startsWith("-")) k++;
      continue;
    }
    if (a.startsWith("--thinking=")) continue;
    out.push(a);
  }
  return out;
}

/** Extract the last `--thinking <level>` / `--thinking=<level>` value from CLI args, or undefined. */
export function extractThinkingFlag(args: readonly string[]): string | undefined {
  let found: string | undefined;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === "--thinking" && typeof args[k + 1] === "string" && args[k + 1] && !args[k + 1]!.startsWith("-")) {
      found = args[++k];
    } else if (a.startsWith("--thinking=") && a.length > "--thinking=".length) {
      found = a.slice("--thinking=".length);
    }
  }
  return found;
}

/**
 * Resolve `--thinking` CLI args for a turn (cards discord-prompt-effort-keyword, trading-alerts-high-thinking):
 * - Isolated models (Venice/Qwen) keep `base` unchanged.
 * - An explicit prompt-asked effort (`asked`, e.g. "use max level thinking") overrides for this turn only.
 * - Otherwise a non-auto channel-pinned thinking level (`pinned`, e.g. `#trading-alerts` -> `"high"`) strictly pins
 *   thinking for that channel (even if a shared stack session has `/mode` effort set to `low`/`auto`).
 * - An explicit `pinned: "auto"` opts out of built-in pinning and lets `/mode` or auto apply.
 * - Because `omp --continue` persists a turn's `--thinking` in the session file, any subsequent turn on the same
 *   session key without `asked`, non-auto `pinned`, or a `/mode` effort resets back to `--thinking auto`.
 */
export function resolveEffortArgs(o: {
  base: string[];
  asked: string | null;
  askedReason?: string;
  pinned?: string | null;
  isolated: boolean;
  hadTurnOverride: boolean;
}): { args: string[]; nextTurnOverride: boolean; reason?: string } {
  if (o.isolated) return { args: o.base, nextTurnOverride: o.hadTurnOverride };
  if (o.asked) {
    return {
      args: withoutThinking(o.base).concat("--thinking", o.asked),
      nextTurnOverride: true,
      reason: o.askedReason ?? "asked in prompt",
    };
  }
  if (o.pinned && o.pinned !== "auto") {
    return {
      args: withoutThinking(o.base).concat("--thinking", o.pinned),
      nextTurnOverride: true,
      reason: "channel pinned thinking",
    };
  }
  const baseThinking = extractThinkingFlag(o.base);
  if (baseThinking) {
    return { args: o.base, nextTurnOverride: false };
  }
  if (o.hadTurnOverride || o.pinned === "auto") {
    return {
      args: [...o.base, "--thinking", "auto"],
      nextTurnOverride: false,
      reason: o.hadTurnOverride ? "reset after an overridden turn" : "channel auto thinking",
    };
  }
  return { args: o.base, nextTurnOverride: false };
}

export function routerSkipReason(i: EligibilityInput, maxChars = FAST_ROUTER_DEFAULTS.maxChars): string | null {
  const t = i.text.trim();
  if (!t) return "no text";
  if (i.fastChatDisabled) return "fast-chat disabled for channel";
  if (i.automatic) return "automatic turn";
  if (i.attachments > 0) return "attachments";
  if (i.chosenModel) return "channel model chosen by the owner";
  if (promptEffort(t)) return `effort ${promptEffort(t)} asked in prompt`;
  if (i.pinned) return "/mode or pinned session";
  if (i.refs) return "reply, message link or card token";
  if (t.length > maxChars) return `long message (${t.length} chars)`;
  if (/```/.test(t)) return "code block";
  if (t.length <= 80 && !THANKS_RE.test(t) && (STEER_RE.test(t) || PICK_RE.test(t) || EMOJI_ONLY_RE.test(t))) return "answer or go-ahead to earlier work";
  return null;
}

/**
 * A transcript that ends mid-thought: a trailing comma, dash or ellipsis, or a last word that cannot end a sentence
 * ("so I was thinking about the."; Whisper often adds the full stop). Only a question mark makes it complete.
 * Words that often end a whole sentence ("that", "then", "so", "my": "Thanks for that.", "I think so.") are not in it.
 */
export const UNFINISHED_RE =
  /(?:\.\.\.|…|[,;:\-–—])\s*$|\b(?:and|or|but|because|the|a|an|to|of|for|with|about|if|your|um|uh|uhm|er)\.?\s*$/i;

/**
 * Card jev-voice-warm-front: why a call's voice front must NOT speak before the router answers (null = it may say
 * its first sentence; the router can still veto the rest). fastTurn asks only after its own checks passed (skip
 * reasons, a split sentence's rest, a joined hold, the place's gate): here the transcript looks cut off, or the bot's
 * last message asked something (the answer is for the agent that asked).
 */
export function speakEarlyBlock(text: string, context: ContextLine[]): string | null {
  if (UNFINISHED_RE.test(text.trim())) return "transcript looks unfinished";
  return botAsked(context) ? "the bot asked a question" : null;
}

const ROUTER_TASK =
  "Route one owner message in a Discord chat with an AI coding agent. Only decide how much work the reply needs; never answer it.";

/** Decisions-API body (same shape as src/router.ts jevJudge; the Claude shim in src/claudejudge.ts reads it too). */
export function routerBody(text: string, model = "~typesafe/jev-latest"): Record<string, unknown> {
  return {
    model,
    state: { task: ROUTER_TASK, message: redact(text).text.slice(0, 1500) },
    questions: {
      tier: {
        type: "choice",
        criteria: {
          light:
            "Casual chat that does not answer or steer earlier work: a greeting, thanks, small talk, an opinion, or a general-knowledge question that a short answer from memory covers. Needs no lookup, no files, no tools, no live status.",
          medium:
            "A quick check that needs a tool or a lookup: status of a job, card, service, file, email, calendar, account or web page; a small one-step action.",
          heavy:
            "Real work: coding, debugging, research, a multi-step task, a decision with consequences, trading, anything that changes files, systems or accounts. Also any approval, go-ahead, yes/no answer to a proposal, correction or 'continue' for earlier work.",
        },
        instructions: {
          goal: "Pick the cheapest tier that still gives a correct answer.",
          rules: ["If the message refers to earlier work, a job, a card or 'it'/'that' that needs a lookup, pick medium or heavy.", "If unsure between two tiers, pick the higher one."],
        },
      },
      input: {
        type: "choice",
        criteria: {
          complete: "The message reads as a finished request or remark.",
          incomplete: "The message is clearly the start of a longer prompt that is still being written: it ends mid-sentence, ends with a colon, or says more is coming.",
        },
        instructions: { goal: "Decide whether the owner is done writing.", rules: ["If unsure, pick complete."] },
      },
    },
  };
}

type Answer = { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> };

function pick(a: Answer | undefined): { choice: string; confidence: number } | null {
  const choice = typeof a?.choice === "string" ? a.choice : null;
  if (!choice) return null;
  const p = a?.probabilities?.[choice];
  return { choice, confidence: typeof a?.confidence === "number" ? a.confidence : typeof p === "number" ? p : 0 };
}

/** Router JSON → decision; null when the tier is missing or unknown. */
export function parseRoute(j: unknown, minConfidence: number, ms: number): RouteDecision | null {
  const answers = (j as { answers?: { tier?: Answer; input?: Answer } } | null)?.answers;
  const tier = pick(answers?.tier);
  if (!tier || !["light", "medium", "heavy"].includes(tier.choice)) return null;
  const input = pick(answers?.input);
  // Only a confident "incomplete" holds the run; a wrong hold costs the owner up to settleQuietMs.
  const complete = !(input?.choice === "incomplete" && input.confidence >= minConfidence);
  // A light pick below the bar is not light: today's path answers it (the safe side).
  if (tier.choice === "light" && tier.confidence < minConfidence) return decisionFor("medium", complete, "jev", tier.confidence, ms, `light below ${minConfidence}`);
  return decisionFor(tier.choice as Tier, complete, "jev", tier.confidence, ms);
}

export interface RouterOpts {
  fetchFn: typeof fetch;
  keyFn: () => Promise<string>;
  endpoint?: string;
  model?: string;
  timeoutMs?: number;
  minConfidence?: number;
}

/** One router decision. Never throws and never takes longer than timeoutMs: every failure = today's path. */
export async function decideRoute(text: string, o: RouterOpts): Promise<RouteDecision> {
  const t0 = Date.now();
  const timeoutMs = o.timeoutMs ?? FAST_ROUTER_DEFAULTS.timeoutMs;
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = Promise.withResolvers<"late">();
  timer = setTimeout(() => (ctl.abort(), late.resolve("late")), timeoutMs);
  const work = (async (): Promise<RouteDecision> => {
    const key = await o.keyFn().catch(() => "");
    const res = await o.fetchFn(o.endpoint ?? "https://openrouter.ai/api/alpha/decisions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(routerBody(text, o.model)),
      signal: ctl.signal,
    });
    if (!res.ok) return fallbackDecision(Date.now() - t0, `router HTTP ${res.status}`);
    const d = parseRoute(await res.json(), o.minConfidence ?? FAST_ROUTER_DEFAULTS.minConfidence, Date.now() - t0);
    return d ?? fallbackDecision(Date.now() - t0, "router answer without a tier");
  })().catch((e) => fallbackDecision(Date.now() - t0, `router error ${(e as Error).message.slice(0, 80)}`));
  const r = await Promise.race([work, late.promise]);
  clearTimeout(timer);
  return r === "late" ? fallbackDecision(Date.now() - t0, `router slower than ${timeoutMs} ms`) : r;
}

// ---------------------------------------------------------------- light run

/** The light model hands the message back with exactly this text. */
export const ESCALATE = "<<HEAVY>>";

export const LIGHT_SYSTEM = [
  "You are OMP, Jeff's assistant in Discord, answering on the fast chat path. You have no tools, no files and no live data.",
  "Reply briefly in simple English: short sentences, at most a few lines or 3-5 bullets. Emojis only next to text.",
  "Never invent facts about Jeff's machines, jobs, cards, files, accounts, messages or anything you would need to look up.",
  `If the message approves, answers, corrects or continues earlier work (yes, go ahead, do it, merge, continue, not that), reply with exactly <<HEAVY>>: the agent that did the work must act on it. Thanks, praise and reactions to finished work are casual: answer those yourself.`,
  `If a correct answer needs any lookup, tool, command, file, code change, current status, live data, or a long answer, reply with exactly ${ESCALATE} and nothing else; the full agent then takes over.`,
].join("\n");

/**
 * Real-time voice (owner 2026-11-10 20:50: "instant contextual spoken answer, not 'One moment' + hold music; heavy
 * agent continues in background"). The voice front always says something at once: the answer, or (with the marker)
 * one sentence saying what the agent now does.
 */
export const CALL_SYSTEM = [
  "You are OMP, Jeff's assistant, talking with him in a live voice call. Your words are spoken aloud at once.",
  "You have no tools, no files and no live data. Never invent facts about Jeff's machines, jobs, cards, files, accounts or messages.",
  "If you can answer correctly from memory and the recent conversation, answer in 1-3 short spoken sentences: no lists, links, code, tables or emojis.",
  "Otherwise (it needs a lookup, a tool, current status, real work, or it approves, corrects or continues earlier work) reply with exactly <<HEAVY>> followed by ONE short spoken sentence that says, in context, what the agent will now do, for example: <<HEAVY>> Okay, I'll check the bot's CI and tell you when I know.",
  "Never say the work is done or give results you have not seen.",
].join("\n");

/** Said when the voice front has no sentence of its own (router said heavy but the light model answered, or it was slow). */
export const DEFAULT_ACK = "Okay, I'm on it. I'll tell you when it's done.";

/**
 * Speak while the text streams: whole sentences come out as soon as they end (".", "!", "?" or "…" before a space,
 * or a line break), so the first sentence is spoken while the model writes the next. No break after an abbreviation
 * ("e.g.", "U.S.", "Dr."), a list number at a line start ("1. "), or inside a code block (it stays one piece, which
 * speakable() then drops).
 */
export class SentenceChunker {
  #done = 0;
  /** `text` = the whole text so far; returns the sentences completed since the last call. */
  push(text: string): string[] {
    const out: string[] = [];
    const fences = fenceRanges(text);
    const re = /[.!?…]+["')\]]*\s+|\n+/g;
    re.lastIndex = this.#done;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const inFence = fences.find(([a, b]) => m!.index >= a && m!.index < b);
      if (inFence) {
        if (inFence[1] === Infinity) break; // an unclosed code block: wait for its end
        re.lastIndex = inFence[1];
        continue;
      }
      if (m[0].startsWith(".") && noBreakBefore(text, m.index)) continue;
      const end = m.index + m[0].length;
      const s = text.slice(this.#done, end).trim();
      this.#done = end;
      if (s) out.push(s);
    }
    return out;
  }
  /** The rest after the last sentence end: call once at the end with the same (untrimmed) text that was pushed. */
  flush(text: string): string {
    const rest = text.slice(this.#done).trim();
    this.#done = text.length;
    return rest;
  }
}

/** ``` code blocks as [start, end) ranges; an unclosed one ends at Infinity. */
function fenceRanges(text: string): [number, number][] {
  const out: [number, number][] = [];
  const re = /```/g;
  let open = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (open < 0) open = m.index;
    else {
      out.push([open, m.index + 3]);
      open = -1;
    }
  }
  if (open >= 0) out.push([open, Infinity]);
  return out;
}

const ABBREV_RE = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|Mr|Mrs|Ms|Dr|St|Jr|Sr|Inc|Ltd|(?:[A-Za-z]\.)+[A-Za-z]|[A-Z])$/;

/** A "." at `i` that ends an abbreviation or a list number at a line start, not a sentence. */
function noBreakBefore(text: string, i: number): boolean {
  const before = text.slice(Math.max(0, i - 12), i);
  if (ABBREV_RE.test(before)) return true;
  const lineStart = text.lastIndexOf("\n", i - 1) + 1;
  return /^\s*\d{1,2}$/.test(text.slice(lineStart, i));
}

/** Recent channel messages (oldest first) + the new message. Context lines are capped so the prompt stays small. */
export function lightPrompt(text: string, context: ContextLine[], maxLine = 500, maxTotal = 5000, now?: Date): string {
  const lines: string[] = [];
  let total = 0;
  for (const c of [...context].reverse()) {
    const t = c.text.replace(/\s+/g, " ").trim();
    if (!t) continue;
    const line = `[${c.who}] ${t.length > maxLine ? `${t.slice(0, maxLine)}…` : t}`;
    if (total + line.length > maxTotal) break;
    lines.unshift(line);
    total += line.length;
  }
  const ctx = lines.length ? `Recent messages in this Discord channel (context only, oldest first):\n${lines.join("\n")}\n\n` : "";
  // Owner live test 2026-11-11: "what's today's date?" is a light question; the light run has no tools, so it gets the clock.
  const clock = now ? `Now: ${nowLine(now)}\n\n` : "";
  return `${clock}${ctx}Jeff's new message:\n${text.trim()}`;
}

/** "Wednesday, November 11, 2026, 2:33 PM EST" in the rig's time zone. */
export function nowLine(now: Date, timeZone?: string): string {
  return now.toLocaleString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", ...(timeZone ? { timeZone } : {}) });
}

/** Empty MCP config and overlay the light run uses; written once under `dir`. */
export interface LightPaths {
  emptyMcp: string;
  overlay: string;
  work: string;
}
export function lightFiles(dir: string): LightPaths {
  const emptyMcp = join(dir, "empty-mcp.json");
  const overlay = join(dir, "light-overlay.yml");
  const work = join(dir, "work");
  mkdirSync(work, { recursive: true, mode: 0o700 });
  if (!existsSync(emptyMcp)) writeFileSync(emptyMcp, '{"mcpServers":{}}\n', { mode: 0o600 });
  if (!existsSync(overlay)) writeFileSync(overlay, 'defaultThinkingLevel: "off"\nadvisor:\n  enabled: false\n', { mode: 0o600 });
  return { emptyMcp, overlay, work };
}

/** The light flags both modes share: no session, nothing discovered, no tools, no thinking. */
export function lightFlags(o: { model: string; overlay?: string; system?: string }): string[] {
  return [
    "--no-session", "--model", o.model, "--thinking", "off", "--no-tools",
    "--no-skills", "--no-rules", "--no-context-files", "--no-extensions", "--no-lsp", "--no-title",
    ...(o.overlay ? ["--config", o.overlay] : []),
    "--system-prompt", o.system ?? LIGHT_SYSTEM,
  ];
}

/** omp arguments for one light reply: print mode, JSON events, no session, nothing discovered, no tools. */
export function lightArgs(o: { model: string; prompt: string; overlay?: string; system?: string }): string[] {
  return ["-p", "--mode", "json", ...lightFlags(o), o.prompt];
}

/** The same light omp as a resident RPC process (card jev-voice-warm-front): prompts come over stdin, one at a time. */
export function warmLightArgs(o: { model: string; overlay?: string; system?: string }): string[] {
  return ["--mode", "rpc", "--no-ui", ...lightFlags(o)];
}

/** bwrap wrapper: the whole host as it is, except ~/.omp/agent/mcp.json reads as an empty server list. */
export function lightCommand(o: { ompBin: string; args: string[]; emptyMcp: string; home?: string; exists?: (p: string) => boolean }): string[] {
  const mcp = join(o.home ?? homedir(), ".omp", "agent", "mcp.json");
  // No mcp.json = no MCP server to hide; binding onto a missing path would create it on the real disk (--dev-bind /).
  const hide = (o.exists ?? existsSync)(mcp) ? ["--ro-bind", o.emptyMcp, mcp] : [];
  return ["bwrap", "--dev-bind", "/", "/", ...hide, "--die-with-parent", "--", o.ompBin, ...o.args];
}

export interface LightResult {
  ok: boolean;
  text: string;
  /** The light model (or the tool guard) handed the message back to today's path. */
  escalate: boolean;
  error?: string;
  /** ms from spawn to the first text delta. */
  firstTextMs?: number;
  durationMs: number;
  /** provider/model that answered (from omp's message events). */
  model?: string;
  /** Why an ok run still hands back. */
  detail?: string;
  /** Voice front only: the spoken sentence after the marker ("Okay, I'll check the CI and tell you"). */
  ack?: string;
  /** Served by a resident warm process (src/warmlight.ts), not a new omp. */
  warm?: boolean;
}

/** "I can't check that from here": the light model had no way to answer; the full agent must. */
export const REFUSAL_RE =
  /\b(?:can(?:'|’)?t|cannot|unable to|don(?:'|’)?t have (?:a way to|the ability to)?)\s*(?:check|access|see|look|verify|browse|run|read|open|tell what)\b|\bno (?:live|tool|real-time|current) (?:access|data|tools)\b|\bdon(?:'|’)?t have (?:live|real-time|tool|any) (?:access|data|tools)\b/i;

/** Could `text` still turn into the escalation marker? Hold the stream while it can. */
export function maybeEscalation(text: string): boolean {
  const t = text.trimStart();
  return ESCALATE.startsWith(t) || t.startsWith(ESCALATE);
}

/** The streamable part of `text`: without a trailing start of the marker ("Sure <<HEA" shows "Sure "). */
export function visibleText(text: string): string {
  for (let i = Math.max(0, text.length - ESCALATE.length + 1); i < text.length; i++) {
    if (text[i] === "<" && ESCALATE.startsWith(text.slice(i))) return text.slice(0, i);
  }
  return text;
}

/** Text blocks of an assistant message's content array. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.map((c) => (c && typeof c === "object" && "type" in c && c.type === "text" && "text" in c && typeof c.text === "string" ? c.text : "")).join("");
}

/**
 * One light reply's omp events (print-mode JSON lines or one RPC prompt: the same event shapes) turned into a
 * LightResult. `stop` ends the run early: a tool call (should never happen: no tools are sent), or the marker on a
 * typed reply. `onText` gets the whole text so far after each delta, never while it may still be the marker.
 */
export class LightReader {
  text = "";
  final = "";
  error = "";
  model: string | undefined;
  firstTextMs: number | undefined;
  guard = false;
  handBack = false;
  constructor(private readonly o: { t0: number; stop: () => void; onText?: (text: string) => void; keepAfterMarker?: boolean }) {}

  event(ev: Record<string, unknown>): void {
    if (ev.type === "tool_execution_start") {
      this.guard = true;
      this.o.stop();
      return;
    }
    const msg = ev.message as Record<string, unknown> | undefined;
    if (msg?.role === "assistant" && typeof msg.model === "string") this.model = `${String(msg.provider ?? "anthropic")}/${msg.model}`;
    if (ev.type === "message_update") {
      const a = ev.assistantMessageEvent;
      if (a && typeof a === "object" && "type" in a && a.type === "text_delta" && "delta" in a && typeof a.delta === "string") {
        this.firstTextMs ??= Date.now() - this.o.t0;
        this.text += a.delta;
        if (this.text.includes(ESCALATE)) {
          // A marker: nothing more is shown. Text: stop now (the streamed part is deleted by the caller).
          // Voice front: read on, the rest is the spoken acknowledgement. handBack is set first: a warm run's stop
          // reads the result at once.
          const first = !this.handBack;
          this.handBack = true;
          if (first && !this.o.keepAfterMarker) this.o.stop();
        } else if (!maybeEscalation(this.text)) {
          const shown = visibleText(this.text);
          if (shown.trim()) this.o.onText?.(shown);
        }
      }
    }
    if (ev.type === "message_end" && msg?.role === "assistant") {
      const t = textOf(msg.content);
      if (t) this.final = t;
      if (typeof msg.errorMessage === "string" && msg.errorMessage) this.error = msg.errorMessage.slice(0, 300);
    }
  }

  /** `failed`: the transport's own failure (omp exited non-zero, the warm process died), if any. */
  result(o: { aborted: boolean; timedOut: boolean; failed?: string }): LightResult {
    const out = (this.final || this.text).trim();
    const durationMs = Date.now() - this.o.t0;
    const base = { durationMs, ...(this.firstTextMs !== undefined ? { firstTextMs: this.firstTextMs } : {}), ...(this.model ? { model: this.model } : {}) };
    if (o.aborted) return { ok: false, text: out, escalate: false, error: "aborted", ...base };
    if (this.guard) return { ok: false, text: out, escalate: true, error: "tool call on the light path", ...base };
    if (this.handBack || out.includes(ESCALATE)) {
      const ack = out.slice(out.indexOf(ESCALATE) + ESCALATE.length).replace(/\s+/g, " ").trim().slice(0, 300);
      return { ok: true, text: "", escalate: true, ...(this.o.keepAfterMarker && ack ? { ack } : {}), ...base };
    }
    if (REFUSAL_RE.test(out)) return { ok: true, text: "", escalate: true, detail: "light model could not answer", ...base };
    if (o.timedOut) return { ok: false, text: out, escalate: false, error: "light run timed out", ...base };
    if (this.error || o.failed || !out) return { ok: false, text: out, escalate: false, error: this.error || o.failed || "no answer", ...base };
    return { ok: true, text: out, escalate: false, ...base };
  }
}

type Spawner = (cmd: string[], cwd: string) => ChildProcess;
const defaultSpawner: Spawner = (cmd, cwd) => spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });

/** Run one light reply in its own `omp -p` process (today's cold path; LightReader has the event rules). */
export async function runLight(o: {
  cmd: string[];
  cwd: string;
  onText?: (text: string) => void;
  timeoutMs?: number;
  spawnFn?: Spawner;
  /** Stop the run (a started voice front whose answer is no longer needed). */
  signal?: AbortSignal;
  /** Voice front: after the marker, keep reading; the rest is the spoken acknowledgement (`ack`). */
  keepAfterMarker?: boolean;
}): Promise<LightResult> {
  const t0 = Date.now();
  const child = (o.spawnFn ?? defaultSpawner)(o.cmd, o.cwd);
  let spawnError = "";
  let timedOut = false;
  const kill = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    // A grandchild outside the process group could keep stdout/stderr open: end the reads anyway ('close' waits for both).
    setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 2_000).unref();
  };
  const reader = new LightReader({ t0, stop: kill, ...(o.onText ? { onText: o.onText } : {}), ...(o.keepAfterMarker ? { keepAfterMarker: true } : {}) });
  const timer = setTimeout(() => ((timedOut = true), kill()), o.timeoutMs ?? FAST_ROUTER_DEFAULTS.lightTimeoutMs);
  let aborted = false;
  const onAbort = () => ((aborted = true), kill());
  if (o.signal?.aborted) onAbort();
  else o.signal?.addEventListener("abort", onAbort, { once: true });
  let stderr = "";
  child.stderr?.on("data", (b: Buffer) => (stderr = (stderr + String(b)).slice(-600)));
  const exited = Promise.withResolvers<number | null>();
  child.on("close", (code) => exited.resolve(code));
  // 'close' also waits for pipes a stray grandchild may hold; the process itself has exited, so stop waiting soon.
  child.on("exit", (code) => setTimeout(() => exited.resolve(code), 1_000).unref());
  // bwrap or omp missing: no 'close' is promised after a spawn error; end the run as a failure.
  child.on("error", (e) => ((spawnError ||= `spawn failed: ${e.message}`.slice(0, 300)), exited.resolve(null)));
  const dec = new TextDecoder();
  let buf = "";
  try {
    for await (const chunk of child.stdout as AsyncIterable<Uint8Array | string>) {
      buf += typeof chunk === "string" ? chunk : dec.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        let ev: unknown;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev && typeof ev === "object") reader.event(ev as Record<string, unknown>);
      }
    }
  } catch (e) {
    spawnError ||= `output stream: ${(e as Error).message}`.slice(0, 300); // spawn failure closes stdout early, or onText threw
    kill();
  }
  // stdout ended: the process exits now; a process that does not is killed after a short grace.
  const grace = setTimeout(kill, 2_000);
  const code = await exited.promise;
  clearTimeout(grace);
  clearTimeout(timer);
  o.signal?.removeEventListener("abort", onAbort);
  const failed = spawnError || (code !== 0 ? `omp exited ${code}: ${stderr.trim().slice(-200)}` : undefined);
  return reader.result({ aborted, timedOut, ...(failed ? { failed } : {}) });
}

// ---------------------------------------------------------------- streaming into Discord

/**
 * One Discord message that follows a growing text: the first text posts at once, later text edits it at most once
 * per `everyMs` (Discord allows 5 edits per 5 s per channel), never two calls at the same time, and `finish` waits
 * for the last edit. `render` turns the raw text into what Discord shows (redaction, 2000-char cut).
 */
export class StreamEditor<M> {
  #msg: M | undefined;
  #shown = "";
  #latest = "";
  #last = 0;
  #busy: Promise<void> | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #failed = false;
  constructor(
    private o: {
      post: (content: string) => Promise<M>;
      edit: (m: M, content: string) => Promise<unknown>;
      render: (text: string) => string;
      everyMs?: number;
      now?: () => number;
    },
  ) {}
  get message(): M | undefined {
    return this.#msg;
  }
  /** Discord calls made so far (post + edits), for tests and logs. */
  calls = 0;
  update(text: string): void {
    this.#latest = text;
    if (this.#busy || this.#timer || this.#failed) return;
    const now = (this.o.now ?? Date.now)();
    const wait = this.#msg === undefined ? 0 : Math.max(0, this.#last + (this.o.everyMs ?? 1000) - now);
    if (wait === 0) this.#flush();
    else this.#timer = setTimeout(() => ((this.#timer = null), this.#flush()), wait);
  }
  #flush(): void {
    const content = this.o.render(this.#latest);
    if (!content.trim() || content === this.#shown) return;
    this.#last = (this.o.now ?? Date.now)();
    this.calls++;
    const first = this.#msg === undefined;
    this.#busy = (first ? this.o.post(content).then((m) => void (this.#msg = m)) : this.o.edit(this.#msg as M, content).then(() => {}))
      .then(() => void (this.#shown = content))
      .catch(() => {
        if (first) this.#failed = true; // a failed later edit never undoes stop()
      })
      .finally(() => {
        this.#busy = null;
        // Text that arrived during the call goes out on the next slot.
        if (this.o.render(this.#latest) !== this.#shown && !this.#failed) this.update(this.#latest);
      });
  }
  /** Wait for pending calls; returns the message (undefined when nothing was posted). */
  async finish(): Promise<M | undefined> {
    clearTimeout(this.#timer ?? undefined);
    this.#timer = null;
    while (this.#busy) await this.#busy;
    clearTimeout(this.#timer ?? undefined);
    this.#timer = null;
    return this.#msg;
  }
  /** Stop scheduling (the caller writes the final content itself). */
  stop(): void {
    clearTimeout(this.#timer ?? undefined);
    this.#timer = null;
    this.#failed = true;
  }
}

/** What Discord shows while the text streams: redacted (same as every answer), first 2000-char part. */
export function lightRender(text: string): string {
  return prepareOutbound(stripTokens(hideDiagrams(text))).messages[0]?.content ?? "";
}

/** Card trading-alerts-high-thinking: makes quick-chat replies unmistakably distinct from the main session. */
export const LIGHT_CHAT_TAG = "⚡ quick-chat (no tools; separate from main session)";

/** Model tail label for fast-chat replies (shared by lightFinal and the sendText fallback). */
export function lightModelLabel(model: string): string {
  return `${model}\n- ${LIGHT_CHAT_TAG}`;
}

/** Anchored match for the quick-chat footer under `- 🧠 <model>` (avoids matching prose discussing the tag). */
const LIGHT_TAIL_RE = /(?:^|\n)- 🧠 [^\n]+\n- ⚡ quick-chat \(no tools; separate from main session\)(?:\n- ⚓ [^\n]+)?\s*$/u;

/** True when a Discord message carries the quick-chat footer (survives bot restarts when lightIds is empty). */
export function isLightMessageText(text: string): boolean {
  return LIGHT_TAIL_RE.test(text);
}

/**
 * The final content for the streamed message, with the quick-chat model tail; null when the answer needs the full
 * sender (more than one message, a file, a paste block, an ask menu, a table or a chart) and goes out through sendText.
 */
export function lightFinal(text: string, model: string): string | null {
  const ask = extractAsk(text);
  if (ask.questions || ask.error || findTables(text).length || /```(chart|mermaid|flow)\b/.test(text) || findCharts(text).length) return null;
  const out = prepareOutbound(stripTokens(text));
  const m = out.messages[0];
  if (out.messages.length !== 1 || !m || m.file || m.paste) return null;
  const tail = attachTail(m.content, buildTail(lightModelLabel(model)));
  return tail.followup ? null : tail.content;
}

// ---------------------------------------------------------------- wait_for_complete_input

/**
 * Owner plan step 3: "wait until the full payload is in before starting". A message the router reads as unfinished
 * holds its run; more owner messages in the same place join it until `quietMs` pass without one (max `maxMs`).
 */
export class Settle<R = unknown> {
  #held = new Map<string, { parts: string[]; refs: R[]; bump: () => void; done: () => void }>();
  pending(key: string): boolean {
    return this.#held.has(key);
  }
  /** Held prompts now (restart-when-idle waits for them, via /health `finishing`). */
  get size(): number {
    return this.#held.size;
  }
  /** Add `text` (and its message `ref`) to a held run of `key`; false when nothing is held there. */
  absorb(key: string, text: string, ref?: R): boolean {
    const h = this.#held.get(key);
    if (!h) return false;
    h.parts.push(text);
    if (ref !== undefined) h.refs.push(ref);
    h.bump();
    return true;
  }
  /** End a hold now (a message that cannot join must not overtake the held text). */
  flush(key: string): void {
    this.#held.get(key)?.done();
  }
  /** Resolves with all parts joined (and the refs of the joined messages) once the owner stops adding to `key`. */
  hold(key: string, text: string, quietMs: number, maxMs: number): Promise<{ text: string; refs: R[] }> {
    const parts = [text];
    const refs: R[] = [];
    const { promise, resolve } = Promise.withResolvers<{ text: string; refs: R[] }>();
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      if (this.#held.get(key)?.parts === parts) this.#held.delete(key);
      resolve({ text: parts.join("\n\n"), refs });
    };
    const cap = setTimeout(done, maxMs);
    const bump = () => {
      clearTimeout(quiet);
      quiet = setTimeout(done, quietMs);
    };
    this.#held.set(key, { parts, refs, bump, done });
    bump();
    return promise;
  }
}

/**
 * Message order per place (review M1): the router call and a light run take seconds, so a later message of the same
 * key that skips the router must not reach the queue first. Each message enters the gate at once (FIFO per key) and
 * leaves it when it was enqueued or answered. `safetyMs` frees a gate whose holder never left (an exception).
 */
export class KeyGate {
  #tail = new Map<string, Promise<void>>();
  #open = 0;
  #perKey = new Map<string, number>();
  /** Messages of `key` inside the gate (the caller's own included). */
  count(key: string): number {
    return this.#perKey.get(key) ?? 0;
  }
  /** Messages inside the gate now (waiting or working); restart-when-idle waits for them. */
  get size(): number {
    return this.#open;
  }
  enter(key: string, safetyMs: number): { ready: Promise<void>; release: () => void } {
    const prev = this.#tail.get(key) ?? Promise.resolve();
    const mine = Promise.withResolvers<void>();
    this.#tail.set(key, mine.promise);
    this.#open++;
    this.#perKey.set(key, this.count(key) + 1);
    let released = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The safety time runs from this message's turn, not from its arrival (it may wait behind other messages).
    void prev.then(() => {
      if (!released) timer = setTimeout(() => release(), safetyMs);
    });
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      this.#open--;
      const n = this.count(key) - 1;
      if (n > 0) this.#perKey.set(key, n);
      else this.#perKey.delete(key);
      if (this.#tail.get(key) === mine.promise) this.#tail.delete(key);
      mine.resolve();
    };
    return { ready: prev, release };
  }
}

/** A credential getter that asks once per `ttlMs` (review m9: `omp token` costs ~190 ms per call). */
export function cachedKey(fn: () => Promise<string>, ttlMs = 10 * 60_000, now: () => number = Date.now): () => Promise<string> {
  let cached: { v: Promise<string>; at: number } | null = null;
  return () => {
    if (!cached || now() - cached.at > ttlMs) {
      const v = fn();
      cached = { v, at: now() };
      v.catch(() => (cached = null));
    }
    return cached.v;
  };
}

// ---------------------------------------------------------------- light chat → next heavy turn

/** Light exchanges since the last heavy turn of a session, so the agent knows what was said on the fast path. */
export class LightLog {
  #log = new Map<string, { user: string; reply: string; model?: string }[]>();
  constructor(
    private max = 6,
    private maxKeys = 500,
  ) {}
  add(key: string, user: string, reply: string, model?: string): void {
    const l = this.#log.get(key) ?? [];
    l.push({ user: user.slice(0, 300), reply: reply.slice(0, 500), ...(model ? { model } : {}) });
    this.#log.delete(key); // re-insert: Map order = least recently used first
    this.#log.set(key, l.slice(-this.max));
    // Places that never get an agent turn (one-message threads) must not grow the map forever.
    while (this.#log.size > this.maxKeys) this.#log.delete(this.#log.keys().next().value!);
  }
  /** The note for the next heavy prompt (and forget it); "" when there was no light chat. */
  take(key: string): string {
    const l = this.#log.get(key);
    this.#log.delete(key);
    if (!l?.length) return "";
    const rows = l
      .map((e) => `- Jeff: ${e.user.replace(/\s+/g, " ")}\n  Quick-chat reply (${e.model ?? "light model"}, no tools): ${e.reply.replace(/\s+/g, " ")}`)
      .join("\n");
    return `[Quick-chat exchange since your last turn — answered by a separate fast-chat model without tools, NOT by this session (context only):\n${rows}]\n\n`;
  }
}
