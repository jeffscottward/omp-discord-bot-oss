/**
 * Owner 2026-10-30 (card discord-stack-route-existing): a message routed to a stack first goes to an OPEN job of
 * that stack when it is a follow-up to it. Open job = Chief card with this stack, status running/partial/
 * waiting, and a `job` that maps to a mirrored pane channel. Match: card id named in the text, clear title
 * keyword overlap, or the JEV judge. Unsure: one menu (existing job / new job). No match: a new side job (old path).
 */
import type { McCard } from "../board/masterqueue.ts";
import { FINANCIAL_RE } from "../router/router.ts";
import { redact } from "../security/redact.ts";
import { isTradingCard } from "../board/needsyou.ts";

/** `title`: safe for Discord and the judge (trading cards show only the id); `words`: local keyword text. */
export type OpenJob = { id: string; title: string; channelId: string; words?: string; trading?: boolean };
export type JobMatch = { kind: "match"; job: OpenJob; by: string } | { kind: "unsure"; job: OpenJob; by: string } | { kind: "none"; by: string };
/** Judge: pick a job id or "new". Null = no answer. */
export type JobJudge = (text: string, jobs: OpenJob[]) => Promise<{ choice: string; confidence: number } | null>;

const OPEN = new Set(["running", "partial", "waiting"]);
// Words that say nothing about the subject. Card discord-router-job-match-misroute: "number", "you" and "now" were the
// whole evidence that a business cards request continued a job about buyer messages.
const STOP = new Set(
  [
    "the and for nor but with without into onto upon over under off out per via from about above below between through during before after until since again against along around across behind beyond within toward towards",
    "you your yours yourself our ours ourselves myself mine him his himself she her hers herself its itself they them their theirs themselves someone anyone everyone nobody anybody everybody",
    "this that these those here there where when why how who whom whose what which while whether because though although than then",
    "are was were been being have has had having does did doing can could may might must shall should will would ought let lets got get gets getting gonna gotta wanna",
    "not don doesn didn isn aren wasn weren hasn haven hadn won wouldn couldn shouldn ain cannot",
    "all any both each every either neither few more most much many other others another some such same own only just also too very even ever never always still yet already now today tonight tomorrow yesterday time times soon once twice really actually basically literally probably maybe perhaps quite rather pretty",
    "one two three first second last next number thing things something anything everything nothing stuff way ways lot lots bit kind sort like want wants wanted need needs needed know think guess mean say says said see look show use used using give put take keep best better going goes went come yes yeah okay sure well good right hey thanks please",
    // "fixed"/"omp" (card router-misfile-unsure-match): "fixed" + "omp" alone offered an unrelated infra job.
    "test tests fix fixes fixed fixing add make made new old job jobs card cards stack owner check done work omp",
  ].join(" ").split(" "),
);

/** Open cards of one stack whose job resolves to a channel (`channelFor` maps one job token to a channel id). */
export function openJobs(cards: McCard[], stack: string, channelFor: (token: string) => string | undefined): OpenJob[] {
  const out: OpenJob[] = [];
  for (const c of cards) {
    if ((c.stack ?? "").toLowerCase() !== stack.toLowerCase() || !OPEN.has(c.s ?? "")) continue;
    const tokens = (Array.isArray(c.job) ? c.job : String(c.job ?? "").split(",")).map((x) => x.trim()).filter(Boolean);
    const ch = tokens.map(channelFor).find(Boolean);
    if (!ch) continue;
    const trading = isTradingCard(c);
    out.push({ id: c.id, title: trading ? `Trading card: ${c.id}` : (c.t ?? c.id), channelId: ch, words: c.t ?? c.id, trading });
  }
  return out;
}
/** Optional stack compatibility filter for exact-card job lookups (card fm-route-ask-answers-to-stack). */
export type ExactCardStackFilter = {
  stack: string;
  areas?: string[];
  otherStackAreas?: string[];
};
/**
 * Direct open-job lookup for known card id(s) (card fm-route-ask-answers-to-stack):
 * returns the single open job whose id is in `cardIds`, is compatible with `stackFilter` (when given),
 * and resolves to a live channel, else null. Area-only cards matching `stackFilter.areas` (or cards with
 * no conflicting stack/area) remain eligible while cards belonging to another stack are never hijacked.
 */
export function matchExactCardJob(
  cards: McCard[],
  cardIds: string[],
  channelFor: (token: string) => string | undefined,
  stackFilter?: ExactCardStackFilter,
): OpenJob | null {
  const want = new Set(cardIds.map((x) => x.trim()).filter(Boolean));
  if (!want.size) return null;
  const targetStack = stackFilter?.stack.toLowerCase().trim();
  const targetAreas = new Set((stackFilter?.areas ?? []).map((a) => a.toLowerCase().trim()).filter(Boolean));
  const otherAreas = new Set((stackFilter?.otherStackAreas ?? []).map((a) => a.toLowerCase().trim()).filter(Boolean));
  const hits: OpenJob[] = [];
  for (const c of cards) {
    if (!want.has(c.id) || !OPEN.has(c.s ?? "")) continue;
    if (targetStack) {
      const cs = c.stack?.toLowerCase().trim();
      if (cs) {
        if (cs !== targetStack) continue;
      } else {
        const ca = c.area?.toLowerCase().trim();
        if (ca && !targetAreas.has(ca) && otherAreas.has(ca)) continue;
      }
    }
    const tokens = (Array.isArray(c.job) ? c.job : String(c.job ?? "").split(",")).map((x) => x.trim()).filter(Boolean);
    const ch = tokens.map(channelFor).find(Boolean);
    if (!ch) continue;
    const trading = isTradingCard(c);
    hits.push({ id: c.id, title: trading ? `Trading card: ${c.id}` : (c.t ?? c.id), channelId: ch, words: c.t ?? c.id, trading });
  }
  return hits.length === 1 ? hits[0]! : null;
}

