// Card ux-ask-or-bounce (owner pick 2026-11-12, UX audit g-Q): a job reply that asks the owner something
// (a direct question, numbered choices, "what you need to do") but has no ```ask block is never posted as
// prose only. When the bot can build the options itself (listed choices, or a yes/no question) it adds the
// menu; otherwise (an open question, owner steps without choices) the reply is sent back to the job with a
// "use an ask block" notice. A menu lists in ✍️ Needs you like every other open menu.
// Pure functions only; main.ts (terminal replies) and http.ts (/post from a job) do the wiring.

import { isOtherOption, MAX_QUESTION_CHARS, shortLabel } from "./ask.ts";

export const OTHER_OPTION = "✏️ Other (type or dictate a reply)";
export const YES_OPTION = "✅ Yes";
export const NO_OPTION = "❌ No";
/** Question id of a menu the bot built from a prose question. */
export const AUTO_QUESTION_ID = "auto";
/** The job is not bounced again within this window (a job that keeps writing prose gets its text posted as is). */
export const BOUNCE_COOLDOWN_MS = 20 * 60_000;

export type GateResult =
  | { kind: "none" }
  | { kind: "menu"; text: string; question: string; options: string[] }
  | { kind: "bounce"; question: string; why: "open question" | "owner steps" };

const MAX_LABEL = 200;
const MAX_CHOICES = 9; // + Other = 10 buttons

/** Prose the owner reads: no code blocks, quotes, dashboard tail or mirror header. */
function prose(text: string): string[] {
  return text
    .replace(/^ {0,3}(```|~~~)[\s\S]*?^ {0,3}\1[^\n]*$/gm, "")
    .replace(/`[^`\n]*`/g, (c) => c.replace(/\?/g, CODE_Q))
    .split("\n")
    .filter((l) => !/^\s*>/.test(l) && !/^\s*[-*]\s*⚓/.test(l) && !/^🖥️ .*· terminal reply$/u.test(l.trim()));
}

/** A "?" inside inline code (not a question); plain() turns it back. */
const CODE_Q = "\uFF1F";

/** Markdown-free one-line label. */
export function plain(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\(<?[^)>]+>?\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,;:!?])/g, "$1$2")
    .replace(/\s+/g, " ")
    .replace(/\uFF1F/g, "?")
    .trim();
}

/** Text with quoted passages removed: a question inside quotes is something someone said, not a question to the owner. */
const unquoted = (s: string): string => s.replace(/"[^"\n]*"|“[^”\n]*”/g, '""');

/** A whole-line heading or bold title ("**Why?**", "## What changed?") is not a question to the owner. */
const isTitle = (l: string): boolean => /^\s*#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*\s*:?\s*$/.test(l);

const OWNER_Q =
  /\b(you|your|should I|shall I|want me|do I|can I|may I|ok(ay)?( to| with| if)?|which|approve|confirm|go ahead|proceed|prefer|rather)\b/i;
const YES_NO = /^((i|we) (can|could|should|will|shall)|should|shall|do|does|can|could|would|will|is|are|want|ok(ay)?|may|ready|go ahead|proceed|good to|fine to|happy to|any objection)\b/i;
/** Owner steps without a question mark ("what you need to do"). */
const STEPS =
  /\b(what you need to do|i need you to|i need (your|a|an|the) (ok|okay|approval|answer|decision|pick|choice|input|go-ahead|sentence)|needs? your (ok|okay|approval|answer|decision|pick|choice|input|go-ahead|sentence)|you('ll| will)? need to (review|approve|confirm|pick|choose|decide|sign|reply|tell me|answer|enter|tap)\b|please (approve|confirm|pick|choose|decide|tell me|answer)\b|to (unblock (it|this|the \w+)|go ahead)\b[^.\n]{0,40}(:|either\b|,)|let me know (which|whether)|tell me (which|whether|what)|(?:(?<=^\s*(?:(?:[-*•]|\d+[.)])\s+)?)|(?<=[.!?:;]\s+)|(?<=\b(?:you|please)\s+(?:(?:can|could|should|must|need to|have to)\s+)?))(?:pick one|choose (?:one|between))|(it's|it is) your call|your call:)/i;
