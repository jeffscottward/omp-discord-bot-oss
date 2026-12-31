// Card ux-ask-or-bounce (owner pick 2026-11-12, UX audit g-Q): a job reply that asks the owner something
// (a direct question, numbered choices, "what you need to do") but has no ```ask block is never posted as
// prose only. When the bot can build the options itself (listed choices, or a yes/no question) it adds the
// menu; otherwise (an open question, owner steps without choices) the reply is sent back to the job with a
// "use an ask block" notice. A menu lists in ✍️ Needs you like every other open menu.
// Pure functions only; main.ts (terminal replies) and http.ts (/post from a job) do the wiring.

import { createHash } from "node:crypto";
import { isOtherOption, MAX_QUESTION_CHARS, shortLabel } from "./ask.ts";

export const OTHER_OPTION = "✏️ Other (type or dictate a reply)";
export const YES_OPTION = "✅ Yes";
export const NO_OPTION = "❌ No";
/**
 * Question id of a menu the bot built from a prose question. Card needsyou-catch-all-questions: one id per question text; a
 * shared id made two different questions of one card look like repeats, so one answer closed the other.
 */
export const autoQuestionId = (question: string): string => `auto-${createHash("sha256").update(question).digest("hex").slice(0, 10)}`;
/** The job is not bounced again within this window (a job that keeps writing prose gets its text posted as is). */
export const BOUNCE_COOLDOWN_MS = 20 * 60_000;

export type GateResult =
  | { kind: "none" }
  | { kind: "menu"; text: string; question: string; options: string[] }
  | { kind: "bounce"; question: string; why: "open question" | "owner steps" };

const MAX_LABEL = 200;
const MAX_CHOICES = 9; // + Other = 10 buttons
/** Stands between a request and the standing rule in one menu question. */
const RULE_LINE = "\n🛡️ ";
/** Longest request part of that question: more loses its middle, never its start or end, so the rule after it always fits. */
const MAX_REQUEST = 3000;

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
const QUOTED = /"[^"\n]*"|“[^”\n]*”/g;
const unquoted = (s: string): string => s.replace(QUOTED, '""');
/** Quoted passages blanked out at the same length: a match position in the masked text is valid in the text itself. */
const masked = (s: string): string => s.replace(QUOTED, (q) => '"'.repeat(q.length));
/** The sentences and ";" clauses of a line, with their quotes. A quoted passage is never split. */
function sentences(l: string): string[] {
  const ends = [...masked(l).matchAll(/(?<=[.!?;][*_]{0,3})\s+/g)];
  return [...ends, null].map((m, i) => l.slice(i ? ends[i - 1]!.index + ends[i - 1]![0].length : 0, m?.index));
}

/** A whole-line heading or bold title ("**Why?**", "## What changed?") is not a question to the owner. */
const isTitle = (l: string): boolean => /^\s*#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*\s*:?\s*$/.test(l);

