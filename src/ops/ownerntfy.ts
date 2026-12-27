/**
 * Owner 2026-10-30 (card needs-you-ntfy): one ntfy push for every new item that needs the owner
 * (ask menu, Approve button, secret-drop form). The Discord post stays; ntfy is in addition.
 *
 * Dedupe: one push per key (`ask:<setId>`, `approval:<id>`, `secret:<id>`). Sent keys are kept in
 * ~/.local/state/omp-notify/needs-you-sent.json, so a restart never repeats a push. Keys older
 * than 30 days are pruned. Cards (waiting/open) are pushed by fm (`fm-needs-ntfy`), keyed `card:`.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { escapedLabelRe, hideEscapedSecrets, KV_SECRET_KEY, redactPlainText } from "../core/redact.ts";

export type OwnerKind = "input" | "approval" | "authentication";

export const SENT_FILE = process.env.OMP_NEEDS_YOU_SENT ?? join(process.env.HOME ?? "", ".local", "state", "omp-notify", "needs-you-sent.json");
const KEEP_MS = 30 * 24 * 3_600_000;

const DEFAULT_TABS: Record<OwnerKind, string> = {
  input: "Needs you",
  approval: "Approvals",
  authentication: "Auth drops",
};

const CREDENTIAL_PARAM_RE =
  /(?:token|secret|pass(?:word|wd)?|pwd|credential|sig(?:nature)?|key|auth|code|cookie|session|jwt)/i;
const CREDENTIAL_PATH_RE =
  /\/(?:secret-drop|(?:firstmate|chief)\/setup)\/[A-Za-z0-9_-]+|\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w.-]+/i;

const LABEL_END = "[\"'`*_]{0,6}\\s*(?::|=|is\\b)";
/** A label after an auth word (`Bearer token: x`, `basic verification code = x`). */
const LABEL_WORDS = "[\"'`*_]{0,6}(?:[a-z0-9]+[ _-]){0,3}[a-z0-9]*?(?:auth|token|secret|key|password|passwd|passphrase|pwd|otp|code)s?";
const AUTH_LABEL = LABEL_WORDS + LABEL_END;
const BEARER_VALUE = "[`\"']?[A-Za-z0-9+/=_~.-]+[`\"']?";
const BEARER_RE = new RegExp("\\b(?:bearer|basic)\\s+(?=(" + AUTH_LABEL + ")?)" + BEARER_VALUE, "gi");
const BEARER_LABEL_RE = new RegExp("\\b(?:bearer|basic)(\\s+" + LABEL_WORDS + ")(" + LABEL_END + ")(\\s*)([^\\n]*)", "gi");
/** An auth word glued to a URL by a separator (`…/p,Bearer x`): it belongs to the value after the URL. */
const URL_AUTH_WORD_RE = /[,;|)\]\x00-\x1f\x7f-\x9f](bearer|basic)$/i;

/**
 * Marks: single private-use characters that no other rule reads or splits. They keep what a basic rule took out of the
 * text, and are resolved after all rules, so that they cannot take the label of a value that another rule redacts.
 */
const MARKS_RE = /[\uE000-\uE002\uFDD0]/g;
/** After an auth word plus a label word (`Bearer token: x`): the value follows. */
const LABEL_MARK = "\uE000";
const LABEL_MARK_RE = new RegExp("\uE000((?: [a-z0-9]+){0,3}" + LABEL_END + ")?(\\s*)([^\\n\uE000-\uE002]*)", "gi");
/** An auth word glued to a redacted URL. */
const AUTH_MARK = "\uE001";
const AUTH_MARK_LABEL_RE = new RegExp("\uE001(\\s+" + LABEL_WORDS + ")(" + LABEL_END + ")(\\s*)([^\\n\uE000-\uE002]*)", "gi");
const AUTH_MARK_VALUE_RE = new RegExp("\uE001(\\s+)(?!" + LABEL_WORDS + "\\b)(" + BEARER_VALUE + ")", "gi");
/** A closing quote after a redacted URL. */
const QUOTE_MARK = "\uE002";

/**
 * A value on the line after its label (`api_key:⏎x`). These two noncharacters never occur in text. The first one stands
 * behind the redacted label, the second one before the value. It stays through all passes: `finishSecrets` hides the value.
 */
