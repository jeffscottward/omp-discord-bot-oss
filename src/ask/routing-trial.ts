/**
 * Card ask-routing-fewer-dev-questions (owner 2026-12-29,
 * https://discord.com/channels/1450000000033554432/1450000000054525952/1450000001753219072: "All 3, record-only for 3 days first").
 *
 * RECORD ONLY. src/main.ts autoDecide() routes each question as before and then hands it to this file, which writes down what
 * three new rules would do. No caller reads the result, so nothing here can move a question.
 *
 *   one-word-security  One word such as "login" is no security question. An access step beside it still is.
 *   chief-answers-dev  Chief answers a developer question. The owner gets business, money, access and hands-on steps.
 *   harness-scope      "Agent behavior" is about rules and prompts, not about a bug fix in a tool.
 *
 * How: a question can leave a hard gate only when a new rule covers every gate word in it, in its options and in the message.
 * Then the live classifySet() reads the text without these words. In doubt a question stays with the owner.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { TurboLogHub } from "../core/turbo-log.ts";
import { type AskQuestion, isOtherOption } from "./ask.ts";
import { classifySet, GATE_WORDS, gateOf, type SetContext, type SetVerdict } from "./decider.ts";
import { proseTail, questionKey } from "./decider-format.ts";
import { stripNonAgentHarness } from "./decider-gates.ts";

export const TRIAL_CHANGES = ["one-word-security", "chief-answers-dev", "harness-scope"] as const;
export type TrialChange = (typeof TRIAL_CHANGES)[number];
export const TRIAL_MS = 3 * 24 * 3600_000;
export const TRIAL_GAP_MS = 24 * 3600_000;

/** owner: a menu. auto: the bot picks the recommended option. asker: back to the job that asked. chief: new, Chief answers. */
export interface TrialResult {
  to: "owner" | "auto" | "asker" | "chief";
  gate?: string;
  hit?: string;
  why: string;
}

export interface TrialRow {
  at: number;
  /** Rows of one ask block share it. */
  set: string;
  channelId: string;
  card?: string;
  question: string;
  options: string[];
  key: string;
  /** Hash of the whole question with its options and message: two rows with another text are two cases in the report. */
  text: string;
  present: TrialResult;
  next: TrialResult;
  /** The new rules that make the difference; empty when the result is the same. */
  changes: TrialChange[];
  /** The new rules that would each do it as the only one. */
  alone: TrialChange[];
  /** The hard gate that this question would leave: the report lists each one. */
  leavesGate?: { gate: string; hit: string; near: string };
}

/** The words of the job itself: without the bot's own "Other (type or dictate a reply)". */
const ownText = (q: AskQuestion): string => [q.question, ...q.options.filter((o) => !isOtherOption(o)), ...(q.descriptions ?? [])].join("\n");

// ---- one-word-security

/** The two topics that a product has: "login", "the sign-in page", "a security check". */
const LOGIN = /^(?:log(?:ged)?-?ins?|sign(?:ed)?-?ins?|security|privacy)$/i;
/** "log in" and "sign in" are a step for a person, unless a product part follows. */
const LOGIN_VERB = /^(?:log|sign)\s+in$/i;
const PRODUCT =
  /^\s+(?:links?|pages?|forms?|buttons?|screens?|e-?mails?|flows?|errors?|bugs?|tests?|texts?|labels?|layouts?|templates?|redirects?|routes?|components?|banners?|icons?|modals?|views?|sections?|fields?|css|warnings?|messages?|headers?|parsers?|scans?|endpoints?)\b/i;
/** The question is about the work on software. */
const DEV =
  /\b(?:bugs?|fix(?:es|ed|ing)?|tests?|ci|pipelines?|builds?|rebas\w*|merg\w*|branch(?:es)?|commits?|prs?|mrs?|pull\s+requests?|repos?|refactor\w*|lint\w*|type-?check\w*|schemas?|endpoints?|api|functions?|modules?|scripts?|timers?|systemd|units?|cache\w*|logs?|retr(?:y|ies)|timeouts?|workers?|code|css|layouts?|components?|librar(?:y|ies)|frameworks?|dependenc(?:y|ies)|config\w*|regex\w*|parsers?|sandbox\w*|quer(?:y|ies)|harness|worktrees?|debug\w*)\b/i;
