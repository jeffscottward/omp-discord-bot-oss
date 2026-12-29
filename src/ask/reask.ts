import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isCardGateQuestion, leadCardId } from "./card-gate.ts";

// Owner 2026-10-31 (card no-reask-answered): a session must not ask the owner again what the owner already
// answered. Before a menu is posted, each question is compared with the questions answered in the last 7 days
// in any channel. The check uses topic words of the question, its options and their descriptions (not exact
// text): a re-ask after a new CI run has other numbers and wording but the same topic.

/**
 * Question ids the ask parser sets when the job gives none (`q1`, `q2`, `q1_` for a repeated id). Every other id is a
 * stable id: the job chose it for one decision.
 */
export const GENERIC_QUESTION_ID = /^q\d+_*$/;

/** One question the owner answered, as kept by the ask store. */
export interface AnsweredQuestion {
  /** Question id of the menu (AskQuestion.id), when known. */
  id?: string;
  question: string;
  options: string[];
  descriptions?: string[];
  /** Picked options or "Other: …" text; empty when the owner answered by reply or reaction. */
  answer: string[];
  channelId: string;
  messageId?: string;
  answeredAt: number;
  /** Tracker card that posted the menu (/post body `card`), when known. */
  card?: string;
}

export interface ReaskMatch {
  earlier: AnsweredQuestion;
  score: number;
}

export const REASK_WINDOW_MS = 7 * 24 * 3_600_000;
/** Jaccard score of topic words that counts as the same question. */
export const REASK_MIN_SCORE = 0.2;
/** Shared topic words needed in addition to the score (short questions must not match on 2 words). */
export const REASK_MIN_SHARED = 5;
/** With the same card id in both questions, a weaker topic match is enough. */
export const REASK_CARD_SCORE = 0.12;
/** Shared topic words of the options (with descriptions): the same question offers the same kind of answers. */
export const REASK_MIN_OPTION_SHARED = 3;
/**
 * Card reask-false-match (2026-11-01): a new question on the same topic ("Vertex Autopilot key: how should it be
 * created?") shares topic words with an answered one ("turn on the Autopilot tick timer?") but asks another thing
 * and offers other answers. The question text alone (its intent) and the option set must each match too.
 */
export const REASK_MIN_QUESTION_SHARED = 3;
export const REASK_MIN_QUESTION_SCORE = 0.2;
export const REASK_MIN_OPTION_SCORE = 0.15;
/**
 * Card reask-false-match-2 (2026-11-02): descriptions of two sizing questions share words ("loss", "size", "stop",
 * "spread") although the buttons offer other answers ("$10k max loss" vs "Full value counts as the loss"). The
 * button labels alone must match too (true repeat "artifact quota": 3 shared label words). One shared word is never
 * enough ("Merge"/"Wait" vs "Merge"/"Rebase"). Empty label words on one side only (Yes/No vs "Yes, merge") never match.
 */
export const REASK_MIN_LABEL_SHARED = 3;
export const REASK_MIN_LABEL_SCORE = 0.25;

const STOP = new Set(
  ("a an and are as at be been but by can do does done for from has have how i if in into is it its me my no not now of on only or our " +
    "out should so that the their them then there these they this to too us was we what when which who why will with you your yes " +
    "other type dictate reply tap number recommended option options choose pick all any one two three four after before about need needs new")
    .split(" "),
);

