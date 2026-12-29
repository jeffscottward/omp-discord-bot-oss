// Owner 2026-10-31 (card voice-answer-closes-menu, msg 1450000000364904448): a spoken answer ("Yes, I heard it.")
// or a typed free-text message that is not a Discord reply can still answer an open menu in the same channel. The
// judge maps the text to one option of one open question. A sure match records the pick (menu closed, Needs you
// cleared, one answers turn to the asking session). An unsure match leaves the menu open and says so.

import { isOtherOption, type AskSet, type ClosedSet } from "./ask.ts";
import { redact } from "../security/redact.ts";
import { leavesOpen } from "./reask.ts";

export interface MenuCandidate {
  setId: string;
  qi: number;
  question: string;
  options: string[];
  messageId?: string;
}

/** Judge result: a choice key ("c<cand>o<option>" or "none") and its confidence (0..1). */
export interface MenuJudgeResult {
  choice: string;
  confidence: number;
}
export type MenuJudge = (text: string, cands: MenuCandidate[]) => Promise<MenuJudgeResult | null>;

export type MenuMatch =
  | { kind: "answer"; cand: MenuCandidate; option: number; confidence: number }
  | { kind: "unsure"; cands: MenuCandidate[]; detail: string }
  | { kind: "none"; detail: string };

/** Confidence needed to record an answer without a tap. */
export const MENU_MIN_CONFIDENCE = 0.8;
/** At most this many open questions go to the judge (newest first). */
export const MENU_MAX_CANDIDATES = 6;

/** Unanswered single-pick questions of the open sets in the given channels (newest set first). */
export function menuCandidates(sets: AskSet[], channelIds: (string | null | undefined)[]): MenuCandidate[] {
  const chans = new Set(channelIds.filter((x): x is string => Boolean(x)));
  const out: MenuCandidate[] = [];
  for (const s of [...sets].sort((a, b) => b.createdAt - a.createdAt)) {
    if (!chans.has(s.channelId)) continue;
    s.questions.forEach((q, qi) => {
      if (q.multi || s.answers[q.id]?.length) return;
      out.push({ setId: s.setId, qi, question: q.question, options: q.options, messageId: s.messageIds?.[String(qi)] });
    });
  }
  return out.slice(0, MENU_MAX_CANDIDATES);
}

/** Choice keys and their criteria for the judge. "Other" options are not offered (they need the owner's own text). */
export function menuChoices(cands: MenuCandidate[]): Record<string, string> {
  const out: Record<string, string> = {};
  cands.forEach((c, ci) =>
    c.options.forEach((o, oi) => {
      if (!isOtherOption(o)) out[`c${ci}o${oi}`] = `Answers the question "${c.question.slice(0, 400)}" with: ${o.slice(0, 300)}`;
    }),
  );
  out.none = "The message does not clearly answer any of these questions (other topic, asks back, defers, or is ambiguous).";
  return out;
}