const FIX = /\b(?:fix(?:es|ed|ing)?|bugs?|debug\w*)\b/i;

/** Somebody gets, gives or loses access. */
const ACCESS_STEP = /\b(?:grant\w*|giv(?:e|es|ing)|shar(?:e|es|ed|ing)|hand(?:s|ing)?\s+(?:over|out)|invit\w*|revok\w*|rotat\w*|unlock\w*|disclos\w*|expos\w*|publish\w*|bypass\w*|approv\w*)\b/i;
/** The login of a person: his account, not a part of the product. */
const PERSON =
  /\b(?:your|my|owner'?s)\s+(?:[\w.-]+\s+){0,3}(?:log|sign|pass|cred|secret|token|\w+\s+token|vault|oauth|webhook)|\b(?:did|have|has|can|could|will|would|do|from|by)\s+you\b|\b(?:log-?\s?in|sign-?\s?in|oauth)\s+(?:to|at|with|for|as|of)\b/i;
const ACCESS = /\b(?:public|past(?:e|es|ed|ing)|allow\w*|let|permit\w*|access|accounts?|admins?|who|whose|please|without|ask)\b/i;
/** "Send the client a login link", "send it to Maria". */
const SEND = /\b[Ss]end(?:s|ing)?\s+(?:(?:him|her|them|me)\b|(?:it|this|one)\s+to\b|(?:the|a|our|this)\s+(?:client|customer|user|team|tenant|agent|lead)s?\b|[A-Z][a-z]+\s+(?:a|an|the|his|her|their)\b)|\b(?:everybody|everyone|every\s+(?:user|client|tenant)|all\s+(?:users|clients|tenants))\b/;
/** A step that takes a protection away or opens one. */
const STEP =
  /\b(?:remov\w*|delet\w*|drop\w*|disabl\w*|turn(?:s|ed|ing)?\s+off|skip\w*|open(?:s|ed|ing)?(?!\s+(?:pr|mr|pull)\b)|reset\w*|renew\w*|enter\w*|typ(?:e|es|ed|ing)|commit\w*|weaken\w*|loosen\w*|relax\w*|lower\w*|ignor\w*|hard-?cod\w*|extract\w*|grab\w*|extend\w*|expir\w*|lifetimes?|scopes?|optional\w*|accept\w*|although|despite|anyway|any|cookies?|chmod|unsigned|merg\w*)\b/i;
/** A bare "login" beside one of these is about the login of a person, not about the product. */
const USE =
  /\b(?:send\w*|resend\w*|us(?:e|es|ed|ing)|chang\w*|add(?:s|ed|ing)?|stor(?:e|es|ed|ing)|sav(?:e|es|ed|ing)|keep\w*|creat\w*|mak(?:e|es|ing)|issu(?:e|es|ed|ing)|set(?:s|ting)?|replac\w*|switch\w*|updat\w*|writ(?:e|es|ing)|read(?:s|ing)?|put(?:s|ting)?|mov(?:e|es|ed|ing)|cop(?:y|ies|ied|ying)|get(?:s|ting)?|need\w*|requir\w*|which|where|new|old|enabl\w*|turn(?:s|ed|ing)?\s+on|valid|done|completed|continu\w*|finish\w*|missing|run|log(?:s|ged)?|deploy\w*|plain\s+text)\b/i;
/** "Fix the bug: <a new behavior>": the words behind the colon are the real question. */
const NEW_BEHAVIOR = /\b(?:fix\w*|bugs?|crash\w*|typos?|errors?)\b[^:.?!\n]*:\s/i;

interface Hit {
  gate: string;
  word: string;
  before: string;
  after: string;
}

/** Which security words are only the topic of a question about software? `own`: all questions of the set with their options. */
function topicCheck(own: string, prose: string): (h: Hit) => boolean {
  const software = DEV.test(own) && ![ACCESS_STEP, PERSON, ACCESS, SEND, STEP, NEW_BEHAVIOR].some((rx) => rx.test(own)) && ![ACCESS_STEP, PERSON, SEND].some((rx) => rx.test(prose));
  const bare = software && FIX.test(own) && !USE.test(own);
  return (h) => {
    if (/^leaks?$/i.test(h.word)) return software && /\bmemory\s+$/i.test(h.before);
    if (/^permissions?$/i.test(h.word)) return bare && /^\s+errors?\b/i.test(h.after);
    if (LOGIN_VERB.test(h.word)) return software && PRODUCT.test(h.after);
    return LOGIN.test(h.word) && (bare || (software && PRODUCT.test(h.after)));
  };
}

// ---- harness-scope

/** What jobs and the PR guard (kit/bin/mc_prguard.py) write around such a question: it names the topic, it is no proof of it. */
const LABEL = /🚨\s*⚠\ufe0f?|⚠\ufe0f?\s*🚨|\bagent[- ]behaviou?r(?:al)?[- ](?:change|update)s?\b\s*:?/giu;
const GUARD_TEXT = /This PR can change how the agents work: it changes `([^`\n]+)`[\s\S]*?\nWhat this card does: ([^\n]+)/;
/** The lines of the guard around the note of the card. */
const GUARD_LINES = /^(?:.*🛡️.*|- \*\*(?:What this card does|Exact rule|Matched line|PR|Full card note):\*\*.*)$/gmu;
/** Files of a tool that steers no agent. Each file that is not here counts as one that does. */
const PLAIN_TOOL =
  /^(?:test\/|kit\/(?:dashboard|web|reports|reminders-inbox)\/|src\/(?:format|voice|pfeed)\/|scripts\/(?:bench|bootstrap\.sh|btrfs-[\w-]+\.(?:py|sh)|check-[\w-]+\.(?:ts|sh)|graph\.ts|impacted-tests\.ts)|kit\/bin\/(?:longjob|mc-(?:tabwatch|sweep|notify|needs-ntfy|tests)|mc_(?:disk|links|panes|status_msg)\.py)$)/;
/** A plain defect: the tool does not do what it was built for. */
const DEFECT = /\b(?:fix\w*|debug\w*)\b[^:\n]*\b(?:crash\w*|traceback|exceptions?|typos?|race\s+conditions?|broken|bugs?|regressions?)\b/i;
/** What steers agents: rule and prompt files, the decider, review, guards, limits, models, and who gets a question. */
const BEHAVIOR =
  /\.md\b|\b(?:claude|gemini|skills?|instructions?|overlays?|rules?|polic(?:y|ies)|guard\w*|gates?|hooks?|personas?|menus?|questions?|owner|chief|limits?|caps?|levels?|models?|memory|autonomy|sub-?agents?|agents?|jobs?|receipts?|access|push\w*|merg\w*|approv\w*)\b|prompt|preamble|decid(?:e|er|es|ing)\b|rout(?:e|er|es|ing)\b|review|(?:^|[^a-z])ask(?:s|gate)?\b|autogrind|spawn|isolat|sandbox|\bbehaviou?rs?\b|\b(?:block|allow|forbid|relax|loosen|tighten|weaken|disabl|enabl|bypass|den(?:y|ies)|stop|rais|lower|skip|accept)\w*|\bso\s+(?:that|it|they)\b|\b(?:let|lets|without|no\s+longer|instead|itself)\b/i;
/** The same in the note of a card, where words such as "job" and "merge" are normal. */
const BEHAVIOR_NOTE = /\.md\b|\b(?:skills?|instructions?|overlays?|rules?|polic(?:y|ies)|guard\w*|gates?|hooks?|personas?|limits?|models?|autonomy|let|lets|without|itself)\b|prompt|decid(?:e|er|es|ing)\b|\bbehaviou?rs?\b|\b(?:relax|loosen|tighten|weaken|disabl|bypass|skip)\w*/i;

/** True when the harness mark of this question stands on a bug fix in a tool. */
function isToolFix(q: AskQuestion, prose: string): boolean {
  if (q.gate?.trim() && q.gate.trim().toLowerCase() !== "harness") return false;
  // The PR guard writes a fixed text with one changed file and the goal of the card. The message is the note of the card.
  const guard = q.question.match(GUARD_TEXT);
  if (guard) return PLAIN_TOOL.test(guard[1]!) && DEFECT.test(guard[2]!) && !NEW_BEHAVIOR.test(guard[2]!) && !BEHAVIOR.test(guard[2]!) && !BEHAVIOR_NOTE.test(prose.replace(GUARD_LINES, ""));
  const judged = `${ownText(q)}\n${prose}`.replace(LABEL, " ");
  return DEFECT.test(q.question.replace(LABEL, " ")) && !NEW_BEHAVIOR.test(judged) && !BEHAVIOR.test(`${judged}\n${judged.replace(/[_/.-]+/g, " ")}`); // also the parts of a name: mc_gates.py
}

// ---- which gate words a new rule no longer counts

const GATES = GATE_WORDS.map(([gate, rx]) => ({ gate: gate as string, rx: new RegExp(rx.source, rx.flags.includes("g") ? rx.flags : `${rx.flags}g`) }));

/** Every hard-gate word of a text. The live router stops at the first. */
function gateHits(text: string): Hit[] {
  const plain = stripNonAgentHarness(text);
  return GATES.flatMap(({ gate, rx }) => {
    const t = gate === "harness" ? plain : text;
    return [...t.matchAll(rx)].map((m) => {
      const end = m.index + m[0].length;
      return { gate, word: m[0], before: t.slice(Math.max(0, m.index - 20), m.index), after: t.slice(end, end + 20) };
    });
  });
}

/** A longer set (questions and message) stays with the owner: the record must not hold up the bot. */
const MAX_TEXT = 20_000;
const isLong = ({ questions, ctx }: TrialInput): boolean => questions.map(ownText).join("\n").length + (ctx.prose ?? "").length > MAX_TEXT;

/** The questions and the prose without the gate words that the rules in `on` no longer count, or null when another one is left. */
function withoutGates(questions: AskQuestion[], prose: string, on: ReadonlySet<TrialChange>): { questions: AskQuestion[]; prose: string } | null {
  const own = questions.map(ownText).join("\n");
  const isTopic = topicCheck(own, prose);
  const tool = on.has("harness-scope") ? questions.filter((q) => isToolFix(q, prose)) : [];
  const counted = (h: Hit, isTool: boolean): boolean =>
    h.gate === "harness" ? !isTool : h.gate !== "security" || !on.has("one-word-security") || !isTopic(h);
  // 🔐 is the emoji that agents put before such words: it counts like the words beside it.
  const left = (text: string, isTool: boolean): boolean => {
    const hits = gateHits(text), words = hits.filter((h) => h.word !== "🔐");
    return words.some((h) => counted(h, isTool)) || (words.length < hits.length && !words.some((h) => h.gate === "security"));
  };
  if (questions.some((q) => left([q.question, ...q.options, ...(q.descriptions ?? [])].join("\n"), tool.includes(q)) || (q.gate && !tool.includes(q)))) return null;
  if (left(prose, tool.length > 0)) return null;
  const blank = (s: string): string => GATES.reduce((t, { rx }) => t.replace(rx, " · "), s);
  return {
    questions: questions.map((q) => ({ ...q, question: blank(q.question), options: q.options.map(blank), ...(q.descriptions ? { descriptions: q.descriptions.map(blank) } : {}), gate: undefined })),
    prose: blank(prose),
  };
}

// ---- chief-answers-dev

/** Business and hands-on work: his, whatever else the question names. */
const OWNER_TOPIC =
  /\b(?:clients?|customers?|pric(?:e|es|ing)|brand\w*|logos?|marketing|legal|hir(?:e|ing)|budgets?|vendors?|partners?|sales|business|tenants?|maintainers?|collaborators?)\b|\b(?:click|plug|phone|iphone|ipad|in\s+person|(?:tap|scan|call)\s+(?:the|a|him|her|them)\b)\b|\byour\s+(?:phone|mac\w*|browser|screen|computer|laptop|account)\b|\b(?:did|can|could|will|would)\s+you\b/i;

// ---- the result with a set of new rules on

const quiet = new TurboLogHub({ maxEntries: 1 });

export interface TrialInput {
  questions: AskQuestion[];
  /** The same context the live router got. */
  ctx: SetContext;
  /** What the live router said. */
  verdict: SetVerdict;
  /** The live repeat guard sent the set to the owner after the verdict: its reason. */
  escalated?: string;
}

/** The present result of each question of the set. */
export function presentResults({ questions, verdict: v, escalated }: TrialInput): TrialResult[] {
  if (escalated) return questions.map(() => ({ to: "owner", why: `repeat-escalated: ${escalated}` }));
  if (v.owner) return questions.map(() => ({ to: "owner", why: v.why, ...(v.gate ? { gate: v.gate } : {}), ...(v.hit ? { hit: v.hit } : {}) }));
  return v.verdicts.map((d) => ({ to: d.kind === "pick" ? "auto" : "asker", why: d.why }));
}

/** The set as the live gates see it, without the hourly limit: that limit hides a hard gate, and the trial must not. */
function gatesOnly({ questions, ctx }: TrialInput): SetVerdict {
  // The repeat tracker counts, so the trial never gets it.
  return classifySet(questions, { ...ctx, burst: false, delegatedBefore: undefined, repeatTracker: undefined, autoPickRepeatCount: undefined, hub: quiet });
}

/** The result of each question when the rules in `on` are live. Only a question that the owner gets today can change. */
export function trialResults(input: TrialInput, on: ReadonlySet<TrialChange>): TrialResult[] {
  const present = presentResults(input);
  // A card gate menu has its own rules (card-gate.ts): the three new ones do not touch it.
  if (!on.size || present[0]?.to !== "owner" || input.ctx.cardGate || isLong(input)) return present;
  const { questions, ctx, escalated } = input;
  const prose = ctx.prose ? proseTail(ctx.prose) : "";
  const free = !(on.has("one-word-security") || on.has("harness-scope")) ? null : withoutGates(questions, prose, on);
  const v = gatesOnly({ ...input, ...(free ? { questions: free.questions, ctx: { ...ctx, prose: free.prose } } : {}) });
  if (v.owner) return questions.map(() => ({ to: "owner", why: v.why, ...(v.gate ? { gate: v.gate } : {}), ...(v.hit ? { hit: v.hit } : {}) }));

  // No hard gate is left. Why does the owner get it all the same?
  const own = questions.map(ownText);
  const chief = on.has("chief-answers-dev");
  const his = own.some((t) => OWNER_TOPIC.test(t));
  const stuck = escalated ? `repeat-escalated: ${escalated}`
    : ctx.burst ? "too many auto-decisions in one hour"
    : questions.some((q, i) => v.verdicts[i]!.kind === "delegate" && ctx.delegatedBefore?.(q)) ? "asked again: the asker could not decide" : "";
  if (stuck && !(chief && !his && own.every((t) => DEV.test(t)))) return questions.map(() => ({ to: "owner", why: stuck }));
  if (stuck) return questions.map(() => ({ to: "chief", why: `developer question; ${stuck}` }));
  if (chief && his) return questions.map(() => ({ to: "owner", why: "business or hands-on step" }));
  return v.verdicts.map((d) => ({ to: d.kind === "pick" ? "auto" : chief ? "chief" : "asker", why: d.why }));
}

const reachesOwner = (r: TrialResult[]): boolean => r[0]?.to === "owner";

/** The new result, the rules that make the difference (needed for it, else enough for it), and the rules that do it alone. */
export function compare(input: TrialInput): { present: TrialResult[]; next: TrialResult[]; changes: TrialChange[]; alone: TrialChange[] } {
  const present = presentResults(input);
  const next = trialResults(input, new Set(TRIAL_CHANGES));
  const alone = reachesOwner(present) ? TRIAL_CHANGES.filter((c) => !reachesOwner(trialResults(input, new Set([c])))) : [];
  if (reachesOwner(present) === reachesOwner(next)) return { present, next, changes: [], alone };
  const needed = TRIAL_CHANGES.filter((c) => reachesOwner(trialResults(input, new Set(TRIAL_CHANGES.filter((x) => x !== c)))));
  return { present, next, changes: needed.length ? needed : alone, alone };
}

/** The rows of one ask block. */
export function trialRows(input: TrialInput, meta: { at: number; channelId: string; card?: string; redact: (s: string) => string }): TrialRow[] {
  const { present, next, changes, alone } = compare(input);
  const prose = proseTail(meta.redact(input.ctx.prose ?? "")); // redact first: a cut key no longer looks like one
  const clean = (r: TrialResult): TrialResult => ({ ...r, why: meta.redact(r.why).slice(0, 300), ...(r.hit ? { hit: meta.redact(r.hit).slice(0, 100) } : {}) });
  const today = present[0]?.to === "owner" && !isLong(input) ? gatesOnly(input) : null;
  const gates = input.questions.map((q) => (today?.owner ? gateOf(q) : null));
  return input.questions.map((q, i) => {
    /** The text around the gate word, from the question, its options or the message. */
    const near = (hit: string): string => {
      const word = meta.redact(hit);
      const text = [meta.redact(ownText(q)), prose].find((t) => t.includes(word)) ?? "";
      const at = text.indexOf(word);
      return text.slice(Math.max(0, at - 100), at + word.length + 100).replace(/\s+/g, " ");
    };
    // The gate is in this question, or (no question has one) in the message text.
    const gate = gates[i] ?? (today?.owner && today.gate && !gates.some(Boolean) ? { gate: today.gate, hit: today.hit ?? "" } : null);
    const question = meta.redact(q.question);
    return {
      at: meta.at,
      set: `t-${meta.at}`,
      channelId: meta.channelId,
      ...(meta.card ? { card: meta.card } : {}),
      question: question.slice(0, 500),
      options: q.options.filter((o) => !isOtherOption(o)).map((o) => meta.redact(o).slice(0, 100)),
      key: questionKey(question),
      text: createHash("sha256").update(meta.redact(`${ownText(q)}\n${prose}`)).digest("hex").slice(0, 16),
      present: clean(present[i]!),
      next: clean(next[i]!),
      changes,
      alone,
      ...(gate && next[i]!.to !== "owner" ? { leavesGate: { gate: gate.gate, hit: meta.redact(gate.hit).slice(0, 100), near: near(gate.hit) } } : {}),
    };
  });
}

export const trialFile = (stateDir: string): string => join(stateDir, "routing-trial.jsonl");

/** Append the rows of one ask block (0600, on this host only). It never throws: a trial must not stop a question. */
export function recordTrial(stateDir: string, input: TrialInput, meta: { channelId: string; card?: string; redact: (s: string) => string; log: (s: string) => void; at?: number }): void {
  try {
    const rows = trialRows(input, { ...meta, at: meta.at ?? Date.now() });
    appendFileSync(trialFile(stateDir), rows.map((r) => `${JSON.stringify(r)}\n`).join(""), { mode: 0o600 });
  } catch (e) {
    meta.log(`routing trial: not recorded (${(e as Error).message})`);
  }
}

export function readTrial(stateDir: string): TrialRow[] {
  const file = trialFile(stateDir);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").flatMap((line) => {
    try {
      const r = line.trim() ? (JSON.parse(line) as TrialRow | null) : null;
      return r && typeof r.at === "number" ? [r] : [];
    } catch {
      return []; // a torn last line after a crash
    }
  });
}

/** The longest time without a row, up to now. */
export function longestGap(rows: TrialRow[], now: number): number {
  const at = [...rows.map((r) => r.at), now].sort((a, b) => a - b);
  return Math.max(0, ...at.slice(1).map((t, i) => t - at[i]!));
}

const leaves = (r: TrialRow): boolean => r.present.to === "owner" && r.next.to !== "owner";
const rank = (r: TrialRow): number => (leaves(r) ? (r.leavesGate ? 2 : 1) : 0);

/** One row for each `key` on a card (else in a channel): the newest, but a row that leaves a hard gate, then one that leaves the owner, comes first. */
function oneEach(rows: TrialRow[], key: (r: TrialRow) => string): TrialRow[] {
  return [...new Map([...rows].sort((a, b) => rank(a) - rank(b) || a.at - b.at).map((r) => [`${r.card ?? r.channelId}\0${key(r)}`, r])).values()];
}

/** The numbers for the owner, and every question that he would no longer get: those that leave a hard gate first. */
export function trialReport(rows: TrialRow[], now: number, guildId: string): string {
  if (!rows.length) return "No rows: the recorder wrote nothing. Check that the bot runs a version with src/ask/routing-trial.ts.";
  const start = Math.min(...rows.map((r) => r.at));
  const gap = longestGap(rows, now);
  const once = oneEach(rows, (r) => r.key);
  const owner = once.filter((r) => r.present.to === "owner");
  const gone = owner.filter(leaves);
  const listed = oneEach(rows.filter(leaves), (r) => r.text).sort((a, b) => a.at - b.at);
  const gated = listed.filter((r) => r.leavesGate);
  const off = once.filter((r) => r.present.why === "auto-decider is off").length;
  const when = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
  const line = (r: TrialRow): string =>
    `  - ${r.leavesGate ? `[${r.leavesGate.gate}: "${r.leavesGate.hit}" in "${r.leavesGate.near}"] ` : ""}${r.question.replace(/\s+/g, " ")} (${r.options.join(" / ").slice(0, 200)}) -> ${r.next.to} (${r.changes.join(", ")}) https://discord.com/channels/${guildId}/${r.channelId}${r.card ? ` card ${r.card}` : ""}`;
  return [
    `Trial: ${when(start)} to ${when(now)} UTC, ${((now - start) / 86_400_000).toFixed(1)} days${now - start < TRIAL_MS ? " (NOT COMPLETE: 3 days are needed)" : ""}`,
    `- Longest time without a row: ${(gap / 3600_000).toFixed(1)} h${gap > TRIAL_GAP_MS ? " (CHECK: did the recorder run all the time?)" : ""}`,
    ...(off ? [`- Asked while the auto-decider was off, so no rule could count: ${off}`] : []),
    `- Questions counted: ${once.length} (${rows.length} rows)`,
    `- Reach the owner today: ${owner.length}`,
    `- Would no longer reach the owner: ${gone.length}`,
    ...TRIAL_CHANGES.map((c) => `  - ${c}: ${gone.filter((r) => r.changes.includes(c)).length} (as the only new rule: ${owner.filter((r) => r.alone.includes(c)).length})`),
    `- Would leave a hard gate (each text of a question is one case): ${gated.length}`,
    ...gated.map(line),
    `- Would no longer reach the owner, no hard gate (each text is one case): ${listed.length - gated.length}`,
    ...listed.filter((r) => !r.leavesGate).map(line),
  ].join("\n");
}