/** Light stem: plural and verb endings, so "artifacts"/"artifact" and "deleting"/"delete" meet. */
function stem(w: string): string {
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3);
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2);
  else if (w.length > 4 && w.endsWith("es") && !w.endsWith("ses")) w = w.slice(0, -2);
  else if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  if (w.length > 4 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b(?!:\S)/gi;

/** Lowercase email addresses named in text, excluding URLs, SSH/git remotes (`git@…`, `user@host:path`), and `.ts.net` hosts. */
export function emails(text: string): Set<string> {
  const noUrls = text.replace(/https?:\/\/\S+/g, " ");
  const out = new Set<string>();
  for (const raw of noUrls.match(EMAIL_RE) ?? []) {
    const addr = raw.toLowerCase();
    if (addr.startsWith("git@") || addr.endsWith(".ts.net")) continue;
    out.add(addr);
  }
  return out;
}

/** Topic words of a question with its options and descriptions. Numbers and URLs are dropped; emails stay atomic tokens. */
export function topicWords(question: string, options: string[] = [], descriptions: string[] = []): Set<string> {
  const noUrls = [question, ...options, ...descriptions].join(" ").toLowerCase().replace(/https?:\/\/\S+/g, " ");
  const foundEmails = emails(noUrls);
  const text = noUrls.replace(EMAIL_RE, (m) => (foundEmails.has(m.toLowerCase()) ? " " : m));
  const out = new Set<string>(foundEmails);
  for (const raw of text.split(/[^a-z]+/)) {
    if (raw.length < 3 || STOP.has(raw)) continue;
    const w = stem(raw);
    if (w.length >= 3 && !STOP.has(w)) out.add(w);
  }
  return out;
}

/** Chief card ids named in the text: kebab-case words with 2+ parts (e.g. "ci-speed-audit"). */
export function cardIds(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g) ?? []).filter((x) => /[a-z]{3}/.test(x)));
}

export function similarity(a: Set<string>, b: Set<string>): { score: number; shared: number } {
  let shared = 0;
  for (const w of a) if (b.has(w)) shared++;
  const union = a.size + b.size - shared;
  return { score: union ? shared / union : 0, shared };
}

// Owner 2026-10-31 (card noreask-clarify): an owner reply that asks back ("what do you mean", "which one?", "I'm
// confused about the context") is a clarification request, not an answer. The question stays open: a later menu
// that asks it again (after the session explains) must post. A false "answer" here blocks the question for 7 days;
// a false "clarification" only lets one menu post again, so unclear text with a question counts as clarification.
const CLARIFY_PHRASE =
  /\b(?:no idea|i(?: a|')?m (?:lost|not sure what)|(?:don'?t|do not|didn'?t|did not) (?:understand|get it|follow|know what)|not sure what (?:you|this|it|that)|what do(?:es)? (?:you|this|that|it) mean|what (?:is|was) (?:this|that|it) (?:about|for)|what are you asking|what(?:'s| is) the (?:question|context)|which one|(?:what|which) context|(?:more|some|missing) context(?=\s*(?:\?|please\b|first\b|$))|no context|context (?:of|for|behind) (?:the|this|that) question|need (?:more |some |the )?context|remind me what|what did i (?:send|say|ask|write|mean)|(?:please|can you|could you|would you) (?:explain|clarify|elaborate)|^(?:explain|clarify|elaborate)|huh)\b/i;
/** Text that answers the menu outright: a pick, yes/no, or a direct order. */
const ANSWER_LEAD =
  /^(?:yes|yeah|yep|yup|no(?! idea| context)|nope|nah|ok|okay|sure|fine|approved?|go(?: ahead)?|do (?:it|that|this|both|all|option)|ship|merge|skip|keep|stop|cancel|use|pick|choose|both|neither|none|all|delete|leave)\b/i;
/** A pick named at the start ("2", "option 2, but …"); "what does option 2 mean?" still asks back. */
const PICK = /^\s*(?:option\s*)?#?\d+\b|^\s*[1-9]\ufe0f?\u20e3/i;

/** Asking back beyond doubt: wins over a leading pick or "yes" ("Sure, which one?", "Option 1 or 2? I'm confused"). */
const CLARIFY_STRONG =
  /\b(?:(?:don'?t|do not|didn'?t|did not) understand|what do(?:es)? \w+ mean|which one|what (?:is|was) (?:this|that|it) (?:about|for)|no idea)\b/i;