export async function matchMenuAnswer(text: string, cands: MenuCandidate[], judge: MenuJudge | undefined, opts: { minConfidence?: number; timeoutMs?: number } = {}): Promise<MenuMatch> {
  const t = text.trim();
  if (!t || !cands.length) return { kind: "none", detail: "no open question" };
  // Card discord-closed-menu-reply: a bare option number for the one open question needs no judge.
  if (cands.length === 1) {
    const oi = plainPick(t, cands[0]!.options);
    if (oi >= 0) return { kind: "answer", cand: cands[0]!, option: oi, confidence: 1 };
  }
  // Asking back or putting it off never answers (card noreask-clarify).
  if (leavesOpen(t)) return { kind: "none", detail: "asks back or defers" };
  if (!judge) return { kind: "unsure", cands, detail: "no judge" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let j: MenuJudgeResult | null | "timeout";
  try {
    const late = Promise.withResolvers<"timeout">();
    timer = setTimeout(() => late.resolve("timeout"), opts.timeoutMs ?? 8_000);
    j = await Promise.race([judge(t, cands), late.promise]);
  } catch (e) {
    return { kind: "unsure", cands, detail: `judge error ${(e as Error).message.slice(0, 80)}` };
  } finally {
    clearTimeout(timer);
  }
  if (j === "timeout" || !j) return { kind: "unsure", cands, detail: j === "timeout" ? "judge timeout" : "judge gave no answer" };
  const min = opts.minConfidence ?? MENU_MIN_CONFIDENCE;
  if (j.choice === "none") return j.confidence >= 0.5 ? { kind: "none", detail: `judge none ${j.confidence.toFixed(2)}` } : { kind: "unsure", cands, detail: `judge none ${j.confidence.toFixed(2)}` };
  const m = /^c(\d+)o(\d+)$/.exec(j.choice);
  const cand = m ? cands[Number(m[1])] : undefined;
  const option = m ? Number(m[2]) : -1;
  if (!cand || !cand.options[option] || isOtherOption(cand.options[option]!)) return { kind: "unsure", cands, detail: `judge bad choice ${j.choice}` };
  if (j.confidence < min) return { kind: "unsure", cands: [cand], detail: `judge ${j.choice} ${j.confidence.toFixed(2)} below ${min}` };
  return { kind: "answer", cand, option, confidence: j.confidence };
}

/** Card discord-closed-menu-reply: a bare option number ("1", "2.", "#3") or an exact option label; 0-based index or -1. */
export function plainPick(text: string, options: string[]): number {
  const t = text.trim();
  const n = /^#?\s*(\d{1,2})\s*[.)]?$/.exec(t);
  if (n) {
    const i = Number(n[1]) - 1;
    return i >= 0 && i < options.length && !isOtherOption(options[i]!) ? i : -1;
  }
  const norm = (s: string) => s.replace(/\(recommended\)/gi, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
  const nt = norm(t);
  if (!nt) return -1;
  const hits = options.flatMap((o, i) => (!isOtherOption(o) && norm(o) === nt ? [i] : []));
  return hits.length === 1 ? hits[0]! : -1;
}

const YES = "(?:yes|yep|yeah|yup|ok|okay|sure|please|thanks|now|with|and|um|uh|sounds good)";
const NUMBERS = ["one|first|1st|1", "two|second|2nd|2", "three|third|3rd|3", "four|fourth|4th|4", "five|fifth|5th|5"];

/**
 * Card owner-answer-condition-dropped: what the owner's typed or spoken `text` says besides the pick of option `option`: the
 * whole text ("the first, but not today"), or "" for a plain pick ("2", "the first one", "yes, <label>"). The stored answer
 * keeps these words, so a condition is never read as a plain go-ahead. Only the closed forms below are plain: "do it first",
 * "yes, 1/1" and "yes 1%" are not.
 */
export function extraWords(text: string, options: string[], option: number): string {
  const t = text.trim();
  const label = options[option]?.trim() ?? "";
  if (t.toLowerCase() === label.toLowerCase()) return "";
  const said = t.replace(/[👍✅👌🙏]\p{Emoji_Modifier}?/gu, " ");
  // A question, "...", a sign like ❌, or a number with a unit, a date or an amount.
  if (/[^\p{L}\p{N}\s.,;!'"’()*_:#&-]|\.\.|\d\s*[:.,-]\s*\d/u.test(said)) return t;
  const words = (s: string) => (s.replace(/\(recommended\)/gi, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
  // The whole label, or a part of it: "Release" or "start it" for "Release: start it".
  const names = [label, ...label.split(/[:(]/)].map(words).filter(Boolean);
  const rest = names.reduce((s, name) => s.replace(` ${name} `, " "), ` ${words(said)} `).trim();
  if (rest.split(" ").length > 12) return t; // no plain pick is this long
  // "Stop it" for "Stop the bot and restart it", or "start it" for "Not now", is not the option.
  const refuses = /^(?:no|not|nope|never|don|dont|stop|cancel|keep|later|wait|hold|skip|deny|reject|drop)\b/.test(words(label));
  const first = /^[a-z]+/.exec(words(label))?.[0];
  const verbs = refuses ? "take|pick|choose|use" : ["go ahead", "go", "do", "take", "pick", "choose", "use", "start", "run", "release", "approve", "approved", ...(first ? [first] : [])].filter((v, i, all) => all.indexOf(v) === i).join("|");
  const act = `(?:i )?(?:${verbs})(?: with| and| for)?`;
  const n = NUMBERS[option] ?? String(option + 1);
  // "Approve one" for "Approve all" and "start first" name no option: a bare number stands alone or behind a word that chooses.
  const named = `the (?:${n})(?: (?:one|option|choice))?|(?:the )?(?:option|number|choice) (?:${n})|(?:${n}) (?:one|option|choice)|it|that|this|(?:the|this) (?:job|card|pr)`;
  const bare = `(?:(?:i )?(?:take|pick|choose|use|go with) )?(?:${n})`;
  return new RegExp(`^(?:${YES}(?: |$))*(?:(?:${act}(?: |$))*(?:(?:${named})(?: |$))?|${bare}(?: |$))(?:${YES}(?: |$))*$`).test(rest) ? "" : t;
}

/** How long a closed (not answered) menu still gives a typed pick its context. */
export const CLOSED_MENU_WINDOW_MS = 6 * 3_600_000;

/**
 * Card discord-closed-menu-reply (owner 2026-11-19, msg 1450000000964689920): the owner typed "1" under a menu that had
 * just been closed (no buttons), and the run got only "1". A bare number or option label typed in a channel whose
 * recent menu is closed and unanswered goes to the run with that menu's question and the picked option. Several
 * recent menus fit: the run gets them all as context. Returns the new run text, or null (the text runs unchanged).
 */
export function closedMenuContext(text: string, closed: ClosedSet[], channelIds: (string | null | undefined)[], guildId: string, now = Date.now()): string | null {
  const chans = new Set(channelIds.filter((x): x is string => Boolean(x)));
  const recent = closed
    .filter((c) => chans.has(c.channelId) && !c.answered && !c.cancelled && !c.deletedAt && c.reason !== "asked-again" && !Object.keys(c.moved ?? {}).length && now - c.closedAt <= CLOSED_MENU_WINDOW_MS)
    .sort((a, b) => b.createdAt - a.createdAt);
  const hits: { c: ClosedSet; qi: number; oi: number }[] = [];
  for (const c of recent) {
    c.questions.forEach((q, qi) => {
      if (q.multi) return;
      const oi = plainPick(text, q.options);
      // The same question posted twice (a re-render): only the newest copy counts.
      if (oi >= 0 && !hits.some((h) => h.c.questions[h.qi]!.question === q.question)) hits.push({ c, qi, oi });
    });
  }
  if (!hits.length) return null;
  const url = (h: { c: ClosedSet; qi: number }) => {
    const mid = h.c.messageIds?.[String(h.qi)];
    return mid ? ` (https://discord.com/channels/${guildId}/${h.c.channelId}/${mid})` : "";
  };
  const why = (c: ClosedSet) => (c.reason === "asked-again" ? "asked again later" : c.reason === "expired" ? "expired" : "closed before the owner picked");
  const line = (h: (typeof hits)[number]) => `- "${h.c.questions[h.qi]!.question.slice(0, 300)}"${url(h)} -> ${h.c.questions[h.qi]!.options[h.oi]} (menu ${why(h.c)}${h.c.card ? `, card ${h.c.card}` : ""})`;
  if (hits.length === 1) return `[Answers to your questions] The owner typed "${text.trim()}" as his pick for a menu that has no buttons any more:\n${line(hits[0]!)}`;
  return `[Possible answers to your questions] The owner typed "${text.trim()}". It fits more than one recent menu that has no buttons any more (newest first); decide which one he means, or ask:\n${hits.slice(0, MENU_MAX_CANDIDATES).map(line).join("\n")}`;
}

/** JEV decisions judge (same API and credential as the router judge in src/router.ts). The text is redacted first. */
export function jevMenuJudge(opts: { keyFn: () => Promise<string>; endpoint?: string; model?: string; fetchFn?: typeof fetch }): MenuJudge {
  const endpoint = opts.endpoint ?? "https://openrouter.ai/api/alpha/decisions";
  const model = opts.model ?? "~typesafe/jev-latest";
  const f = opts.fetchFn ?? fetch;
  let cached: { key: string; at: number } | null = null;
  return async (text, cands) => {
    if (!cached || Date.now() - cached.at > 10 * 60_000) cached = { key: await opts.keyFn(), at: Date.now() };
    const body = {
      model,
      state: { task: "Decide if the owner's message (spoken or typed) answers one of the open questions he was asked, and with which option.", message: redact(text).text.slice(0, 1500) },
      questions: {
        answer: {
          type: "choice",
          criteria: menuChoices(cands),
          instructions: {
            goal: "Pick the option the message clearly gives as its answer.",
            rules: ["Pick none when the message is about something else, asks a question back, puts the question off, or could fit more than one option.", "A plain 'yes'/'I heard it'/'it works' matches the positive option of a yes/no style test question."],
          },
        },
      },
    };
    const res = await f(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${cached.key}` }, body: JSON.stringify(body) });
    if (res.status === 401 || res.status === 403) cached = null;
    if (!res.ok) throw new Error(`decisions HTTP ${res.status}`);
    const j = (await res.json()) as { answers?: { answer?: { choice?: unknown; confidence?: unknown; probabilities?: Record<string, unknown> } } };
    const a = j.answers?.answer;
    const choice = typeof a?.choice === "string" ? a.choice : null;
    if (!choice) return null;
    const p = a?.probabilities?.[choice];
    return { choice, confidence: typeof a?.confidence === "number" ? a.confidence : typeof p === "number" ? p : 0 };
  };
}