/**
 * Status lines that only mention owner steps ("nothing needs your decision", "turning it on stays your call: ..."):
 * the negation must be the direct subject or verb of the "need" (review: a negation in another clause, "not
 * finished because it needs your approval", is still an ask), and "stays your call" must offer no choices ("or").
 */
const STEPS_STATUS =
  /\b(nothing|nobody|zero \w+|no (?:owner )?(?:action|decision|input|approval|answer|step|item|card)s?)\s+(?:(?:else|more|here|now|yet|left|today)\s+){0,2}(needs?|requires?)\s+your\b|\b(do|does|did|will|would)\s+not\s+(need|require)\s+your\b|n't\s+(need|require)\s+your\b|\b(stays|remains)\s+your call\b(?![^.!?\n]*\bor\b)(?!\s*:\s*(approve|confirm|pick|choose|decide|tell|let|say|reply|answer|sign)\b)/gi;
/** A line with an owner step outside its status phrases (review r2: a status clause must not hide an ask in another clause). */
const stepLine = (l: string): boolean => {
  const raw = unquoted(l);
  // A lead of ordered steps ("**After you pick one:**") asks nothing itself; bold is stripped only to find it.
  const s = STEP_LEAD.test(plain(raw)) ? plain(raw).replace(STEP_LEAD, " ") : raw;
  return STEPS.test(s.replace(STEPS_STATUS, " "));
};
/** A line ending in ":" that introduces choices ("To unblock it, either:", "Options:", "Pick one:"). */
const CHOICE_CUE = /\b(either|options|choices|pick|choose|which( one)?|one of these)\b[^:.\n]{0,25}:\s*$|\b(either|or)\s*:?\s*$/i;
/**
 * A lead that is only a time clause about an owner action ("After you pick that option:", "Once you approve:")
 * introduces steps to do in order, not choices (owner 2026-12-23). A second clause ("Once you are ready, pick one:",
 * "When you're back — choose:") or choice words ("When you pick one of these:") still offer choices.
 */
const STEP_LEAD =
  /(?:^|[.!?]\s+)(?:and\s+|then\s+)?(?:after|once|when|as soon as)\s+you(?:['’]ve|\s+have)?\s+(?:pick(?:ed)?|choose|chose|chosen|select(?:ed)?|approved?|tap(?:ped)?|click(?:ed)?)\b(?![^.!?]*\b(?:either|or|options|choices|which|between|one of|please)\b|[^.!?]*\s--?\s)[^,;:.!?—–(]*:\s*$/i;
/** Choices are short; a list of long sentences is an explanation. */
const MAX_CHOICE_CHARS = 140;
/** A question that introduces choices (not "How do you stop-loss a LEAP?" followed by the answer). */
const CHOICE_Q = /\b(which|or|pick|choose|prefer|want|should|shall|approve|go with)\b/i;
const ITEM = /^\s{0,3}(?:(\d{1,2})[.)]|\((\d{1,2})\)|([A-Ha-h])[.)]|[-*•]|option\s+[A-H\d]+\s*[:.)-])\s+(?<body>.+)$/i;

type Sentence = { text: string; line: number };

/** Text on the line after the question (an answered question: "Is it down? No, ..."). */
function after(line: string, q: string): string {
  const p = plain(line);
  const at = p.indexOf(q);
  return at < 0 ? "" : p.slice(at + q.length);
}