export function words(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? []).flatMap((w) => [w, ...w.split("-")]).filter((w) => w.length >= 3 && !STOP.has(w)));
}

/** Title + id words shared with the message, best first. */
export function overlapScores(text: string, jobs: OpenJob[], ignore: string[] = []): { job: OpenJob; score: number }[] {
  const skip = words(ignore.join(" "));
  const m = new Set([...words(text)].filter((w) => !skip.has(w)));
  return jobs
    .map((job) => ({ job, score: [...words(`${job.words ?? job.title} ${job.id}`)].filter((w) => m.has(w)).length }))
    .sort((a, b) => b.score - a.score);
}

/** Judge: never for financial text or trading jobs (no financial data to JEV); at most `timeoutMs`. */
export async function matchJob(text: string, jobs: OpenJob[], judge?: JobJudge, minConfidence = 0.8, timeoutMs = 4000, ignore: string[] = []): Promise<JobMatch> {
  if (!jobs.length) return { kind: "none", by: "no open job" };
  const lower = text.toLowerCase();
  const named = jobs.filter((j) => new RegExp(`(^|[^a-z0-9-])${j.id.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9-])`).test(lower));
  if (named.length === 1) return { kind: "match", job: named[0]!, by: "card id" };
  const sc = overlapScores(text, jobs, ignore); // stack name/keywords are in most titles: no evidence
  const top = sc[0]!;
  const second = sc[1]?.score ?? 0;
  if (top.score >= 3 && top.score - second >= 2) return { kind: "match", job: top.job, by: `keywords ${top.score}` };
  if (judge && !FINANCIAL_RE.test(text) && !jobs.some((x) => x.trading)) {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const j = await Promise.race([judge(text, jobs), new Promise<null>((r) => (timer = setTimeout(() => r(null), timeoutMs)))]).finally(() => clearTimeout(timer));
      const hit = j && jobs.find((x) => x.id === j.choice);
      if (j && hit && j.confidence >= minConfidence) return { kind: "match", job: hit, by: `judge ${j.confidence.toFixed(2)}` };
      if (j && j.choice === "new" && j.confidence >= minConfidence) return { kind: "none", by: `judge new ${j.confidence.toFixed(2)}` };
      if (hit) return { kind: "unsure", job: hit, by: `judge ${j!.confidence.toFixed(2)}` };
    } catch {
      /* deterministic result below */
    }
  }
  if (top.score >= 2) return { kind: "unsure", job: top.job, by: `keywords ${top.score}` };
  return { kind: "none", by: "no overlap" };
}

/** JEV decisions judge for jobs (same API and key handling as the stack judge in src/router.ts). */
export function jevJobJudge(opts: { keyFn: () => Promise<string>; endpoint?: string; model?: string; fetchFn?: typeof fetch }): JobJudge {
  const endpoint = opts.endpoint ?? "https://openrouter.ai/api/alpha/decisions";
  const f = opts.fetchFn ?? fetch;
  let cached: { key: string; at: number } | null = null;
  return async (text, jobs) => {
    if (!cached || Date.now() - cached.at > 10 * 60_000) cached = { key: await opts.keyFn(), at: Date.now() };
    const criteria: Record<string, string> = Object.fromEntries(jobs.map((j) => [j.id, `Follow-up to the open job: ${redact(j.title).text}`]));
    criteria.new = "A new, separate request (no open job covers it)";
    const body = {
      model: opts.model ?? "~typesafe/jev-latest",
      state: { task: "Decide if an owner message continues one open job or is a new request.", message: redact(text).text.slice(0, 1500) },
      questions: { job: { type: "choice", criteria, instructions: { goal: "Pick the open job this message continues, or new.", rules: ["Pick new unless the message clearly refers to that job's topic."] } } },
    };
    const res = await f(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${cached.key}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
    if (res.status === 401 || res.status === 403) cached = null;
    if (!res.ok) throw new Error(`decisions HTTP ${res.status}`);
    const a = ((await res.json()) as { answers?: { job?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } } }).answers?.job;
    const choice = typeof a?.choice === "string" ? a.choice : null;
    if (!choice) return null;
    const p = a?.probabilities?.[choice];
    return { choice, confidence: typeof a?.confidence === "number" ? a.confidence : typeof p === "number" ? p : 0 };
  };
}

export const JOBROUTE_PREFIX = "jobroute:";

/** Only the owner may answer the menu, and only on the bot's own menu message. */
export function jobRouteClickAllowed(userId: string, ownerId: string, messageAuthorId: string, botId: string | undefined): boolean {
  return Boolean(botId) && userId === ownerId && messageAuthorId === botId;
}

export type JobRoutePick = { msgId: string; pick: "job" } | { msgId: string; pick: "new" } | { msgId: string; pick: "stack"; stack: string };

/**
 * Menu button ids: `jobroute:<msg>:job|new|stack:<name>`. The stack buttons (card router-misfile-unsure-match) are
 * the other stacks a weak route pointed at: one click sends the message there instead.
 */
export function jobRouteId(msgId: string, pick: "job" | "new" | `stack:${string}`): string {
  return `${JOBROUTE_PREFIX}${msgId}:${pick}`;
}

export function parseJobRouteId(customId: string): JobRoutePick | null {
  const m = /^jobroute:(\d+):(job|new|stack:([a-z0-9][a-z0-9_-]*))$/.exec(customId);
  if (!m) return null;
  if (m[3]) return { msgId: m[1]!, pick: "stack", stack: m[3] };
  return { msgId: m[1]!, pick: m[2] as "job" | "new" };
}