/** The owner says the question confuses him ("Still confused", "This is so confusing", "I'm confused about …"). */
const CONFUSED =
  /^(?:(?:still|so|very|really|totally|a bit|i'?m|i am|this is|that is|it'?s)\s+){0,3}confus\w*\b|\bi(?: a|')?m (?:\w+ ){0,2}confus|\bconfus\w* (?:about|by|here|what)|\b(?:this|that|it)(?: is|'s) (?:\w+ ){0,2}confusing/i;

/** Owner reply text that asks for context or meaning instead of answering. */
export function isClarification(text: string): boolean {
  const t = text.replace(/[\u2018\u2019]/g, "'").replace(/^\s*(?:✏️\s*)?other:\s*/i, "").trim();
  if (!t) return false;
  if (CONFUSED.test(t) || CLARIFY_STRONG.test(t)) return true;
  // "2, but …" and "Yes, and explain later" answer.
  if (PICK.test(t) || ANSWER_LEAD.test(t)) return false;
  if (CLARIFY_PHRASE.test(t)) return true;
  return /\?\s*$/.test(t) || /^(?:what|which|why|how|who|where|when|wait what)\b/i.test(t);
}

// Owner 2026-10-31 (Chief live case, msg 1450000000356515840): a reply that puts the question off ("Remind me
// to test this later after an idle restart", "not now", "ask me again Monday") is a deferral, not an answer. The
// voice-call test menu was stopped 3 times by its own deferral. A deferral leaves the question open like asking back.
const DEFER =
  /\b(?:remind me\b(?! what)|not right now|hold off|skip for now|(?:ask|ping|check with) (?:me )?(?:again|later)|(?:test|try|check|decide|answer|look at|review|do) (?:(?:this|it|that|them) )?(?:later|another time)|not (?:now|yet|today)|(?:once|after|when|until) (?:the |an? |your |you )?(?:[\w-]+ ){0,3}(?:restart|deploy|fix) (?:is |has )?(?:done|happens|lands|is live|goes live|ships)|can(?:'?t|not) (?:\w+ ){0,3}until|(?:test|ask me|check) after (?:the |an? )?(?:[\w-]+ ){0,2}(?:restart|deploy)|(?:park|queue|hold) (?:it|this|that)(?: for later)?|ask (?:me )?(?:on|next|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b|^\W*(?:\w+ )?later\b/i;

/** A button label that is itself a deferral ("⏳ Test later", "Not now"); "❌ Not yet fixed" is a result. */
const DEFER_LABEL = /^\W*(?:(?:test|try|check|decide|answer|ask(?: me)?|remind me|maybe|do (?:it|this))\s+)?later\b|^\W*(?:not now|remind me\b|ask me (?:again|later)|snooze)/i;

// Owner 2026-10-31 (card reask-retest-defer, msg 1450000000360710144): "Maybe it's been restarted now. I have to
// test it again. I'm not sure" is an unsure retest, not an answer. These phrases count anywhere in the reply.
const RETEST =
  /\b(?:(?:have|need|got) to (?:re-?test|test|try|check)(?: (?:it|this|that))?(?: (?:again|once more))|(?:re-?test|test|try|check) (?:it |this |that )?again|maybe (?:it'?s|it has|it) (?:been|was) restarted|i'?m not sure|not sure yet|i don'?t know yet|^\W*not sure\b|let me know (?:if|when|once|whether)|i would answer(?: (?:this|that|it))?,? but|i'?ll (?:answer|try|test)(?: (?:it|this|that))? (?:when|once|after|later))\b/i;

/**
 * Owner reply text that puts the question off instead of answering it. Only the first clause counts, and not when it
 * is a pick or a direct answer: "Not yet, ask me again Monday" defers; "Yes, remind me to rotate the key" answers.
 */
export function isDeferral(text: string): boolean {
  const t = text.replace(/[\u2018\u2019]/g, "'").replace(/^\s*(?:✏️\s*)?other:\s*/i, "").trim();
  const first = t.split(/[,;.!?(]|\s[—–-]\s/)[0]!.trim();
  if (!first || PICK.test(first) || ANSWER_LEAD.test(first)) return false;
  // Card ux-reask-loop-break: "Don't ask again" / "Never ask me again" ends the question; "ask again" is not a deferral there.
  if (/^(?:don'?t|do not|never)\s+(?:ever\s+)?ask(?:\s+me)?(?:\s+(?:this|that|it))?\s+again$/i.test(first)) return false;
  return DEFER.test(first) || RETEST.test(t);
}

// Card ux-reask-loop-break (owner 2026-11-12): an "Other" reply that complains about the question or tells the asker
// how to ask ("You've said this exact type of failure before without any context or error logs. Don't ever respond like
// this again. You need to give me more to work with.") makes no decision. Counted as the answer, it blocked the next
// unit-failure menu 159 times. "Stop asking me this", "Don't ask again" and "You asked this before" are not complaints:
// they tell the bot not to ask again and stay answers. A direction ("Restart it and give me the logs", "Rerun it without
// the logs flag") is an answer too: the first clause must itself be the complaint (COMPLAINT_LEAD).
const COMPLAINT =
  /\b(?:(?:don'?t|do not|never) (?:ever )?(?:respond|reply|ask|write|post|message)\b[^.!?]{0,20}\b(?:like (?:this|that)|this way|that way)|(?:give|send|show) me (?:more|something|anything)(?: \w+){0,2} to (?:work with|go on)|(?:give|send|show) me (?:the |some |more )?(?:actual |real |full |raw )?(?:error|logs?|context|details?|info)\b|without (?:any |the |more |some )?(?:context|error logs?|logs?|details?|info)\b|not enough (?:context|info|detail)|(?:useless|pointless|unacceptable) (?:question|menu|message|ask))/i;
const COMPLAINT_LEAD =
  /^(?:you|you'?ve|you'?re|you have|you are|this is|that is|it'?s|i (?:need|can'?t|cannot|have no|don'?t have)|why|(?:don'?t|do not|never) (?:ever )?(?:respond|reply|ask|write|post|message)|not enough|(?:give|send|show) me|without|no (?:context|logs?|info|details?|error))\b/i;

/** A clause that directs or accepts ("just restart it", "go ahead", "ship it"): the reply decides something. */
const DIRECTION =
  /^(?:(?:just|then|and|so|but|please|ok|okay)\s+)*(?:restart|rerun|re-run|retry|revert|roll ?back|ship|deploy|merge|bump|fix|go ahead|run|start|leave|keep|delete|use|skip|turn)\b/i;
/** First-clause words that accept or direct despite a complaint phrase ("It's fine without logs", "You can rerun it …"). */
const ACCEPTS = /^(?:it'?s |this is |that is )?(?:fine|ok(?:ay)?)\b|\b(?:go ahead|you (?:can|could|should|may|might)|i need you to)\b/i;

/**
 * Stored "Other" answer text that only complains or tells the asker how to ask. Used for stored answers only
 * (isOpenAnswer), not for live replies: a reply still answers the menu, and the no-reask filters then ignore it.
 * The first clause must itself be the complaint, and no clause may pick, answer or direct.
 */
export function isComplaint(text: string): boolean {
  const t = text.replace(/[\u2018\u2019]/g, "'").replace(/^\s*(?:✏️\s*)?other:\s*/i, "").trim();
  const clauses = t.split(/[,;.!?(]|\s[—–-]\s|\s(?:and|then)\s/i).map((c) => c.trim()).filter(Boolean);
  const first = clauses[0] ?? "";
  if (!COMPLAINT_LEAD.test(first) || !COMPLAINT.test(first) || ACCEPTS.test(first)) return false;
  return !clauses.some((c) => PICK.test(c) || ANSWER_LEAD.test(c) || DIRECTION.test(c));
}

/** Owner reply text that leaves the question open: it asks back or puts the question off. */
export function leavesOpen(text: string): boolean {
  return isClarification(text) || isDeferral(text);
}

/**
 * A stored answer that leaves the question open: every entry asks back or defers. "Other: …" texts use both checks;
 * a button pick counts only when its label is itself a deferral ("⏳ Test later"); a "do this first" pick or reply (isGoBack) also leaves it open; every other pick is an answer.
 */
export function isOpenAnswer(answer: string[]): boolean {
  // His words beside a picked deferral ("⏳ Not now", "Other: the second one, I am in a meeting") do not make it an answer.
  const labels = answer.filter((a) => !/^\s*other:/i.test(a));
  return answer.length > 0 && (labels.length ? labels : answer).every((a) => (/^\s*other:/i.test(a) ? leavesOpen(a) || isComplaint(a) || isGoBack(a) : DEFER_LABEL.test(a) || isGoBack(a)));
}

// Card reask-goback-answers (EGM review of reask-filter-card-gate, finding D1, 2026-11-14): a "do this first" answer
// ("Clarify constraints first", "I will update doc first ...", "Pause Review ...") sends the asker back to do work
// and then ask the same gate again. It leaves the gate open, so the re-post is not held back as "Already answered".
// "first" must end the label (or come before "(", a dash or "…"): "Fix the first issue" and "Add SPY first, then RSP" are picks.
const GO_BACK =
  /^\W*(?:(?:i'?ll|i will|let me|we'?ll|we will)\s+)?(?:clarify|update|revise|fix|edit|check|answer|add|gather|review|research|read|discuss|resolve)\b[^.;!?,]{0,60}\bfirst\s*(?:$|\(|[—–-]|\.\.\.|…)|^\W*pause(?: the)? (?:review|stage|gate)\s*(?:$|\(|[—–-]|\.\.\.|…)|^\W*pause (?:here|for now)\s*(?:$|\(|[—–-]|\.\.\.|…)/i;

/** Answer text (button label or "Other: …") that sends the asker back to do something first; the gate stays open. */
export function isGoBack(text: string): boolean {
  return GO_BACK.test(text.replace(/[\u2018\u2019]/g, "'").replace(/^\s*(?:✏️\s*)?other:\s*/i, "").trim());
}

// Card bot-reask-false-match (2026-11-02, msg 1450000000402653184): a new RSP-leg question matched the answered
// "short SPY" question twice. Both share the pair words (RSP, SPY, leg, copy, size). Two guards:
// 1. A question that says it is new or separate ("New question (not the SPY short)", "separate from the approved …")
//    is never a re-ask: the asking session already knows the earlier answer does not cover it.
// 2. Uppercase identifiers (tickers, IDs like EWG, PR numbers) in the new question text that the earlier question
//    and its options never named, next to one they share, mean another subject.
const SAYS_NEW = /^\W*(?:new|separate|different) question\b|\((?:new question|not the [^)]{1,60})\)/i;
const IDENT_STOP = new Set(["OK", "NO", "YES", "PR", "CI", "ET", "UTC", "NLV", "AM", "PM", "US", "ID", "URL", "API", "LLM", "OMP", "GB", "MB", "KB", "TB", "EST", "EDT", "PT", "PST", "PDT", "USD", "ETF", "MOC", "MOO", "LMT", "MKT", "GTC", "DAY", "NOW", "NOT", "ALL", "ASAP", "FYI", "TODO", "IBKR"]);

/** Uppercase identifiers (2-6 letters) named in the text: tickers, unit names. */
export function identifiers(text: string): Set<string> {
  return new Set((text.replace(/https?:\/\/\S+/g, " ").match(/\b[A-Z][A-Z0-9]{1,5}\b/g) ?? []).filter((x) => /[A-Z]{2}/.test(x) && !IDENT_STOP.has(x)));
}

/** The question says itself that it is not the earlier one. */
export function saysNew(question: string): boolean {
  return SAYS_NEW.test(question);
}

/** Same question text, ignoring case, spaces and punctuation. */
export const normQ = (q: string) => q.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** Text of an owner-gate menu for a comparison. Only spaces are ignored: "older than > 30 days" and "< 30 days" are two approvals. */
export const gateText = (q: string) => q.replace(/\s+/g, " ").trim();

type Asked = { question: string; card?: string };

/**
 * Card reask-card-gate-cross-card (2026-12-27): mc-autoclear posts its menus without a /post card, so the ids of two
 * cards are only in the leading "[card-id]". The approval of boat-antigravity-accounts-unknown-model was written on
 * gr-lead-files-migration-0024 (a production database), because the fixed owner-gate text can reach the score alone.
 * True when the earlier answer `e` belongs to another decision than `q`:
 * 1. one of them is an owner-gate menu and the text (card id and note) is not the same: an approval covers only the
 *    work its menu named, also on one card. The same text is the same decision, whichever job posts it;
 * 2. both /post cards are known and differ;
 * 3. both name a leading card id and the ids differ;
 * 4. one side has only a leading id, the other only a /post card, and they differ.
 */
function otherDecision(q: Asked, e: Asked, isCard: (id: string) => boolean): boolean {
  if (isCardGateQuestion(q.question) || isCardGateQuestion(e.question)) return gateText(q.question) !== gateText(e.question);
  if (q.card && e.card && q.card !== e.card) return true;
  const lead = (x: Asked) => {
    const id = leadCardId(x.question);
    return id && isCard(id) ? id : undefined;
  };
  const ql = lead(q), el = lead(e);
  if (ql && el) return ql !== el;
  if (q.card && e.card) return false;
  const a = ql ?? q.card, b = el ?? e.card;
  return !!a && !!b && a !== b;
}

/**
 * The best earlier answered question that matches, or null. `context` is extra text of the asking message
 * (for example the card id line) used only for the card-id match.
 */
export function findAnswered(
  q: { id?: string; question: string; options: string[]; descriptions?: string[]; card?: string },
  answered: AnsweredQuestion[],
  now = Date.now(),
  context = "",
  knownCards?: ReadonlySet<string>,
): ReaskMatch | null {
  // Card ux-reask-loop-break (owner 2026-11-12): a marked-new question is never matched to an earlier answer, a
  // marked one included. The bot itself tells the asker to add the marker ("New question (not the earlier menu):"), and
  // unitheal re-asks every failed unit with it: matching a marked earlier answer of another unit dropped one 159 times.
  if (saysNew(q.question)) return null;
  const words = topicWords(q.question, q.options, q.descriptions);
  const ids = identifiers(q.question);
  const qEmails = emails([q.question, ...q.options, ...(q.descriptions ?? [])].join(" "));
  const steps = stepMarkers([q.question, ...q.options].join(" "));
  // Card reask-cardids-narrow (2026-11-14): only real board card ids count from the text; any hyphenated word
  // ("review-report", "follow-up") used to count and lowered the score floor to REASK_CARD_SCORE. No board: card field only.
  const onBoard = (x: string) => !!knownCards?.has(x);
  const cards = new Set([...cardIds(`${q.question} ${context}`)].filter(onBoard));
  // A leading "[id]" counts as a card without a readable board: a wrong guess costs one more menu, not a wrong answer.
  const isCard = (x: string) => !knownCards?.size || onBoard(x);
  const stableId = q.id && !GENERIC_QUESTION_ID.test(q.id) ? q.id : undefined;
  let best: ReaskMatch | null = null;
  for (const e of answered) {
    // Card reask-false-match-card (2026-11-08): an ask posted for one card is never answered by a menu of another
    // card ("Build it now" from agenttrail-run-feed stopped an agenttrail-file-claims ask). Both ids must be known.
    if (otherDecision(q, e, isCard)) continue;
    // Card bot-ask-false-repeat-match (2026-11-14): two stable question ids that differ are two decisions, in any
    // channel. EGM section gates share almost every word ("Approve <section> and proceed to next section"), so the next
    // gate (draft_plan) got the answer of the previous one (draft_overview). Equal or generic ids use the word match.
    if (stableId && e.id && e.id !== stableId && !GENERIC_QUESTION_ID.test(e.id)) continue;
    // An answer given by reply or reaction has no stored text; that question may be asked again (nothing to send back).
    if (now - e.answeredAt > REASK_WINDOW_MS || !e.answer.length) continue;
    // Asking back or putting it off leaves the question open (card noreask-clarify).
    if (isOpenAnswer(e.answer)) continue;
    const earlierText = [e.question, ...e.options, ...(e.descriptions ?? [])].join(" ");
    const earlierIds = identifiers(earlierText);
    // Only within one subject area: both name identifiers, share one, and the new one adds another (EWG next to RSP/SPY).
    if ([...ids].some((x) => earlierIds.has(x)) && [...ids].some((x) => !earlierIds.has(x))) continue;
    // Card ux-audit-q-20261214: questions naming different email accounts never answer each other.
    if (qEmails.size) {
      const earlierEmails = emails(earlierText);
      if (earlierEmails.size && [...qEmails].some((x) => !earlierEmails.has(x))) continue;
    }
    // Card reask-filter-card-gate (2026-11-14): numbered steps of one flow ("Stage 5" then "Stage 6") are separate gates.
    const earlierSteps = stepMarkers([e.question, ...e.options].join(" "));
    if (steps.size && earlierSteps.size && !sameSet(steps, earlierSteps)) continue;
    const { score, shared } = similarity(words, topicWords(e.question, e.options, e.descriptions));
    const sameCard = (!!q.card && q.card === e.card) || [...cardIds(e.question)].some((c) => onBoard(c) && cards.has(c));
    const intent = similarity(topicWords(q.question), topicWords(e.question));
    const opt = similarity(topicWords("", q.options, q.descriptions), topicWords("", e.options, e.descriptions));
    const qLabels = topicWords("", q.options), eLabels = topicWords("", e.options);
    const label = similarity(qLabels, eLabels);
    const labelsOk = (!qLabels.size && !eLabels.size) || label.shared >= REASK_MIN_LABEL_SHARED || (label.shared >= 2 && label.score >= REASK_MIN_LABEL_SCORE);
    const ok = labelsOk && shared >= REASK_MIN_SHARED && opt.shared >= REASK_MIN_OPTION_SHARED && opt.score >= REASK_MIN_OPTION_SCORE &&
      intent.shared >= REASK_MIN_QUESTION_SHARED && intent.score >= REASK_MIN_QUESTION_SCORE &&
      (score >= REASK_MIN_SCORE || (sameCard && score >= REASK_CARD_SCORE));
    if (ok && (!best || score > best.score)) best = { earlier: e, score };
  }
  return best;
}

/** Equal sets. */
function sameSet(a: Set<string>, b: Set<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}

/** Numbered flow steps named in a menu ("stage 5", "step 2.1", "round 2", "part 4", "stage 5b"). */
function stepMarkers(text: string): Set<string> {
  return new Set([...text.toLowerCase().matchAll(/\b(stage|step|phase|gate|section|round|part)[\s-]*(\d+(?:\.\d+)*[a-z]?)\b/g)].map((m) => `${m[1]} ${m[2]}`));
}

/** The earlier answer as text for the asking session and the Chief line. */
export function answerLabel(e: Pick<AnsweredQuestion, "answer">): string {
  return e.answer.length ? e.answer.join(", ") : "answered by reply (see the menu)";
}

/** Card ux-reask-loop-break (owner 2026-11-12): drops of one question in one channel before its menu posts once. */
export const REASK_DROP_LIMIT = 3;
/** A repost handed out and not marked posted within this time (failed send, voice turn) may be handed out again. */
export const REASK_PENDING_MS = 60_000;
type DropEntry = { n: number; at: number; posted?: number };

/**
 * Counts no-reask drops per asking channel and earlier answer, kept on disk (a restart does not reset a loop). After
 * REASK_DROP_LIMIT drops the next ask of that question posts its menu; once markPosted records the sent menu, later
 * asks are dropped again. A failed send (or a voice turn) leaves the repost for the next ask.
 */
export class ReaskBreaker {
  private m = new Map<string, DropEntry>();
  constructor(private file: string | null = null) {
    if (!file || !existsSync(file)) return;
    try {
      for (const [k, v] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, DropEntry>)) this.m.set(k, v);
    } catch {
      // A broken file only resets the counts.
    }
  }
  /** In-process reposts handed out and not yet marked posted (key → time). */
  private pending = new Map<string, number>();

  /** One more ask of `key` that matched an earlier answer: post it (limit reached, menu not sent yet) or drop it. */
  drop(key: string, now = Date.now()): { post: boolean; drops: number } {
    for (const [k, v] of this.m) if (now - v.at > REASK_WINDOW_MS) this.m.delete(k);
    const e = this.m.get(key) ?? { n: 0, at: now };
    this.m.set(key, e);
    e.at = now;
    // One repost in flight per key: a second ask while the first menu is being sent is dropped.
    const post = e.n >= REASK_DROP_LIMIT && !e.posted && !(now - (this.pending.get(key) ?? -Infinity) < REASK_PENDING_MS);
    if (post) this.pending.set(key, now);
    else e.n++;
    this.save();
    return { post, drops: e.n };
  }

  /** The reposted menu for `key` was sent: later asks are dropped again. */
  markPosted(key: string, now = Date.now()): void {
    this.pending.delete(key);
    const e = this.m.get(key);
    if (!e || e.posted) return;
    e.posted = now;
    this.save();
  }

  private save(): void {
    if (!this.file) return;
    try {
      writeFileSync(`${this.file}.tmp`, JSON.stringify(Object.fromEntries(this.m)));
      renameSync(`${this.file}.tmp`, this.file);
    } catch {
      // Counts stay in memory.
    }
  }
}

/** One question that matched an earlier answer: `drops` counts the asks held back for it in this channel. */
export interface ReaskDrop<Q> { q: Q; match: ReaskMatch; drops: number; key: string }

/**
 * Breaker key: the asking channel and the earlier answer the question matched. Questions the filters matched to one
 * earlier answer count as one question (their wording changes per ask, e.g. the "since 01:39" time of unit menus).
 */
export const reaskKey = (channelId: string, e: Pick<AnsweredQuestion, "channelId" | "messageId" | "question">) => `${channelId}|${e.channelId}|${e.messageId ?? e.question}`;

/**
 * Splits questions into ones to post, ones dropped as already answered, and ones reposted because they were dropped
 * REASK_DROP_LIMIT times in this channel (they post, after the loopBreakLine).
 */
export function planReask<Q extends { id?: string; question: string; options: string[]; descriptions?: string[] }>(
  questions: Q[],
  answered: AnsweredQuestion[],
  channelId: string,
  breaker: ReaskBreaker,
  opts: { card?: string; context?: string; now?: number; knownCards?: ReadonlySet<string> } = {},
): { keep: Q[]; dropped: ReaskDrop<Q>[]; reposted: ReaskDrop<Q>[] } {
  const now = opts.now ?? Date.now();
  const out = { keep: [] as Q[], dropped: [] as ReaskDrop<Q>[], reposted: [] as ReaskDrop<Q>[] };
  for (const q of questions) {
    const match = findAnswered(opts.card ? { ...q, card: opts.card } : q, answered, now, opts.context ?? "", opts.knownCards);
    if (!match) {
      out.keep.push(q);
      continue;
    }
    const key = reaskKey(channelId, match.earlier);
    const b = breaker.drop(key, now);
    if (b.post) {
      out.keep.push(q);
      out.reposted.push({ q, match, drops: b.drops, key });
    } else out.dropped.push({ q, match, drops: b.drops, key });
  }
  return out;
}

/** The line above a reposted menu: how often it was held back and the earlier reply (answerLabel) it was held back for. */
export function loopBreakLine(label: string, drops: number, url = ""): string {
  return `🔁 Held back ${drops}× as already answered by your earlier reply; here is the menu once more.\n> ${label.replace(/\s+/g, " ").slice(0, 300)}${url ? ` (${url})` : ""}`;
}