/** "If you want, ..." / "Also, ..." before a yes/no question. */
const LEAD_IN = /^(if you (want|like|prefer)|also|so|and|or)\s*,?\s*/i;
const ANSWER = /^\W*((yes|no|nope)\s*[,.!:;—–-]|not (really|quite|exactly|yet)\b|(it )?depends\b|because\b|probably\b|maybe\b|partly\b|mostly\b|short answer\b)/i;
/** A label before the question ("Next step: should I deploy?"). */
const LABEL = /^[^:?]{1,40}:\s*/;
/** Closers that ask nothing ("Anything else?", "What would you like next?"). */
const CLOSER = /^(anything else|what (would|do) you (like|want)( me to do)? next|what('s| is) next|any (other |more )?questions|need anything else)\b/i;
/** Yes/no test after a lead-in or label. */
const yesNo = (q: string): boolean => YES_NO.test(q.replace(LABEL, "").replace(LEAD_IN, "")) && !/\bor\b(?! not\b)/i.test(q);

/** The reply answers the question itself: on the same line or the next non-empty line. */
function answered(lines: string[], q: Sentence): boolean {
  if (ANSWER.test(after(lines[q.line]!, q.text))) return true;
  const next = lines.slice(q.line + 1).find((l) => l.trim());
  return !!next && ANSWER.test(plain(next));
}

/** Sentences that end with "?" and speak to the owner, in order. */
function ownerQuestions(lines: string[]): Sentence[] {
  const out: Sentence[] = [];
  const lastLine = lines.findLastIndex((l) => l.trim());
  for (const [i, raw] of lines.entries()) {
    // A bold closing question ("**Should I deploy?**" as the last line) is an ask, not a section title.
    if (isTitle(raw) && !(i === lastLine && i > 0 && /^\s*\*\*/.test(raw))) continue;
    const l = unquoted(raw.replace(ITEM, "$<body>"));
    for (const m of l.matchAll(/[^.!?\n]*\?+(?=[\s*_)\]]|$)/g)) {
      const s = plain(m[0]).replace(/^[-–—:;,\s]+/, "");
      if (s.length < 4 || /^\W*\?/.test(s)) continue;
      // "Questions? Ping me" style or URL query strings are not asks.
      if (/https?:\/\/\S*$/.test(s)) continue;
      if (CLOSER.test(s.replace(LABEL, "")) || (!OWNER_Q.test(s) && !yesNo(s))) continue;
      out.push({ text: s, line: i });
    }
  }
  return out;
}

/**
 * `ok`: short enough for buttons (else the job is asked for a menu). `stepsAsk`: the list is ordered steps, not
 * choices, and this yes/no question follows it.
 */
type Choices = { lead: string; leadLine: number; items: string[]; end: number; ok: boolean; stepsAsk?: Sentence };

/** Lists that offer the owner choices: introduced by a question or a cue ("either:", "options:"), or followed by a question. */
function choiceLists(lines: string[], questions: Sentence[]): Choices[] {
  const out: Choices[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!ITEM.test(lines[i]!)) {
      i++;
      continue;
    }
    const start = i;
    const items: string[] = [];
    // Consecutive items of one list; indented continuation lines (sub-points) are skipped, a blank line ends it
    // unless the next line is another item.
    while (i < lines.length) {
      const l = lines[i]!;
      const m = l.match(ITEM);
      if (m && !/^\s{2,}/.test(l)) items.push(m.groups!.body!);
      else if (!(l.trim() === "" && ITEM.test(lines[i + 1] ?? "")) && !/^\s{2,}\S/.test(l)) break;
      i++;
    }
    let leadLine = start - 1;
    while (leadLine >= 0 && !lines[leadLine]!.trim()) leadLine--;
    const lead = leadLine >= 0 ? lines[leadLine]! : "";
    // The lead is an owner question (not a title like "**What changed?**") or a cue line ending in ":".
    const leadIsCue = leadLine >= 0 && start - leadLine <= 2 && (questions.some((q) => q.line === leadLine && CHOICE_Q.test(q.text)) || CHOICE_CUE.test(plain(unquoted(lead))));
    let after = i;
    while (after < lines.length && !lines[after]!.trim()) after++;
    const nextQ = questions.find((q) => q.line === after && after - i <= 1);
    const askAfter = nextQ && CHOICE_Q.test(nextQ.text) ? nextQ : undefined;
    const short = items.every((x) => plain(x).length <= MAX_CHOICE_CHARS);
    const orJoined = items.length >= 2 && items.slice(0, -1).every((x) => /,?\s+or\s*$/i.test(plain(x)));
    // Steps stay text. A yes/no question after them gets its own Yes/No menu, never the steps as its options.
    const isSteps = STEP_LEAD.test(plain(unquoted(lead))) && !orJoined && (!askAfter || yesNo(askAfter.text));
    const stepsAsk = nextQ && yesNo(nextQ.text) ? nextQ : undefined;
    if (isSteps) {
      if (stepsAsk) out.push({ lead: "", leadLine, items, end: i, ok: false, stepsAsk });
      continue;
    }
    if (items.length >= 2 && (leadIsCue || askAfter || orJoined))
      out.push({ lead: leadIsCue ? lead : "", leadLine, items, end: i, ok: short && items.length <= MAX_CHOICES });
  }
  return out;
}