const NEXT_LINE_MARK = "\uFDD0";
const VALUE_MARK = "\uFDD1";
/** The value can be in a list or a code block. */
const NEXT_LINE_RE = /\uFDD0(?:([^\S\n]*\n\s*(?:```[a-z]{0,12}[^\S\n]*\n\s*)?(?:(?:[-*+>•]|\d+[.)])\s+)?)(?=([^\s\uFDD0]+)([^\n]*)))?/gi;
/** Text goes on after the word: it is a value when it changes between letters and digits (`x7Kq2p on staging`, not `step-2 login`). */
const MIXED_WORD_RE = /^(?=.{8})(?:.*?(?:[a-z]\d|\d[a-z])){2}/i;
const VALUE_MARK_RE = /(?<!\S)\uFDD1(?:(?=\[redacted)|((?:(?!\[redacted)[^\s\uFDD1])+))/gi;
/** A value that a pass kept because it can be a label (`Basic auth: staging-pass-9f3K2`). */
const KEPT_VALUE_RE = /(\[redacted credential\]["'`*_]{0,6}\s*[:=]\s*)(?=\S*[a-z])(?=\S*\d)(?!\S*:\/\/)((?:(?!\[redacted)\S){6,})/gi;

/** Labels in escaped JSON (`\"login code\": \"x\"`): the names of the line rules below. */
const ESCAPED_NAME =
  "(?:[\\w.-]{1,40}key|(?:api|private|access|secret) key|[\\w.-]{0,40}(?:token|secret|password|passwd|passphrase|pwd|credentials?|cookie|otp|(?:verification|authentication|recovery|backup|security|login|sign[ -]?in|one[ -]?time)[ _-]?code))s?|(?:proxy-)?authorization|auth";
const ESCAPED_LABEL_RE = escapedLabelRe(
  // The mark: a rule for auth words can take the whole label (`\\"Bearer token\\"`).
  `(?:[\\w.-]{1,30} ){0,3}(?:${ESCAPED_NAME}|${KV_SECRET_KEY})|\\[redacted credential\\]`,
  `${ESCAPED_NAME}|${KV_SECRET_KEY}`,
);

const NON_WS_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const VISIBLE_TEXT_RE = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;

function safeDecodeUriPart(raw: string): string {
  let cur = raw;
  for (let pass = 0; pass < 2 && cur.includes("%"); pass++) {
    let next: string;
    try {
      next = decodeURIComponent(cur);
    } catch {
      next = cur.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
    }
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/** Slice to at most `max` UTF-16 code units without splitting a surrogate pair. */
function sliceUtf16Safe(s: string, max: number): string {
  if (s.length <= max) return s;
  if (max <= 0) return "";
  let end = max;
  const lastCode = s.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end--;
  return s.slice(0, end);
}

/** Linear-time credential URL check (userinfo, sensitive paths, or sensitive query/fragment keys; `decode` also reads %xx). */
function isCredentialUrl(url: string, decode = true): boolean {
  const schemeEnd = url.indexOf("://");
  if (schemeEnd === -1) return false;
  const rest = url.slice(schemeEnd + 3);
  const pathStart = rest.search(/[/?#]/);
  const authority = pathStart === -1 ? rest : rest.slice(0, pathStart);
  if (authority.includes("@")) return true;
  if (pathStart === -1) return false;
  const tail = rest.slice(pathStart);
  const qfStart = tail.search(/[?#]/);
  const path = qfStart === -1 ? tail : tail.slice(0, qfStart);
  if (CREDENTIAL_PATH_RE.test(path) || (decode && path.includes("%") && CREDENTIAL_PATH_RE.test(safeDecodeUriPart(path)))) {
    return true;
  }
  if (qfStart === -1) return false;
  for (const part of tail.slice(qfStart + 1).split(/[?&#]/)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    if (CREDENTIAL_PARAM_RE.test(key) || (decode && key.includes("%") && CREDENTIAL_PARAM_RE.test(safeDecodeUriPart(key)))) {
      return true;
    }
  }
  return false;
}

const LINK_SECRET_NAME_RE = /(?:token|secret|password|passwd|passphrase|passcode|pwd|apikey|jwt|otp)$|^(?:credentials?|sig|signature|authorization|cookie|j?sessionid)$/;
const LINK_CODE_NAME_RE = /^(?:login|verification|recovery|backup|security)_code$/;
/** Names that also have harmless values (`?code=typescript`, `?session=12`): only a value that looks random counts. */
const LINK_MAYBE_SECRET_NAME_RE = /^(?:key|code|pass|auth|session)$|(?:^|_)(?:api|access|private|secret|auth|signing|client)_key(?:_|$)/;
const RANDOM_VALUE_RE = /^(?![A-Z]+-\d+$)(?=.{6})(?=.*\d)(?=.*[A-Za-z])|^.{16}/;
/** `page_token` is a position in a list, `token_count` a number. */
const LINK_HARMLESS_NAME_RE = /^(?:(?:next_)?page|next|continuation|design)_token$|^token_(?:count|type|limit)$/;
const LINK_HARMLESS_VALUE_RE = /^(?:true|false|\d{0,3})$/i;
/** Bot one-time pages, webhooks, a secret key (not a page name such as `sk-learn-model-2026`), and a login in a URL inside the URL. */
const LINK_SECRET_TEXT_RE =
  /\/(?:secret-drop|(?:firstmate|chief)\/setup)\/[\w-]{6,}(?![\w.-])|\/api(?:\/v\d+)?\/webhooks\/\d+\/|^hooks\.slack\.com\/services\/|(?<![\w-])(?:sk|rk|pk)[-_](?:[a-z]+-){0,2}\w{16}|:\/\/[^\s/?#]*@/i;
/** Core rules that also match harmless text in a link: account- and ID-like numbers, and names that `isCredentialLink` reads itself. */
const LINK_SOFT_RULES = new Set(["ibkr-account", "ssn", "ssn-labeled", "id-document", "kv-secret", "http-header", "http-auth-scheme", "api-key", "secret-drop-url", "firstmate-setup-url"]);

/**
 * A link that must not be posted. Stricter than `isCredentialUrl`, which hides a URL in running text: here a wrong match
 * drops the link to the result, so only whole words of a parameter name count (`access_token`, not `assignee` or `design`).
 */
export function isCredentialLink(url: string): boolean {
  const rest = url.slice(url.indexOf("://") + 3);
  const pathStart = rest.search(/[/?#]/);
  if ((pathStart === -1 ? rest : rest.slice(0, pathStart)).includes("@")) return true;
  const text = safeDecodeUriPart(rest);
  if (LINK_SECRET_TEXT_RE.test(text)) return true;
  if (redactPlainText(url).redacted.some((rule) => !LINK_SOFT_RULES.has(rule))) return true;
  return text.split(/[?&#;]/).slice(1).some((part) => {
    const eq = part.indexOf("=");
    const value = part.slice(eq + 1);
    if (eq <= 0 || LINK_HARMLESS_VALUE_RE.test(value)) return false;
    const words = part.slice(0, eq).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().split(/[^a-z0-9]+/);
    const name = words.join("_");
    if (LINK_HARMLESS_NAME_RE.test(name)) return false;
    return words.some((w) => LINK_SECRET_NAME_RE.test(w)) || LINK_CODE_NAME_RE.test(name) || (LINK_MAYBE_SECRET_NAME_RE.test(name) && RANDOM_VALUE_RE.test(value));
  });
}

function trimUnbalancedCloseParens(rawUrl: string): { url: string; suffix: string } {
  let opens = 0;
  let closes = 0;
  for (let i = 0; i < rawUrl.length; i++) {
    if (rawUrl[i] === "(") opens++;
    else if (rawUrl[i] === ")") closes++;
  }
  let end = rawUrl.length;
  while (end > 0 && closes > opens && rawUrl[end - 1] === ")") {
    end--;
    closes--;
  }
  return end === rawUrl.length
    ? { url: rawUrl, suffix: "" }
    : { url: rawUrl.slice(0, end), suffix: rawUrl.slice(end) };
}

function redactUrlSpan(rawSpan: string): string {
  const whole = trimUnbalancedCloseParens(rawSpan);
  if (isCredentialUrl(whole.url)) {
    return `[redacted credential URL]${whole.suffix}`;
  }
  // Check for adjacent/embedded URLs glued without whitespace (e.g. `u1,u2` or `[a](u1)[b](u2)`).
  const firstScheme = rawSpan.indexOf("://");
  if (firstScheme === -1 || rawSpan.indexOf("://", firstScheme + 3) === -1) {
    return rawSpan;
  }
  const starts: number[] = [];
  const schemeRe = /(?<![a-z0-9+.-])[0-9+.-]*([a-z][a-z0-9+.-]*:\/\/)/gi;
  for (const m of rawSpan.matchAll(schemeRe)) {
    const start = (m.index ?? 0) + (m[0].length - m[1]!.length);
    if (starts.length === 0 || start > starts[starts.length - 1]!) {
      starts.push(start);
    }
  }
  if (starts.length <= 1) return rawSpan;
  let out = rawSpan.slice(0, starts[0]!);
  for (let i = 0; i < starts.length; i++) {
    const segStart = starts[i]!;
    const segEnd = i + 1 < starts.length ? starts[i + 1]! : rawSpan.length;
    const rawSeg = rawSpan.slice(segStart, segEnd);
    let trimEnd = rawSeg.length;
    if (i + 1 < starts.length) {
      while (trimEnd > 0 && /[,;'"\])([]/.test(rawSeg[trimEnd - 1]!)) trimEnd--;
    }
    const segBody = trimEnd === rawSeg.length ? rawSeg : rawSeg.slice(0, trimEnd);
    const segSep = trimEnd === rawSeg.length ? "" : rawSeg.slice(trimEnd);
    const trimmed = trimUnbalancedCloseParens(segBody);
    out += isCredentialUrl(trimmed.url)
      ? `[redacted credential URL]${trimmed.suffix}${segSep}`
      : rawSeg;
  }
  return out;
}

/**
 * Redact credential patterns & known runtime secrets before any truncation so partial secrets cannot leak across a slice.
 * The basic rules see the text as it is. The extra passes only look at what these left readable, so they can never bring
 * a secret back: first with control chars as word boundaries (`/root\x00sk-…`), then without them (`s\x00k-…`).
 */
export function redactSecrets(value: string): string {
  return finishSecrets(redactSecretsPass(value));
}

/**
 * The last step, once, on the finished text of a chain of `redactSecretsPass` calls. Its rules hide values that can
 * hold the label of another value, so a pass after them could miss that one.
 */
function finishSecrets(text: string): string {
  // The escaped JSON first and last: a marked word can hold the label of a later value, and the other way round.
  const marked = hideEscapedValues(text)
    .replace(VALUE_MARK_RE, (_m, value = "") => hideKeepQuotes(value))
    .replaceAll(VALUE_MARK, "\uFFFD")
    .replace(KEPT_VALUE_RE, (_m, label: string, value: string) => label + hideKeepQuotes(value));
  const safe = hideEscapedValues(marked);
  const joined = safe.replace(NON_WS_CTRL_RE, "");
  if (joined === safe) return safe;
  const joinedSafe = hideEscapedValues(joined);
  return joinedSafe === joined ? safe : joinedSafe;
}

/** Metadata labels in a hidden value stay: the text from there on is cut later. */
const METADATA_LABEL_RE = /\b(?:evidence|verified):|🧹 ?tab closed\b/gi;

function hideEscapedValues(text: string): string {
  return hideEscapedSecrets(text, {
    label: ESCAPED_LABEL_RE,
    min: 1,
    groups: true,
    mark: (value) => ["[redacted credential]", ...(value.match(METADATA_LABEL_RE) ?? [])].join(" "),
  });
}

/** One pass of all other rules. Text that is cleaned and redacted again goes through this, and through `finishSecrets` at the end. */
export function redactSecretsPass(value: string): string {
  // Strip format/zero-width chars to "" BEFORE redacting so zero-width chars cannot evade secret regexes.
  const basic = applySecretRules(value.replace(MARKS_RE, "\uFFFD").replace(/\r\n?/g, "\n").replace(/\p{Cf}/gu, ""), redactUrls);
  if (!basic.includes("://") && basic.replace(NON_WS_CTRL_RE, "") === basic) return basic;
  // A whole color or cursor code becomes one control char: the letter that ends it would hide the start of a token.
  const first = applySecretRules(basic.replace(/\x1b\[[0-9;]*(?:m|(?<=[0-9])[A-KST])/g, "\x00"), redactNestedUrls);
  const joined = first.replace(NON_WS_CTRL_RE, "");
  return joined === first ? first : applySecretRules(joined, redactNestedUrls, first);
}

/** Every credential URL that starts at a word boundary. The prefix skips the parts of a scheme run that cannot start one (linear). */
function redactUrls(text: string): string {
  return text.replace(
    /(?<![a-z0-9+.-])((?:(?:(?<=_)|\d)[a-z0-9]*)?(?:[+.-](?:\d[a-z0-9]*)?)*)\b([a-z][a-z0-9+.-]*:\/\/[^\s<>"`]+)/gi,
    (m, prefix: string, url: string) => {
      if (!isCredentialUrl(url, false)) return m;
      const mark = URL_AUTH_WORD_RE.test(url.slice(-7)) ? AUTH_MARK : url.endsWith("'") ? QUOTE_MARK : "";
      return `${prefix}[redacted credential URL]${mark}`;
    },
  );
}

/** Also URLs after `_` or a digit, and URLs glued to each other. */
function redactNestedUrls(text: string): string {
  return text.replace(
    // The lookbehind tries each scheme run once (linear).
    /(?<![a-z0-9+.-])([0-9+.-]*)([a-z][a-z0-9+.-]*:\/\/[^\s<>"`]+)/gi,
    (_m, prefix: string, rawSpan: string) => {
      // `'` is legal inside a URL, so it must not end the credential check; only closing quotes are punctuation.
      let end = rawSpan.length;
      while (end > 0 && rawSpan[end - 1] === "'") end--;
      // After `=`, `&` or `/` (`token_type=bearer`) the auth word is part of the URL.
      end -= rawSpan.slice(Math.max(0, end - 7), end).match(URL_AUTH_WORD_RE)?.[1]!.length ?? 0;
      return prefix + redactUrlSpan(rawSpan.slice(0, end)) + rawSpan.slice(end);
    },
  );
}

/** Every word that another rule can read as the start of a label. */
const LABEL_HINT_RE = /[:=🧹]|pass|pwd|secret|key|token|cred|cookie|auth|otp|code|bearer|basic|private|webhook|dsn|topic|evidence|verified/iu;
/** One word with its own value (`user:password`, `a=b`). A pair that ends in a label word (`user:token`) is a label, a URL is no pair. */
const PAIR_RE = /^(?!\S*:\/\/)(?!\W*(?:evidence|verified):)[^\s:=]+[:=]([^\s:=]*[a-z0-9][^\s:=]*)$/i;
function canHoldLabel(value: string): boolean {
  const pair = value.trim().match(PAIR_RE);
  // Base64 padding (`abc…==`) is no label end.
  return LABEL_HINT_RE.test(pair ? pair[1]! : value.replace(/(?<=[a-z0-9+/]{8})={1,2}["'`*_]*$/i, ""));
}
/** Quotes stay, with their backslash. */
function hideKeepQuotes(value: string): string {
  let mark = "[redacted credential]";
  return value.replace(/(?:\\(?!["'])|[^"'\\])+/g, () => {
    const out = mark;
    mark = "";
    return out;
  });
}
/**
 * Hide the value after an auth label (`Bearer token: x`), and only that value. Text that can hold another label stays as
 * it is: a later rule needs that label to find the value behind it, also on the next line.
 */
function hideAuthValue(label: string, space: string, line: string): string {
  const value = line.match(/^.*?(?=[.,;!?]*(?:[.,;!?]\s|$))/)![0];
  const prose = /\s/.test(value.trim()) && (space.includes("\n") || /is$/i.test(label));
  const word = /is$/i.test(label) && !/\d/.test(value) && value.length < 16;
  if (!/[\p{L}\p{N}]/u.test(value) || prose || word || canHoldLabel(value)) return label + space + line;
  // Quotes stay: one of them can close or open a longer quoted value, and the rule for that value needs both.
  let mark = "[redacted credential]";
  const hidden = value.replace(/[^"']+/g, () => {
    const out = mark;
    mark = "";
    return out;
  });
  return label + space + hidden + line.slice(value.length);
}

/** The mark for the rest of a line after a label. */
function hideLine(rest: string): string {
  return `[redacted credential]${/[\p{L}\p{N}]/u.test(rest) ? "" : NEXT_LINE_MARK}`;
}

const TOKEN = "sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+|(?:AKIA|ASIA)[A-Z0-9]{16}";
const TOKEN_RE = new RegExp(`\\b(?:${TOKEN})\\b`, "g");
/**
 * Also a JWT, or an `eyJ…` run that is none: the run is then read once and not again from each `eyJ` in it (quadratic).
 * When the first `eyJ` of a run starts no JWT, the later ones start none either, because the same text follows them.
 */
const TOKEN_OR_JWT_RE = new RegExp(`\\b(?:${TOKEN}|eyJ[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)?)\\b`, "g");

/** Returns `unchanged` when no rule matched. */
function applySecretRules(text: string, urls: (text: string) => string, unchanged = text): string {
  let out = text;
  if (/private key/i.test(out)) {
    out = out.replace(
      /-----BEGIN [^\n]{0,2000}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [^\n]{0,2000}PRIVATE KEY(?: BLOCK)?-----|$)/gi,
      "[redacted private key]",
    );
  }
  if (out.includes("://")) out = urls(out);
  out = out
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=]([^\n]*)/gi, (_m, rest: string) => hideLine(rest))
    .replace(BEARER_RE, (_m, label?: string) => `[redacted credential]${label ? LABEL_MARK : ""}`)
    // The prefix skips the parts of a word run that cannot start a name (`2-`), so each run is tried once (linear).
    .replace(/(?<![A-Za-z0-9_-])((?:(?:\d[A-Za-z0-9_]*)?-)*)[A-Za-z_][A-Za-z0-9_-]*(?:key|token|secret|password|passwd)\b["'`]{0,6}\s*[:=]([^\n]*)/gi, (_m, prefix: string, rest: string) => prefix + hideLine(rest))
    .replace(/(?:["'`*_]{0,6}\b(?:password|passwd|passphrase|pwd|(?:api|private|access|secret)[ _-]?key|(?:access|refresh|id|auth)[ _-]?token|token|secret|client[ _-]?secret|otp|(?:verification|authentication|recovery|backup|security|login|sign[ -]?in|one[ -]?time)[ _-]?code)s?\b["'`*_]{0,6}\s*(?::|=|\bis\b)\s*)([^\n]*)/gi, (_m, rest: string) => hideLine(rest))
    .replace(TOKEN_OR_JWT_RE, (m) => (m.startsWith("eyJ") && !m.includes(".") ? m.replace(TOKEN_RE, "[redacted credential]") : "[redacted credential]"));
  out = redactPlainText(out).text
    .replace(LABEL_MARK_RE, (_m, label: string | undefined, space: string, line: string) =>
      // Another rule took the label: what is glued to it is the rest of the value.
      label ? hideAuthValue(label, space, line) : space + (space ? line : line.replace(/^\S+/, (v) => (canHoldLabel(v) ? v : v.replace(/[^"']+/g, "")))),
    )
    .replace(AUTH_MARK_LABEL_RE, (_m, words: string, end: string, space: string, line: string) => words + hideAuthValue(end, space, line))
    .replace(AUTH_MARK_VALUE_RE, (_m, space: string, value: string) => space + (canHoldLabel(value) ? value : "[redacted credential]"))
    .replaceAll(AUTH_MARK, "")
    .replaceAll(QUOTE_MARK, "'")
    .replace(BEARER_LABEL_RE, (_m, words: string, end: string, space: string, line: string) => `[redacted credential]${words}${hideAuthValue(end, space, line)}`);
  if (out.includes(NEXT_LINE_MARK)) {
    out = out.replace(NEXT_LINE_RE, (_m, space = "", word = "", rest = "") => {
      const isValue = /[\p{L}\p{N}]/u.test(word) && (!rest.trim() || MIXED_WORD_RE.test(word));
      return isValue ? space + VALUE_MARK : space;
    });
  }
  return out === text ? unchanged : out;
}

/**
 * Sanitize multi-line notification summary while preserving blank lines and `- ` bullets:
 * redacts credentials first, neutralizes non-LF control/bidi/tab chars (which omp-notify rejects),
 * masks 6+ digit account-like runs, and truncates cleanly at a word boundary within UTF-16 `max`.
 * Text that is cleaned again takes `redactSecretsPass`, and the last call the default.
 */
export function cleanSummary(s: string, max = 600, redact = redactSecrets): string {
  const safe = redact(s)
    .replace(/(?!\n)[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, " ");
  const lines = safe.split("\n").map((line) => {
    const cleaned = line
      .replace(/[*_`~>|]/g, "")
      .replace(/^\s*#{1,6}\s+/u, "")
      .replace(/\d{6,}/g, "…")
      .replace(/[ \t]+/g, " ")
      .trim();
    // Neutralize standalone Setext H2/H1 underlines (--- / ===) from user/card text.
    return /^[-=]{3,}$/.test(cleaned) ? "" : cleaned;
  });
  const t = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return truncateAtWord(t, max);
}

/** Cut at a word boundary within UTF-16 `max`. */
export function truncateAtWord(t: string, max: number): string {
  if (t.length <= max) return t;
  if (max <= 1) return "…";
  let cut = sliceUtf16Safe(t, max - 1);
  const lastWs = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n"));
  if (lastWs >= Math.floor(cut.length * 0.5)) cut = cut.slice(0, lastWs);
  cut = cut.replace(/(?:\n-\s*|\s+)$/u, "");
  return `${cut}…`;
}

/** Sanitize action text/URL before slicing (redacts credentials without masking Discord snowflake IDs). */
export function cleanAction(s: string | undefined, max = 400, fallback = "Open Discord and answer it"): string {
  const raw = s || fallback;
  const safe = redactSecrets(raw)
    .replace(/(?!\n)[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!safe || !VISIBLE_TEXT_RE.test(safe)) return fallback;
  return sliceUtf16Safe(safe, max);
}



function readSent(file: string): Record<string, number> {
  try {
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/** Marks the key as sent. Returns false when it was already sent (no push then). */
export function claimKey(key: string, file = SENT_FILE, now = Date.now()): boolean {
  const sent = readSent(file);
  if (sent[key]) return false;
  for (const [k, t] of Object.entries(sent)) if (now - t > KEEP_MS) delete sent[k];
  sent[key] = now;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(sent), { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}

export interface OwnerNtfyDeps {
  file?: string;
  bin?: string;
  run?: (bin: string, args: string[]) => void;
  log?: (s: string) => void;
  workspace?: string;
  tab?: string;
}

/** Push once per key. Never throws; a failed push does not block the Discord flow. */
export function ownerNtfy(key: string, kind: OwnerKind, summary: string, action: string | undefined, deps: OwnerNtfyDeps = {}): boolean {
  // Tests never reach the real notifier or the live state file (bun test sets NODE_ENV=test).
  if (process.env.NODE_ENV === "test" && (!deps.run || !deps.file)) return false;
  try {
    if (!claimKey(key, deps.file)) return false;
    // fm-needs-ntfy skips a card whose q is a message the bot already pushed (one push per item).
    if (action) claimKey(`url:${action}`, deps.file);
    const workspace = deps.workspace ?? "Chief";
    const tab = deps.tab ?? DEFAULT_TABS[kind];
    const args = [
      "--kind",
      kind,
      "--workspace",
      workspace,
      "--tab",
      tab,
      "--summary",
      cleanSummary(summary) || "Something needs you",
      "--action",
      cleanAction(action, 400),
    ];

    const bin = deps.bin ?? join(process.env.HOME ?? "", ".local", "bin", "omp-notify");
    const run = deps.run ?? ((b, a) => {
      if (!existsSync(b)) return deps.log?.(`needs-you ntfy: ${b} missing`);
      const p = spawn(b, a, { env: { ...process.env, OMP_NOTIFY_TRANSPORT: "ntfy" }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      p.stdout?.on("data", (d) => (out += d));
      p.on("close", (c) => deps.log?.(`needs-you ntfy ${key}: exit ${c} ${out.trim().slice(0, 120)}`));
      p.on("error", (e) => deps.log?.(`needs-you ntfy ${key}: ${e.message}`));
    });
    run(bin, args);
    return true;
  } catch (e) {
    deps.log?.(`needs-you ntfy ${key}: ${(e as Error).message}`);
    return false;
  }
}