const OWNER_Q =
  /\b(you|your|should I|shall I|(?:what|who|where|when) should|want me|do I|can I|may I|ok(ay)?( to| with| if)?|which|approve|confirm|go ahead|proceed|prefer|rather)\b/i;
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
/** "I need your API key", "Waiting for your decision": an owner step, unless the line links the message that asks for it. */
const NEEDS_YOURS = /\b(i need your \w+|waiting (for|on) your (ok|okay|approval|answer|decision|pick|choice|input|go-ahead|reply))\b/i;
/** A line with an owner step outside its status phrases (review r2: a status clause must not hide an ask in another clause). */
const stepLine = (l: string): boolean => {
  const raw = unquoted(l);
  if (NEEDS_YOURS.test(raw.replace(STEPS_STATUS, " ")) && !/discord(app)?\.com\/channels\//i.test(raw)) return true;
  // A lead of ordered steps ("**After you pick one:**") asks nothing itself; bold is stripped only to find it.
  const s = STEP_LEAD.test(plain(raw)) ? plain(raw).replace(STEP_LEAD, " ") : raw;
  return STEPS.test(s.replace(STEPS_STATUS, " "));
};
/**
 * Card askgate-policy-statement-menu: "Safety: it tests with fake people only. Erasing a real person needs your
 * approval." states a standing rule, nothing waits. A sentence is a rule only when all of these hold; anything else
 * stays an ask, because a missed ask is worse than an extra menu:
 * - it is only "<class of actions> needs your approval": no "before I continue", no second clause;
 * - the class is general ("erasing a ...", "any ..."): no "the/this/#97/PR 12" that names one pending thing;
 * - a "Safety:"-style label stands before it on the line;
 * - the rest of the reply asks the owner nothing (OWNER_HINT);
 * - the rest names no unfinished work (OPEN_WORK). Only this last check is skipped when the opening line says that the
 *   owner has nothing to do now (NOTHING_TO_DO).
 */
const RULE_LABEL = /^[^\p{L}\d#]*(?:(?:safety|standing|ground|house)(?: (?:rules?|notes?|limits?))?|rules?|policy|guard-?rails?|limits?|boundar(?:y|ies))\s*:\s*/iu;
const RULE_SENTENCE =
  /^(?:(?!(?:any|every|no|some)thing\b|(?:pending|missing|existing|remaining|outstanding|following)\b)\p{L}+ing\s+(?:\S+\s+){0,3}?(?:an?|any|every|each)\s|any(?:thing)?\s)[^,;:()]*?\s(?:needs?|requires?)\s+your\s+(?:ok|okay|approval|go-ahead)(?:\s+(?:first|(?:every|each) time))?[.!;]?$/iu;
/** Words that point at one concrete or waiting thing. */
const POINTS_AT = /\b(the|this|that|these|those|it|its|my|our|both|next|now|still|also|and|but|so|because|them|called|named|second|third|another|last|final)\b|[\d#"]/i;
/** A name inside the sentence ("sending an email to Bob"): one concrete thing. */
const NAMES_ONE = /\s\p{Lu}.*\s(?:needs?|requires?)\s+your\b/u;
/**
 * Checked on the reply without its rules: words that ask the owner for something. They always keep the ask.
 */
const OWNER_HINT =
  /\b(?:approv\w*|ok|okay|go-ahead|sign-off|await\w*|needed|before I|I need|want me to|do you want|waiting on your?|give me|let me know|tell me|confirm|a yes|yes or no|you (?:must )?decide|up to you|over to you|your (?:call|turn|action|decision)|say the word|open question|please|a decision|your answer)\b|\b(?:if|once|when|until|after|before|needs?|from|for) your?\b/i;
/**
 * "Reply yes", `Reply "go"`, "Reply with **erase**": the owner must answer with a word. A quoted or marked word counts
 * whatever it is, because unquoted() has already emptied it (`Reply ""`). `The logs say "x"` matches too; that only
 * keeps a menu next to a rule, and the menu shows every sentence that matched.
 */
const ANSWER_WITH =
  /\b(?:reply|respond|answer|say|type|send|write|enter|tap|press)(?: (?:back|here|now|just|only|with|by typing|to this message|in this (?:thread|channel)|either|exactly|simply|below|me|single|an?|the|word)){0,5}(?:[:,] ?| )(?:(?:yes|go)\b|["“'‘`*_])/i;
/** Work that stopped, waits, comes next or was only prepared: the rule may be about that work, so it stays an ask. */
const OPEN_WORK =
  /\b(?:wait(?:s|ing|ed)?|stop(?:s|ped)?|halt(?:s|ed)?|paus(?:e|es|ed|ing)|hold(?:ing)?|held|parked|stuck|block(?:s|ed|ers?|ing)?|unblock|pending|ready|remaining|left|skip(?:s|ped)?|cannot|still open|next|then|recommend\w*|suggest\w*|propos\w*|plan(?:s|ned|ning)?|must|should|to finish|dry[- ]run|drafts?|drafted|prepared|built and tested|as soon as|until then|open item|to do|I will|I['’]ll)\b|\b(?:can|could|did|have|has|won|do|does|is|was)n?['’]t\b|\b(?:can|could|did|have|has|will|do|does|is|was) not\b|\bnot (?:yet|started|deployed|live|run|done|dropped|continue|proceed|going)\b/i;
/**
 * The opening line tells the owner that nothing waits for them ("The job is started. You do not need to do anything
 * now:"): open work in the reply belongs to a job. The reported reply also said "Next: wait for the job's report".
 * A quoted passage before it counts as one mark, whatever its length (masked()).
 * Only a whole sentence that ends in "now" counts: "nothing for you to do" about one item or a later time does not.
 */
const NOTHING_TO_DO =
  /(?:^|[.!?])(?:"+(?!")|[^\p{L}\d.!?"]){0,12}(?:you (?:do not|don['’]t) (?:need|have) to do anything|(?:there is |there['’]s )?nothing (?:for you to do|(?:is )?(?:needed|required) from you))(?: right)? now[*_]{0,3}\s*(?:[.!:]|$)/iu;
/**
 * What the reply still asks without its rules: every line that may ask the owner ("The tests are ok." can stand before
 * the real request), with the line or list around it, because that can name the action ("I will drop the old table." /
 * "Reply "go" to start."). A part of a list would make the approval look smaller than it is. "" when it only names open
 * work that may be the owner's, null when it asks nothing.
 */
function hintsAtAsk(unruled: string[]): string | null {
  const rest = unruled.filter((l) => l.trim());
  const nothingNow = !!rest[0] && !ITEM.test(rest[0]) && NOTHING_TO_DO.test(unquoted(rest[0]));
  const lead = nothingNow ? NOTHING_TO_DO.exec(masked(rest[0]!)) : null;
  if (lead) rest[0] = `${rest[0]!.slice(0, lead.index)}. ${rest[0]!.slice(lead.index + lead[0].length)}`;
  // Also without markdown marks: "Reply **yes**", "a **yes** from you".
  const asks = (l: string): boolean => [unquoted(l), plain(unquoted(l))].some((x) => OWNER_HINT.test(x) || ANSWER_WITH.test(x));
  // Around a request: its whole line, the line before it (a list there with its lead line) and a list after its ":".
  const under = (l: string | undefined): boolean => !!l && (ITEM.test(l) || /^\s{2,}\S/.test(l));
  const whole = new Set<number>();
  for (const [i, l] of rest.entries()) {
    if (!asks(l)) continue;
    let from = i - 1;
    while (from > 0 && (under(rest[from]) || /^\s*#/.test(rest[from]!))) from--;
    let to = i;
    if (/:[*_\s]*$/.test(l)) while (under(rest[to + 1])) to++;
    for (let k = Math.max(from, 0); k <= to; k++) whole.add(k);
  }
  if (whole.size) {
    const show = (lines: string[]): string =>
      [...new Set(lines.map((l) => plain(l.replace(ITEM, "$<body>")).replace(/^[^\p{L}\d"“(]+/u, "")).filter(Boolean))]
        .map((x, i, all) => (i === all.length - 1 || /[.!?:;]$/.test(x) ? x : `${x}.`))
        .join(" ");
    let said = show(rest.filter((_, i) => whole.has(i)));
    // Too long: the lines around the requests go first, so they cannot push a request out.
    if (said.length > MAX_REQUEST) said = show(rest.filter(asks));
    return said.length <= MAX_REQUEST ? said : `${said.slice(0, MAX_REQUEST / 2)} … ${said.slice(-MAX_REQUEST / 2)}`;
  }
  return !nothingNow && rest.some((l) => OPEN_WORK.test(unquoted(l))) ? "" : null;
}
/** The line without the sentences that only state a standing rule. */
function withoutRules(l: string): string {
  let ruled = false;
  let cut = false;
  const kept = sentences(l.replace(ITEM, "$<body>")).filter((piece) => {
    const s = plain(unquoted(piece)).replace(/[*_]/g, "").trim();
    if (RULE_LABEL.test(s)) ruled = true;
    const body = s.replace(RULE_LABEL, "");
    const isRule = ruled && RULE_SENTENCE.test(body) && !POINTS_AT.test(body) && !NAMES_ONE.test(body);
    cut ||= isRule;
    return !isRule;
  });
  return cut ? kept.join(" ") : l;
}
/** A line ending in ":" that introduces choices ("To unblock it, either:", "Options:", "Pick one:"). */
const CHOICE_CUE = /\b(either|options|choices|pick|choose|which( one)?|one of these)\b[^:.\n]{0,25}:\s*$|\b(either|or)\s*:?\s*$/i;
/**
 * A lead that is only a time clause about an owner action ("After you pick that option:", "Once you approve:")
 * introduces steps to do in order, not choices (owner 2026-12-23). A second clause ("Once you are ready, pick one:",
 * "When you're back — choose:") or choice words ("When you pick one of these:") still offer choices.
 * Card askgate-steps-after-choice-false-question: a condition on one choice ('If you choose "Merge and deploy":',
 * "If you approve, I will:") does the same. "If you choose:", "If you pick just one:" and "If you pick a time:" name no choice, so
 * they stay a cue.
 */
const STEP_LEAD =
  /(?:^\W*|[.!?]\s+)(?:(?:and|then|next),?\s+)?(?:after|once|when|as soon as|if(?!\s+you\s+(?:pick|choose|select)(?:\s*[:,]|\s+(?:from\b|an?\b(?!\s*[:,(])|option\s*:)|[^:,.!?"]*\b(?:one|two|three|any|some|\d+\s+of|these|those|among|below|here|whichever|whatever|best|right|following|option\s+that|another|other|else|your?)\b)))\s+you(?:['’]ve|\s+have)?\s+(?:pick(?:ed)?|choose|chose|chosen|select(?:ed)?|approved?|tap(?:ped)?|click(?:ed)?)\b(?![^.!?]*\b(?:either|or|options|choices|which|between|one of|please)\b|[^.!?]*\s--?\s)[^,;:.!?—–(]*(?:\(recommended\)\s*)?(?:,\s*(?:then|(?:then\s+)?(?:I|we|it|the job|the bot|(?:the|next) steps|this|these)\b(?:['’]ll)?(?:\s+(?:will|would|are|then|do|does|run|take|this|these|the|following|next|steps|follow|happens?|in\s+order))*)\s*)?:\s*$/i;
/** A step lead that is a condition: the choice it names is still open, or its menu is posted elsewhere. */
const IF_LEAD = /\bif\s+you\b[^.!?]*$/i;
/** "A) canary", "- **Option 1** (recommended): ...": labelled alternatives, never steps in order. */
const LABELLED = /^(?:\d{1,2}[.)]\s+)?(?:[-*•]\s+)?(?:\([A-H]\)|(?:option\s+[A-H\d]+|[A-H])(?:\s*\([^()]*\))?\s*[:.)–—-])\s/i;
/** A title over the choices ("**Options**", "## Your decision"), not over a report ("## Options considered"). */
const CHOICE_TITLE = /^\W*(?:(?:your\s+)?(?:options|choices)|your\s+(?:decision|choice))\W*$/i;
/** A title question to the owner ("**What should I do?**"), not a section title ("**Which files changed?**"). */
const ASKS_OWNER = /\b(?:you|should I|shall I|can I|may I)\b/i;
/** Choices are short; a list of long sentences is an explanation. */
const MAX_CHOICE_CHARS = 140;
/** A question that introduces choices (not "How do you stop-loss a LEAP?" followed by the answer). */
const CHOICE_Q = /\b(which|or|pick|choose|prefer|want|should|shall|approve|go with)\b/i;
const ITEM = /^\s{0,3}(?:(\d{1,2})[.)]|\((\d{1,2})\)|([A-Ha-h])[.)]|[-*•]|option\s+[A-H\d]+\s*[:.)-])\s+(?<body>.+)$/i;

type Sentence = { text: string; line: number };

/** Text on the line after the question (an answered question: "Is it down? No, ..."). */
function textAfter(line: string, q: string): string {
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
  if (ANSWER.test(textAfter(lines[q.line]!, q.text))) return true;
  const next = lines.slice(q.line + 1).find((l) => l.trim());
  return !!next && ANSWER.test(plain(next));
}

const toOwner = (q: Sentence): boolean => ASKS_OWNER.test(q.text);
/** Still open: not answered, and not rhetorical ("What changed for you? The cache is faster."). */
const pending = (lines: string[], q: Sentence): boolean =>
  !answered(lines, q) && (yesNo(q.text) || CHOICE_Q.test(q.text) || !textAfter(lines[q.line]!, q.text).trim());

/** The reply has steps under an 'If you choose "X":' lead: something in it is offered to the owner. */
const hasIfSteps = (lines: string[]): boolean =>
  lines.some((l, i) => {
    const cue = plain(unquoted(l));
    return IF_LEAD.test(cue) && STEP_LEAD.test(cue) && ITEM.test(lines.slice(i + 1).find((x) => x.trim()) ?? "");
  });

/** Sentences that end with "?" and speak to the owner, in order. `offered` (see gateOwnerQuestion): titles count too. */
function ownerQuestions(lines: string[], offered: boolean): Sentence[] {
  const out: Sentence[] = [];
  const lastLine = lines.findLastIndex((l) => l.trim());
  for (const [i, raw] of lines.entries()) {
    // A bold closing question ("**Should I deploy?**" as the last line) is an ask, not a section title.
    const title = isTitle(raw) && !(i === lastLine && i > 0 && /^\s*\*\*/.test(raw));
    if (title && !offered) continue;
    const l = unquoted(raw.replace(ITEM, "$<body>").replace(/^\s*#+\s+/, ""));
    for (const m of l.matchAll(/[^.!?\n]*\?+(?=[\s*_)\]]|$)/g)) {
      const s = plain(m[0]).replace(/^[-–—:;,\s]+/, "");
      if (s.length < 4 || /^\W*\?/.test(s)) continue;
      // "Questions? Ping me" style or URL query strings are not asks.
      if (/https?:\/\/\S*$/.test(s)) continue;
      if (CLOSER.test(s.replace(LABEL, "")) || (!OWNER_Q.test(s) && !yesNo(s))) continue;
      if (title && !(ASKS_OWNER.test(s) && (yesNo(s) || CHOICE_Q.test(s)))) continue;
      out.push({ text: s, line: i });
    }
  }
  return out;
}

/**
 * `ok`: short enough for buttons (else the job is asked for a menu). `stepsAsk`: the list is ordered steps, not
 * choices, and this question belongs to it: a yes/no question after it, or an owner question before an "If you ...:" lead.
 */
type Choices = { lead: string; leadLine: number; items: string[]; end: number; ok: boolean; stepsAsk?: Sentence };

/** Lists that offer the owner choices: introduced by a question or a cue ("either:", "options:"), or followed by a question. */
function choiceLists(lines: string[], questions: Sentence[], offered: boolean): Choices[] {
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
    const leadIsCue = leadLine >= 0 && start - leadLine <= 2 && (questions.some((q) => q.line === leadLine && CHOICE_Q.test(q.text)) || CHOICE_CUE.test(plain(unquoted(lead))) || (offered && isTitle(lead) && CHOICE_TITLE.test(lead)));
    let after = i;
    while (after < lines.length && !lines[after]!.trim()) after++;
    const nextQ = questions.find((q) => q.line === after && after - i <= 1);
    const askAfter = nextQ && CHOICE_Q.test(nextQ.text) ? nextQ : undefined;
    const short = items.every((x) => plain(x).length <= MAX_CHOICE_CHARS);
    const orJoined = items.length >= 2 && items.slice(0, -1).every((x) => /,?\s+or\s*$/i.test(plain(x)));
    // Steps stay text. A yes/no question after them gets its own Yes/No menu, never the steps as its options.
    const cue = plain(unquoted(lead));
    const isIf = IF_LEAD.test(cue);
    // 'If you choose "Merge":' names its choice, so no question after it can be about the steps.
    const named = isIf && (cue.split(/[.!?]/).at(-1)!.split(/\bif\s+you\b/i).at(-1) ?? "").includes('""');
    // Without a quoted choice, only a numbered list is read as steps: bullets may be the alternatives.
    // "Pick 1 or 2." counts for this list only when no other choices stand above it and its last number is the last item.
    const picked = !out.length && Number(PICK_NUMBER.exec(plain(lines[after] ?? "").replace(/["“”]/g, ""))?.[1]) === items.length;
    const inOrder = !isIf || (!LABELLED.test(plain(lines[start]!)) && (named || /^\s*\d/.test(lines[start]!)) && !picked);
    const isSteps = STEP_LEAD.test(cue) && !orJoined && inOrder && (!askAfter || yesNo(askAfter.text) || named);
    // "Do you want me to merge it? ... If you choose "Merge": 1. 2. 3.": the steps push the open question up the reply.
    // A side question that goes on ("Which file holds the queue? It is queue.json.") is no offer.
    const near = (q: Sentence): boolean => q.line <= leadLine || (q.line >= i && q.line <= i + 4);
    const around = offered && isIf ? questions.filter((q) => near(q) && pending(lines, q) && (toOwner(q) || !textAfter(lines[q.line]!, q.text).trim())) : [];
    const stepsAsk = around.findLast(toOwner) ?? (nextQ && pending(lines, nextQ) && (yesNo(nextQ.text) || askAfter) ? nextQ : around.at(-1));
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
  const s = plain(lead).replace(/^#+\s+/, "").replace(/[:\s]+$/, "");
  if (s.endsWith("?")) return s;
  const base = s.replace(/,?\s*(either|or)$/i, "").trim();
  return base ? `${base}: which one?` : "Which one?";
}

function askBlock(question: string, options: string[]): string {
  const q = { id: autoQuestionId(question), question: question.length > MAX_QUESTION_CHARS ? shortLabel(question, MAX_QUESTION_CHARS) : question, options, multi: false };
  return `\`\`\`ask\n${JSON.stringify({ questions: [q] })}\n\`\`\``;
}

/**
 * Card ux-ask-or-bounce: decide what to do with a job reply. "none": post as is (no ask block needed, or it
 * already has one). "menu": post `text` (the reply plus a generated ```ask block). "bounce": post the reply as
 * is and send it back to the job with bounceNotice().
 */
export function gateOwnerQuestion(text: string): GateResult {
  const gate = gateAt(text, false);
  // Steps under 'If you choose "X":' show that the reply offers something. Titles, "Options:" and questions far from the
  // end count as that offer only when the reply has no other ask, so they never replace a real one.
  return gate.kind === "none" && hasIfSteps(prose(text)) ? gateAt(text, true) : gate;
}

function gateAt(text: string, offered: boolean): GateResult {
  if (/^ {0,3}```ask\b/m.test(text)) return { kind: "none" };
  const lines = prose(text);
  // The job says its menu is (or will be) posted separately: no second menu.
  if (/(?<!\bno |\bnot a |n't a )\b(menu|buttons?) (below|above)\b|\b(tap|pick|use|press) (one of )?the (buttons?|menu)\b|(?<!n't |not |never )\b(posted|sent|post) (a|the|its|my) (new )?(menu|buttons?)\b/i.test(lines.join("\n")))
    return { kind: "none" };
  // A report that links its already-posted menu ("The question has buttons: [store now, or wait](<discord message>)")
  // has no open choice: building a menu from the report text gave the owner a cut-off report as the question.
  if (LINKED_ASK.test(lines.join("\n")) || ANSWER_IN_LINK.test(lines.join("\n"))) return { kind: "none" };
  const questions = ownerQuestions(lines, offered);
  const allLists = choiceLists(lines, questions, offered);
  const lists = allLists.filter((c) => !c.stepsAsk);
  const withSteps = (q: Sentence): boolean => allLists.some((c) => c.stepsAsk === q);
  // A bare "Options:" is the offer, unless a "Do you want me to ...?" stands with the steps.
  const bareCue = offered && !questions.some((q) => withSteps(q) && yesNo(q.text) && toOwner(q));
  const choices = lists.filter((c) => c.ok);
  const unruled = lines.map(withoutRules);
  // The rule stays an ask when the rest hints at open work, unless the rest has its own ask (then that one is asked).
  const hint = hintsAtAsk(unruled);
  const ruleAsks = hint !== null && !unruled.some(stepLine);
  const stepLines = ruleAsks ? lines : unruled;
  const steps = stepLines.some(stepLine);
  const nearQ = (c: Choices) =>
    questions.find((q) => q.line === c.leadLine && CHOICE_Q.test(q.text)) ?? questions.find((q) => q.line >= c.end && q.line <= c.end + 2 && CHOICE_Q.test(q.text));
  if (choices.length) {
    // The last offer wins (a reply usually ends with the ask). A cue line alone ("Options:") is not enough: the
    // list needs a question to the owner on its lead line or right after it, owner steps, or a lead that speaks to
    // the owner ("You can pick one of:").
    const c = choices.at(-1)!;
    const near = nearQ(c);
    const leadAsks = !!c.lead && (bareCue || /\b(you|your|pick|choose)\b/i.test(c.lead));
    // A rule still counts here: dropping it must not take the menu away from a separate choice list.
    if (near || lines.some(stepLine) || leadAsks) {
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
  // A question that belongs to ordered steps counts anywhere: it was asked, not restated.
  const open = questions.filter((q) => (q.line >= cutoff || withSteps(q)) && !answered(lines, q));
  // A side question lower down ("Is it safe? The tests pass.") does not hide the one that belongs to the steps.
  const lowest = open.at(-1);
  const last =
    lowest && pending(lines, lowest) && toOwner(lowest)
      ? lowest
      : (open.findLast((q) => withSteps(q) && toOwner(q)) ?? (lowest && !pending(lines, lowest) ? open.findLast(withSteps) : undefined) ?? lowest);
  if (last && yesNo(last.text)) {
    const options = [YES_OPTION, NO_OPTION, OTHER_OPTION];
    return { kind: "menu", text: `${text.trimEnd()}\n\n${askBlock(last.text, options)}`, question: last.text, options };
  }
  // An open question bounces only when it ends its paragraph ("What caused it? The cache was stale." is rhetorical).
  if (last && (withSteps(last) || !textAfter(lines[last.line]!, last.text).trim())) return { kind: "bounce", question: last.text, why: "open question" };
  // Owner steps that talk about a menu rely on a menu posted elsewhere ("waiting on your menu answer").
  if (steps && !/\bmenus?\b/i.test(lines.join("\n"))) {
    const l = stepLines.find(stepLine)!;
    const step = stepSentence(plain(unquoted(l)));
    // The menu names the request before the rule: "Yes" to the rule alone would approve more than the job asked. The rule
    // stays, and stays last: the decider's owner-only words and the Yes / No buttons (fallbackOptions) come from it.
    return { kind: "bounce", question: ruleAsks && hint ? `${hint}${RULE_LINE}${step}` : step, why: "owner steps" };
  }
  return { kind: "none" };
}

/** A Discord message link next to words about its menu: the ask was already posted. */
const LINKED_ASK =
  /\b(question|menu|ask|it|this|that)\b[^\n]{0,80}\b(has|with|got|gets) (the |its |\d+ )?(buttons?|menu|options?)\b[^\n]*https:\/\/(\w+\.)?discord(app)?\.com\/channels\/\d+\/\d+\/\d+|https:\/\/(\w+\.)?discord(app)?\.com\/channels\/\d+\/\d+\/\d+[^\n]{0,20}\b(has|with) (the |its |\d+ )?(buttons?|options)\b/i;

/**
 * "Choose an option in the [merge question for MR 413](<discord message>)": the reply sends the owner to its open menu.
 * The link text must name a question or menu, so a link to other evidence never hides an ask. The verb must start the
 * sentence: "I got your answer in the [merge question](...)" tells about a closed menu, and a new question may follow.
 */
const ANSWER_IN_LINK =
  /(?:^|[.!?:;])[^\p{L}\d\n]{0,12}(?:(?:please|then|now)\s+)?(?:choose|pick|select|tap|press|click|answer)\b[^\n.!?]{0,120}?\b(?:in|on|under) (?:the |this |that |its |my )?\[[^\]\n]{0,80}\b(?:question|menu|buttons?)\b[^\]\n]{0,80}\]\(<?https:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/\d+\/\d+\/\d+/imu;
/** "Pick 1 or 2." right after a list (the group is the last number): its items are choices, whatever its lead says. */
const PICK_NUMBER = /\b(?:pick|choose|select|reply|answer|tap)\b[^\n.!?]{0,30}\b\d{1,2}(?:\s*,\s*\d{1,2})*,?\s*(?:or|\/)\s*(\d{1,2})\b/i;

/** Only the sentence that asks for the owner step, cut at a word (never mid-word) when it is still too long. */
function stepSentence(line: string): string {
  const s = line.split(/(?<=[.!?])\s+/).find((x) => STEPS.test(x) || NEEDS_YOURS.test(x))?.trim() ?? line;
  if (s.length <= 200) return s;
  return `${s.slice(0, 199).replace(/\s+\S*$/, "")}…`;
}

/** The notice the job gets when its reply asked the owner without an ask block. */
export function bounceNotice(question: string, o: { pane?: string; card?: string } = {}): string {
  const who = [o.pane ? `"pane": "${o.pane}"` : "", o.card ? `"card": "${o.card}"` : ""].filter(Boolean).join(", ");
  return [
    `[Bot notice, not from the owner] Your last reply asked the owner something without an ask block: "${question.slice(0, 200)}". The bot added a basic menu for it.`,
    `If you can offer better choices, post the same question again as ONE fenced \`\`\`ask JSON block through the bot /post${who ? ` (with ${who} in the body)` : ""}: short option labels, last option "${OTHER_OPTION}". It replaces the basic menu. Read the message back and check it has buttons. Do not repeat the rest of your reply.`,
  ].join("\n");
}

/**
 * Card decided-line-reverse-button (owner 2026-11-25, msg 1450000001124073472): an owner-facing /post that names an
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
 * still gives the owner buttons, so it lists in Needs you. Owner 2026-11-15 (msg 1450000000859832320): a menu of only
 * "Not now" + ✏️ Other is no real choice. The menu offers the question's own alternatives ("(an extra rig or a VPS)")
 * when it names two, else ✅ Yes / ❌ No; then ⏸️ Not now and ✏️ Other.
 */
export function fallbackMenu(question: string): string {
  const options = fallbackOptions(question);
  // An open question ("What name …?") has no buttons to pick: say that ✏️ Other is where the answer goes.
  const q = options.length === 2 ? `${question}\n✍️ Open question: press ✏️ Other and type or dictate your answer.` : question;
  return askBlock(q, options);
}
/**
 * Card needsyou-catch-all-questions (owner 2026-12-23): the text to post, with a menu whenever it asks the owner in plain
 * text. `ownerFact`: only the owner knows the answer (a chat channel), so the auto-decider must not answer it.
 */
export function withOwnerMenu(text: string, o: { ownerFact?: boolean } = {}): { text: string; gate: GateResult } {
  const gate = gateOwnerQuestion(text);
  const out = gate.kind === "menu" ? gate.text : gate.kind === "bounce" ? `${text.trimEnd()}\n\n${fallbackMenu(gate.question)}` : text;
  return { gate, text: o.ownerFact && gate.kind !== "none" ? out.replace(/"multi":false\}\]\}\n```$/, '"multi":false,"gate":"owner-fact"}]}\n```') : out };
}
/** The question a bot-built menu asks, without the "press Other" line. */
export const autoQuestionText = (question: string): string => question.split("\n✍️")[0]!;
const ALT = /\(([^()]{2,60}?) or ([^()]{2,60}?)\)/i;
const OPEN_Q = /^\W*(what|which|where|when|who|whom|whose|why|how)\b/i;
export function fallbackOptions(question: string): string[] {
  // Under a request the rule alone decides: "The tests are ok (unit or browser)." or "When you approve, ..." is no choice.
  question = question.split(RULE_LINE).at(-1)!;
  const m = question.match(ALT);
  const cap = (s: string) => { const t = s.trim().replace(/^(an?|the)\s+/i, ""); return (t[0]?.toUpperCase() ?? "") + t.slice(1); };
  const alts = m ? [cap(m[1]!), cap(m[2]!)].filter((o) => o && !isOtherOption(o)) : [];
  if (alts.length === 2 && alts[0] !== alts[1]) return [...alts, NOT_NOW_OPTION, OTHER_OPTION];
  const last = question.split(/(?<=[.!:])\s+/).filter((s) => s.trim()).at(-1) ?? question;
  if (OPEN_Q.test(last)) return [NOT_NOW_OPTION, OTHER_OPTION];
  return [YES_OPTION, NO_OPTION, NOT_NOW_OPTION, OTHER_OPTION];
}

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
  // The words of a shared rule make two different requests look alike, so "request + rule" must match exactly.
  if (a.includes(RULE_LINE) || b.includes(RULE_LINE)) return [a, b].map((q) => q.toLowerCase().replace(/\s+/g, " ").trim()).every((q, _, all) => q === all[0]);
  const x = new Set(tokens(a));
  const y = new Set(tokens(b));
  if (x.size < 15 || y.size < 15) return tokens(a).join(" ") === tokens(b).join(" ");
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return common / Math.min(x.size, y.size) >= 0.8;
}

/** Channel line under a bounced reply (it becomes a link to the job's next reply once delivered). */
export const BOUNCE_NOTE = "↩️ This reply had no choices: the job can post a better menu.";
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