function label(item: string): string {
  const s = plain(item).replace(/^or\s+/i, "").replace(/[,;]?\s+or\s*$/i, "").replace(/[.;,]\s*$/, "").trim();
  return s.length > MAX_LABEL ? `${s.slice(0, MAX_LABEL - 1).trimEnd()}…` : s;
}

function questionFromLead(lead: string): string {
  const s = plain(lead).replace(/[:\s]+$/, "");
  if (s.endsWith("?")) return s;
  const base = s.replace(/,?\s*(either|or)$/i, "").trim();
  return base ? `${base}: which one?` : "Which one?";
}

function askBlock(question: string, options: string[]): string {
  const q = { id: AUTO_QUESTION_ID, question: question.length > MAX_QUESTION_CHARS ? shortLabel(question, MAX_QUESTION_CHARS) : question, options, multi: false };
  return `\`\`\`ask\n${JSON.stringify({ questions: [q] })}\n\`\`\``;
}

/**
 * Card ux-ask-or-bounce: decide what to do with a job reply. "none": post as is (no ask block needed, or it
 * already has one). "menu": post `text` (the reply plus a generated ```ask block). "bounce": post the reply as
 * is and send it back to the job with bounceNotice().
 */
export function gateOwnerQuestion(text: string): GateResult {
  if (/^ {0,3}```ask\b/m.test(text)) return { kind: "none" };
  const lines = prose(text);
  // The job says its menu is (or will be) posted separately: no second menu.
  if (/(?<!\bno |\bnot a |n't a )\b(menu|buttons?) (below|above)\b|\b(tap|pick|use|press) (one of )?the (buttons?|menu)\b|(?<!n't |not |never )\b(posted|sent|post) (a|the|its|my) (new )?(menu|buttons?)\b/i.test(lines.join("\n")))
    return { kind: "none" };
  // A report that links its already-posted menu ("The question has buttons: [store now, or wait](<discord message>)")
  // has no open choice: building a menu from the report text gave the owner a cut-off report as the question.
  if (LINKED_ASK.test(lines.join("\n"))) return { kind: "none" };
  const questions = ownerQuestions(lines);
  const allLists = choiceLists(lines, questions);
  const lists = allLists.filter((c) => !c.stepsAsk);
  const choices = lists.filter((c) => c.ok);
  const steps = lines.some(stepLine);
  const nearQ = (c: Choices) =>
    questions.find((q) => q.line === c.leadLine && CHOICE_Q.test(q.text)) ?? questions.find((q) => q.line >= c.end && q.line <= c.end + 2 && CHOICE_Q.test(q.text));
  if (choices.length) {
    // The last offer wins (a reply usually ends with the ask). A cue line alone ("Options:") is not enough: the
    // list needs a question to the owner on its lead line or right after it, owner steps, or a lead that speaks to
    // the owner ("You can pick one of:").
    const c = choices.at(-1)!;
    const near = nearQ(c);
    const leadAsks = !!c.lead && /\b(you|your|pick|choose)\b/i.test(c.lead);
    if (near || steps || leadAsks) {
      const question = near?.text ?? (c.lead ? questionFromLead(c.lead) : "Which one?");
      // The bot adds ✏️ Other itself; a listed "Other" would give two buttons with the same id.
      const options = [...new Set(c.items.map(label).filter((o) => o && !isOtherOption(o)))];
      if (options.length >= 2) {
        options.push(OTHER_OPTION);
        return { kind: "menu", text: `${text.trimEnd()}\n\n${askBlock(question, options)}`, question, options };
      }
    }
  }
  // Choices too long or too many for buttons, under an owner question: the job writes the menu.
  const big = lists.filter((c) => !c.ok).map(nearQ).filter((q): q is Sentence => !!q).at(-1);
  if (big) return { kind: "bounce", question: big.text, why: "open question" };
  // A question near the top is usually the owner's own question restated before the answer ("How do you
  // stop-loss a LEAP?"); a job asks at the end. Only the last third (at least the last 4 lines) counts here,
  // and not a question the reply answers itself ("Is this a regression? No, ...").
  const filled = lines.flatMap((l, i) => (l.trim() ? [i] : []));
  const cutoff = filled[Math.min(Math.floor((filled.length * 2) / 3), Math.max(0, filled.length - 4))] ?? 0;
  // A question right after ordered steps counts anywhere: it was asked, not restated.
  const last = questions.filter((q) => (q.line >= cutoff || allLists.some((c) => c.stepsAsk === q)) && !answered(lines, q)).at(-1);
  if (last && yesNo(last.text)) {
    const options = [YES_OPTION, NO_OPTION, OTHER_OPTION];
    return { kind: "menu", text: `${text.trimEnd()}\n\n${askBlock(last.text, options)}`, question: last.text, options };
  }
  // An open question bounces only when it ends its paragraph ("What caused it? The cache was stale." is rhetorical).
  if (last && !after(lines[last.line]!, last.text).trim()) return { kind: "bounce", question: last.text, why: "open question" };
  // Owner steps that talk about a menu rely on a menu posted elsewhere ("waiting on your menu answer").
  if (steps && !/\bmenus?\b/i.test(lines.join("\n"))) {
    const l = lines.find(stepLine)!;
    return { kind: "bounce", question: stepSentence(plain(unquoted(l))), why: "owner steps" };
  }
  return { kind: "none" };
}

/** A Discord message link next to words about its menu: the ask was already posted. */
const LINKED_ASK =
  /\b(question|menu|ask|it|this|that)\b[^\n]{0,80}\b(has|with|got|gets) (the |its |\d+ )?(buttons?|menu|options?)\b[^\n]*https:\/\/(\w+\.)?discord(app)?\.com\/channels\/\d+\/\d+\/\d+|https:\/\/(\w+\.)?discord(app)?\.com\/channels\/\d+\/\d+\/\d+[^\n]{0,20}\b(has|with) (the |its |\d+ )?(buttons?|options)\b/i;

/** Only the sentence that asks for the owner step, cut at a word (never mid-word) when it is still too long. */
function stepSentence(line: string): string {
  const s = line.split(/(?<=[.!?])\s+/).find((x) => STEPS.test(x))?.trim() ?? line;
  if (s.length <= 200) return s;
  return `${s.slice(0, 199).replace(/\s+\S*$/, "")}…`;
}

/** The notice the job gets when its reply asked the owner without an ask block. */
export function bounceNotice(question: string, o: { pane?: string; card?: string } = {}): string {
  const who = [o.pane ? `"pane": "${o.pane}"` : "", o.card ? `"card": "${o.card}"` : ""].filter(Boolean).join(", ");
  return [
    `[Bot notice, not from the owner] Your last reply asked the owner something without an ask block, so the owner got no buttons: "${question.slice(0, 200)}".`,
    `Post that question again as ONE fenced \`\`\`ask JSON block through the bot /post${who ? ` (with ${who} in the body)` : ""}: short option labels, last option "${OTHER_OPTION}". Read the message back and check it has buttons. Do not repeat the rest of your reply.`,
  ].join("\n");
}

/**
 * Card decided-line-reverse-button (owner 2026-11-25, msg 1450000001090519040): an owner-facing /post that names an
 * interaction with no matching control ("🤖 decided … Reverse: reply 'x'", "reply 'yes'", "tap Approve") gave the
 * owner nothing to click. Returns why the text is refused, or null. An ask block, a "menu/buttons below" note or a
 * Discord message link (the control lives there) makes the text fine.
 */
export function falseInteraction(text: string): { kind: "decided-text" | "dead-instruction"; hit: string; fix: string } | null {
  if (/^ {0,3}```ask\b/m.test(text)) return null;
  const body = prose(text).join("\n").replace(/`[^`\n]*`/g, "");
  // Only a hand-typed decided line ("🤖 decided: X"); summaries that mention "Auto-decided" stay allowed.
  const dec = body.match(/^\s*(?:[-*•]\s+)?🤖\s*\**\s*decided\s*:[^\n]{0,60}/im);
  if (dec)
    return {
      kind: "decided-text",
      hit: dec[0].trim().slice(0, 120),
      fix: 'A typed "🤖 decided" line has no ↩️ Reverse button. Post {channel, pane|card, decided: {question, choice, why, sources}} with no text: the bot adds the button.',
    };
  if (/\b(menu|buttons?) (below|above)\b|https:\/\/(\w+\.)?discord(app)?\.com\/channels\/\d+\/\d+\/\d+/i.test(body)) return null;
  // Only an imperative to the owner at the start of a line or sentence ("Reply 'go' to deploy.", "Tap Approve."); reports
  // like "I'll reply 'done'" or "the logs say \"refused\"" pass (review).
  const dead = body.match(
    /(?:^|[.!?:;]\s+)\s*(?:[-*•]\s+)?(?:please\s+)?(?:(?:reply|respond|answer)\s+(?:with\s+)?["'“‘][^"'”’\n]{1,60}["'”’]|(?:tap|click|press)\s+(?:the\s+)?(?:↩️\s*)?(?:approve|reverse|confirm|button)\b)/im,
  );
  if (dead)
    return {
      kind: "dead-instruction",
      hit: dead[0].slice(0, 120),
      fix: "The text tells the owner to reply or tap, but the post has no control. Post the choice as one ```ask block (buttons), or remove the instruction.",
    };
  return null;
}

export const NOT_NOW_OPTION = "⏸️ Not now";

/**
 * A bounce that cannot reach the job (no live job pane, bounced recently, an owner message already waiting)
 * still gives the owner buttons, so it lists in Needs you. Owner 2026-11-15 (msg 1450000000826277888): a menu of only
 * "Not now" + ✏️ Other is no real choice. The menu offers the question's own alternatives ("(an extra rig or a VPS)")
 * when it names two, else ✅ Yes / ❌ No; then ⏸️ Not now and ✏️ Other.
 */
export function fallbackMenu(question: string): string {
  const options = fallbackOptions(question);
  // An open question ("What name …?") has no buttons to pick: say that ✏️ Other is where the answer goes.
  const q = options.length === 2 ? `${question}\n✍️ Open question: press ✏️ Other and type or dictate your answer.` : question;
  return askBlock(q, options);
}
const ALT = /\(([^()]{2,60}?) or ([^()]{2,60}?)\)/i;
const OPEN_Q = /^\W*(what|which|where|when|who|whom|whose|why|how)\b/i;
export function fallbackOptions(question: string): string[] {
  const m = question.match(ALT);
  const cap = (s: string) => { const t = s.trim().replace(/^(an?|the)\s+/i, ""); return (t[0]?.toUpperCase() ?? "") + t.slice(1); };
  const alts = m ? [cap(m[1]!), cap(m[2]!)].filter((o) => o && !isOtherOption(o)) : [];
  if (alts.length === 2 && alts[0] !== alts[1]) return [...alts, NOT_NOW_OPTION, OTHER_OPTION];
  const last = question.split(/(?<=[.!:])\s+/).filter((s) => s.trim()).at(-1) ?? question;
  if (OPEN_Q.test(last)) return [NOT_NOW_OPTION, OTHER_OPTION];
  return [YES_OPTION, NO_OPTION, NOT_NOW_OPTION, OTHER_OPTION];
}

/** How long a gated question counts as already asked in its channel (owner 2026-11-14: "double question"). */
export const REPEAT_WINDOW_MS = 24 * 3_600_000;

const norm = (q: string): string => q.toLowerCase().replace(/[^a-z0-9.]+/g, " ").trim();
const tokens = (q: string): string[] => norm(q).match(/[a-z0-9]+(?:\.[0-9]+)*/g) ?? [];
const numbers = (q: string): Set<string> => new Set(tokens(q).filter((t) => /\d/.test(t)));
/** Each question names a number or version the other does not (PR #41 vs PR #42). One side adding numbers is fine. */
const numbersConflict = (a: string, b: string): boolean => {
  const x = numbers(a);
  const y = numbers(b);
  return [...x].some((n) => !y.has(n)) && [...y].some((n) => !x.has(n));
};

/**
 * True when two gated questions ask the same thing. Questions under 15 words must match exactly after normalising
 * (so "delete" vs "keep the old branch" differ); longer ones (a restated status paragraph) match when >= 80% of the shorter one's words are in the other.
 * Conflicting numbers or versions (PR #41 vs #42, v1.2 vs v1.3) never match.
 */
export function sameQuestion(a: string, b: string): boolean {
  if (numbersConflict(a, b)) return false;
  const x = new Set(tokens(a));
  const y = new Set(tokens(b));
  if (x.size < 15 || y.size < 15) return tokens(a).join(" ") === tokens(b).join(" ");
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / Math.min(x.size, y.size) >= 0.8;
}

export type AskedQuestion = { question: string; at: number; pending?: boolean };

/** True when `question` repeats one already bounced or menu-posted in this channel within REPEAT_WINDOW_MS. */
export function isRepeatQuestion(question: string, recent: AskedQuestion[], now: number): boolean {
  return recent.some((r) => now - r.at < REPEAT_WINDOW_MS && sameQuestion(r.question, question));
}

/**
 * Record a question once it was delivered (menu posted, or bounce queued = pending). A pending bounce that a newer
 * reply dropped from the job queue is forgotten (`dropPending`), so its repeat is asked again.
 */
export function recordAsked(list: AskedQuestion[], question: string, now: number, pending = false): AskedQuestion[] {
  return [...list.filter((r) => now - r.at < REPEAT_WINDOW_MS), { question, at: now, pending }];
}
export function dropPending(list: AskedQuestion[]): AskedQuestion[] {
  return list.filter((r) => !r.pending);
}

export type BounceRoute = { route: "queue" | "menu" | "skip"; why: string };
/** Where a bounce goes: to the job (queue), a fallback menu for the owner, or nowhere (a newer reply came, or the question was already asked). */
export function bounceRoute(o: { stale: boolean; cooling: boolean; live: boolean; ownerWaiting: boolean; repeat?: boolean }): BounceRoute {
  if (o.stale) return { route: "skip", why: "a newer reply came" };
  if (o.repeat) return { route: "skip", why: "same question already asked in this channel" };
  if (o.cooling) return { route: "menu", why: "bounced recently" };
  if (!o.live) return { route: "menu", why: "no live job pane" };
  if (o.ownerWaiting) return { route: "menu", why: "an owner message is waiting for the job" };
  return { route: "queue", why: "job pane live" };
}

/** Channel line under a bounced reply (it becomes a link to the job's next reply once delivered). */
export const BOUNCE_NOTE = "↩️ No menu in this reply: the job gets it back to ask with buttons.";
export const BOUNCE_DELIVERED = "↩️ Sent back to the job to ask with buttons";

// Card egm-visuals-gate (owner rule 2026-11-14): a mirrored reply that names an EGM document but carries no picture
// (src/picturegate.ts) is sent unchanged; the channel gets PICTURE_NOTE and the job gets pictureNotice (B1) through
// the job queue as a "picture" item. Own cooldown, never an owner menu.
export const PICTURE_COOLDOWN_MS = 30 * 60_000;
/** N1. */
export const pictureNote = (doc: string): string => `🖼️ Picture missing for \`${doc}\`; the job was asked to post it.`;
export const PICTURE_DELIVERED = "🖼️ Picture request delivered to the job";
/** B1. */
export function pictureNotice(doc: string, o: { pane?: string; card?: string } = {}): string {
  const who = [o.pane ? `"pane": "${o.pane}"` : "", o.card ? `"card": "${o.card}"` : ""].filter(Boolean).join(", ");
  return `[Bot notice, not from the owner] Your last reply names EGM document ${doc} but carried no picture. Post the picture now with /post (\`files\` field${who ? `; ${who} in the body` : ""}) or a \`\`\`mermaid / \`\`\`chart block.`;
}

/** Mirror route for one reply: "bounce" (note N1 + queue B1), "cooling" (log only) or "none". */
export function pictureBounceRoute(o: { miss: boolean; sent: boolean; pane: boolean; lastAt?: number; now: number }): "none" | "cooling" | "bounce" {
  if (!o.miss || !o.sent || !o.pane) return "none";
  return o.now - (o.lastAt ?? 0) < PICTURE_COOLDOWN_MS ? "cooling" : "bounce";
}
