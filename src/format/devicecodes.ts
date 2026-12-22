// Tap-to-copy device / verification / pairing code formatting for mobile Discord
// (owner UX upgrade 2026-12-22, card bot-copyable-device-codes).
//
// On iPhone Discord, bare text ("Code: CZVN-CNSK"), bold text ("Code: **CZVN-CNSK**"),
// and inline code ("Code: `CZVN-CNSK`") cannot be tap-copied without copying the whole
// message or taking a screenshot for Live Text. A bare fenced code block:
//
//   ```
//   CZVN-CNSK
//   ```
//
// renders a native tap-to-copy button on iOS Discord while staying inline in the same
// message (a bare ``` fence is NOT treated as a FIRSTMATE paste block by src/format/blocks.ts).
//
// Safety invariants:
// - Never wraps URLs (http(s):// links and markdown links stay clickable outside backticks).
// - Never wraps redacted placeholders ([REDACTED-...]) or detected/known secrets.
// - Never alters existing fenced code blocks or splits inside inline code spans (strictly idempotent).
// - Never wraps exit/HTTP/error/zip/postal/color/source codes, CVEs, dates, UUIDs, SHAs, card numbers,
//   base64/query tokens, repeated placeholders, spoilers, or common status/prose words.
// - Strictly linear-time O(N) per line with zero ReDoS / O(N^2) regexes.

import { containsSecret, redactText } from "../core/redact.ts";
import { redactKnownSecrets } from "../security/secrets.ts";
import { singleHttpUrl } from "./links.ts";

export interface DeviceAuthPromptOptions {
  /** Short heading/context, e.g. "GitHub device login". */
  label?: string;
  /** Clickable verification URL (kept outside backticks so shortenLinks renders it clickable). */
  url?: string;
  /** Device, verification, or pairing code to place in a tap-to-copy fenced code block. */
  code: string;
  /** Optional footer note (e.g. expiry). */
  note?: string;
}

export interface CodeCandidateOptions {
  /** Allow space-grouped 6- or 8-digit codes like "482 910" or "1234 5678". */
  allowSpaceGroup?: boolean;
}

const MAX_MATCHES_PER_LINE = 8;
const MAX_TOKEN_WINDOW = 64;
const MAX_PROMPT_TAIL = 160;
const MAX_PAREN_DEPTH = 32;

const REDACTED_RE = /\[(?:REDACTED(?:-[A-Z-]+)?|SENSITIVE-REDACTED)\]/i;
const SECRET_PREFIX_RE =
  /^(?:(?:sk|pk|rk)[-_]|(?:gh[pousr]|github_pat)_|(?:glpat|gldt|glrt|glsoat|gloas)-|xox[baprs]-|AIza|AKIA|ASIA|eyJ|unr_sk_)/i;
const DATE_RE = /^(?:\d{4}-\d{2}(?:-\d{2})?|\d{2}-\d{2}-\d{4})$/;
const SSN_OR_PHONE_RE = /^(?:\d{3}-\d{2}-\d{4}|\d{3}-\d{3}-\d{4})$/;
const CARD_16_RE = /^\d{4}-\d{4}-\d{4}-\d{4}$/;
const REPEATED_PLACEHOLDER_RE = /^([A-Z0-9])\1{2,}(?:-\1{2,})+$/;
const IBKR_ACCOUNT_RE = /^(?:DU|DF|U|F)\d{7,8}$/;
const TECH_STD_RE = /^(?:(?:UTF|SHA|ISO|RFC|AES|RSA|HTTP|TLS|MD5)-\d{2,4}|ERR-\d{2,6}|CVE-\d{4}-\d{4,7})$/;
const STATUS_HYPHEN_RE =
  /^(?:(?:NOT|NON|LOW|MID|PRE|SUB|OUT)-[A-Z]{3,5}|[A-Z]{3,5}-(?:FAIL|LIMIT|ONLY|MODE|RISK|GATE|PROD|NULL|NONE|TEST|SYNC|FLOW|LOSS))$/;

const HYPHEN_CODE_RE = /^[A-Z0-9]{3,5}(?:-[A-Z0-9]{3,5}){1,3}$/;
const GOOGLE_CODE_RE = /^G-\d{6}$/;
const NUMERIC_CODE_RE = /^\d{6,8}$/;
const SPACE_DIGIT_CODE_RE = /^(?:\d{3}[ \u00A0]\d{3}|\d{4}[ \u00A0]\d{4})$/;
const ALNUM_MIXED_CODE_RE = /^(?=.*[A-Z])(?=.*\d)[A-Z0-9]{6,12}$/;

/** Common ALL-CAPS hyphenated technical/status phrases that share the XXXX-XXXX shape. */
const EXCLUDED_HYPHEN_WORDS: Record<string, true> = {
  "READ-ONLY": true,
  "STOP-LOSS": true,
  "FULL-FLOW": true,
  "SELF-TEST": true,
  "REAL-TIME": true,
  "AUTO-SYNC": true,
  "LONG-TERM": true,
  "HIGH-RISK": true,
  "LOW-RISK": true,
  "MID-RISK": true,
  "HARD-GATE": true,
  "SOFT-GATE": true,
  "SAFE-MODE": true,
  "FAST-PATH": true,
  "POST-AUTH": true,
  "PRE-AUTH": true,
  "NON-AUTH": true,
  "NON-PROD": true,
  "PRE-PROD": true,
  "NON-ZERO": true,
  "NON-EMPTY": true,
  "NOT-SET": true,
  "NOT-FOUND": true,
  "NOT-READY": true,
  "NOT-VALID": true,
  "RATE-LIMIT": true,
  "EXIT-NODE": true,
  "ZERO-COST": true,
  "FREE-TIER": true,
  "DRY-RUN": true,
  "NON-NULL": true,
  "AUTO-FIX": true,
  "AUTO-MERGE": true,
  "AUTO-START": true,
  "AUTO-RETRY": true,
  "AUTO-CLOSE": true,
  "CI-GREEN": true,
  "PASS-FAIL": true,
  "FAIL-FAST": true,
  "FAIL-OPEN": true,
  "FAIL-SAFE": true,
  "WORK-TREE": true,
  "BACK-TEST": true,
  "LIVE-TEST": true,
  "BLUE-TEAM": true,
  "PUSH-PULL": true,
  "COLD-BOOT": true,
  "NEXT-STEP": true,
  "LAST-SEEN": true,
  "OPEN-LOOP": true,
  "LINE-ITEM": true,
  "MAIN-REPO": true,
  "CODE-BASE": true,
  "USER-DATA": true,
  "TIME-OUT": true,
  "TIMED-OUT": true,
  "SIGN-OUT": true,
  "LOG-OUT": true,
  "OPT-OUT": true,
  "OPT-IN": true,
  "END-TO-END": true,
  "IN-FLIGHT": true,
  "ON-HOLD": true,
  "ONE-SHOT": true,
  "TWO-STEP": true,
  "ALL-CAPS": true,
  "LOCK-HELD": true,
  "NO-MATCH": true,
  "NO-RETRY": true,
  "API-KEY": true,
  "SSH-KEY": true,
  "PGP-KEY": true,
  "GPG-KEY": true,
  "AWS-SSO": true,
};

/** Words right before standalone "code" that indicate a non-auth/non-copyable code. */
const NON_AUTH_CODE_PREFIX: Record<string, true> = {
  exit: true,
  return: true,
  status: true,
  http: true,
  https: true,
  error: true,
  err: true,
  reason: true,
  response: true,
  result: true,
  discord: true,
  api: true,
  rpc: true,
  grpc: true,
  errno: true,
  signal: true,
  fault: true,
  failure: true,
  crash: true,
  source: true,
  dead: true,
  live: true,
  legacy: true,
  clean: true,
  new: true,
  old: true,
  bad: true,
  good: true,
  test: true,
  bot: true,
  app: true,
  repo: true,
  host: true,
  prod: true,
  zip: true,
  postal: true,
  area: true,
  country: true,
  currency: true,
  language: true,
  lang: true,
  locale: true,
  region: true,
  dial: true,
  dialing: true,
  calling: true,
  color: true,
  colour: true,
  hex: true,
  rgb: true,
  ansi: true,
  ascii: true,
  unicode: true,
  utf: true,
  char: true,
  character: true,
  key: true,
  scan: true,
  op: true,
  byte: true,
  machine: true,
  bar: true,
  qr: true,
  airport: true,
  iata: true,
  icao: true,
  iso: true,
  mcc: true,
  mnc: true,
  naics: true,
  sic: true,
  hs: true,
  cpt: true,
  icd: true,
  ticker: true,
  stock: true,
  cusip: true,
  isin: true,
  sedol: true,
  branch: true,
  sort: true,
  routing: true,
  swift: true,
  bic: true,
  iban: true,
  promo: true,
  coupon: true,
  discount: true,
  referral: true,
  invite: true,
  gift: true,
  voucher: true,
  dress: true,
  building: true,
  fire: true,
  tax: true,
  penal: true,
  civil: true,
  legal: true,
  moral: true,
  honor: true,
  cheat: true,
  short: true,
};

/** Verbs before "with code" that indicate a process exit/error code rather than an auth code. */
const EXIT_WITH_VERBS: Record<string, true> = {
  exited: true,
  exit: true,
  failed: true,
  fail: true,
  returned: true,
  return: true,
  ended: true,
  end: true,
  terminated: true,
  closed: true,
  died: true,
  crashed: true,
  aborted: true,
  stopped: true,
  status: true,
  error: true,
  http: true,
};

const NEXT_LINE_CODE_LABELS: Record<string, true> = {
  code: true,
  passcode: true,
  otp: true,
  "2fa": true,
  mfa: true,
  pin: true,
};

const NEXT_LINE_AUTH_VERBS: Record<string, true> = {
  enter: true,
  type: true,
  paste: true,
  input: true,
  use: true,
  submit: true,
};

const AUTH_CONTEXT_RE =
  /\b(?:login|log[- ]?in|sign[- ]?in|signin|device|deviceauth|oauth|activate|activation|verify|verification|authenticate|authentication|authorize|pair|pairing|2fa|mfa|passkey|sso|one[- ]time|otp)\b/i;

function isHws(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\u00A0";
}

function isWordChar(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "_";
}

function isAlnum(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9");
}

/** Choose a backtick fence that cannot collide with backticks inside `text`. */
function fenceFor(text: string): string {
  let maxRun = 0;
  let run = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "`") {
      run++;
      if (run > maxRun) maxRun = run;
    } else {
      run = 0;
    }
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

/**
 * Format a single device, verification, or pairing code as a bare tap-to-copy Discord code block.
 * Always runs known-secret + pattern redaction first so raw secrets (even alongside `[REDACTED-*]`
 * or embedded inside URLs) can never leak or be fenced. Never wraps URLs or redacted placeholders.
 */
export function formatCodeBlock(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) return "";

  // Always redact known + pattern secrets first (matching redactOutboundText order).
  const known = redactKnownSecrets(trimmed);
  const r = redactText(known.text);
  if (known.hits > 0 || r.redacted.length > 0) return r.text;
  if (SECRET_PREFIX_RE.test(r.text)) return "[REDACTED-SECRET]";
  if (REDACTED_RE.test(r.text)) return r.text;
  let urlCandidate = stripOuterBackticks(r.text).trim();
  if (urlCandidate.startsWith("<") && urlCandidate.endsWith(">")) {
    urlCandidate = urlCandidate.slice(1, -1).trim();
  }
  if (singleHttpUrl(urlCandidate) !== null) return urlCandidate;

  const fence = fenceFor(r.text);
  return `${fence}\n${r.text}\n${fence}`;
}

/**
 * Format an auth/device-login prompt with a clickable verification URL (never wrapped in backticks)
 * and the code alone in a tap-to-copy fenced code block.
 */
/** Strip leading and trailing backticks in strictly O(N) time (avoids O(N^2) regex backtracking). */
function stripOuterBackticks(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === "`") start++;
  while (end > start && s[end - 1] === "`") end--;
  return start === 0 && end === s.length ? s : s.slice(start, end);
}

function redactField(raw: string): string {
  const known = redactKnownSecrets(raw);
  return redactText(known.text).text;
}

export function formatDeviceAuthPrompt(opts: DeviceAuthPromptOptions): string {
  const lines: string[] = [];
  const label = opts.label?.trim() ? redactField(opts.label.trim()) : "";
  if (label) lines.push(`🔐 **${label}**`);

  const rawUrl = opts.url?.trim() ? redactField(opts.url.trim()) : "";
  let cleanUrl = rawUrl;
  if (cleanUrl.startsWith("`") && cleanUrl.endsWith("`")) {
    let inner = stripOuterBackticks(cleanUrl).trim();
    if (inner.startsWith("<") && inner.endsWith(">")) inner = inner.slice(1, -1).trim();
    const unwrapped = singleHttpUrl(inner);
    if (unwrapped) cleanUrl = unwrapped;
  } else if (cleanUrl.startsWith("<") && cleanUrl.endsWith(">")) {
    const unwrapped = singleHttpUrl(cleanUrl.slice(1, -1).trim());
    if (unwrapped) cleanUrl = unwrapped;
  }

  const codeBlock = formatCodeBlock(opts.code);
  if (cleanUrl && codeBlock) {
    lines.push(`Open ${cleanUrl} and enter code:`);
    lines.push(codeBlock);
  } else if (cleanUrl) {
    lines.push(`Open ${cleanUrl}`);
  } else if (codeBlock) {
    lines.push("Code:");
    lines.push(codeBlock);
  }

  const note = opts.note?.trim() ? redactField(opts.note.trim()) : "";
  if (note) lines.push(note);

  return lines.join("\n");
}

/**
 * True when `raw` has the shape of a short copyable device, verification, or pairing code
 * (e.g. `CZVN-CNSK`, `ABCD-1234`, `BCDF-GHJK-LMNP`, `G-482910`, `482910`, `9X7K2M4P`) and is NOT
 * a URL, secret, redacted placeholder, date, SSN, card number, CVE, error code, or prose phrase.
 */
export function isDeviceCodeCandidate(raw: string, opts: CodeCandidateOptions = {}): boolean {
  const s = raw.trim();
  if (s.length < 6 || s.length > 24) return false;
  if (/[\r\n\t]/.test(s)) return false;
  if (REDACTED_RE.test(s)) return false;
  if (SECRET_PREFIX_RE.test(s)) return false;
  if (
    DATE_RE.test(s) ||
    SSN_OR_PHONE_RE.test(s) ||
    CARD_16_RE.test(s) ||
    REPEATED_PLACEHOLDER_RE.test(s) ||
    IBKR_ACCOUNT_RE.test(s) ||
    TECH_STD_RE.test(s) ||
    STATUS_HYPHEN_RE.test(s)
  ) {
    return false;
  }
  if (Object.hasOwn(EXCLUDED_HYPHEN_WORDS, s)) return false;
  if (redactKnownSecrets(s).hits > 0 || containsSecret(s)) return false;

  if (GOOGLE_CODE_RE.test(s)) return true;
  if (HYPHEN_CODE_RE.test(s)) {
    const alnumLen = s.replace(/-/g, "").length;
    return alnumLen >= 6 && alnumLen <= 16;
  }
  if (NUMERIC_CODE_RE.test(s)) return true;
  if (opts.allowSpaceGroup && SPACE_DIGIT_CODE_RE.test(s)) return true;
  if (ALNUM_MIXED_CODE_RE.test(s)) return true;
  return false;
}

/** CommonMark fenced-code opener: 0-3 leading spaces, 3+ backticks (no backticks in info) or 3+ tildes. */
function matchFenceOpen(line: string): { char: "`" | "~"; len: number } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  const ch = line[i];
  if (ch !== "`" && ch !== "~") return null;
  let run = 0;
  while (i + run < line.length && line[i + run] === ch) run++;
  if (run < 3) return null;
  if (ch === "`" && line.indexOf("`", i + run) !== -1) return null;
  return { char: ch, len: run };
}

/** CommonMark fenced-code closer: 0-3 leading spaces, >= opening run of fence char, optional trailing spaces. */
function isFenceClose(line: string, fence: { char: "`" | "~"; len: number }): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i++;
  let run = 0;
  while (i + run < line.length && line[i + run] === fence.char) run++;
  if (run < fence.len) return false;
  for (let j = i + run; j < line.length; j++) {
    if (line[j] !== " " && line[j] !== "\t") return false;
  }
  return true;
}

type Span = [number, number];

interface InlineCodeSpan {
  start: number;
  end: number;
  inner: string;
}

function isEscaped(line: string, idx: number): boolean {
  let bs = 0;
  for (let i = idx - 1; i >= 0 && line[i] === "\\"; i--) bs++;
  return bs % 2 === 1;
}

/**
 * Linear O(N) CommonMark inline code span scanner.
 * Returns sorted non-overlapping spans plus an O(1) lookup map keyed by opening index.
 */
function scanInlineCodeSpans(line: string): { spans: InlineCodeSpan[]; byStart: Map<number, InlineCodeSpan> } {
  const runsByLen = new Map<number, number[]>();
  const cursors = new Map<number, number>();
  let i = 0;
  while (i < line.length) {
    if (line[i] === "`") {
      const start = i;
      while (i < line.length && line[i] === "`") i++;
      const len = i - start;
      let arr = runsByLen.get(len);
      if (!arr) {
        arr = [];
        runsByLen.set(len, arr);
        cursors.set(len, 0);
      }
      arr.push(start);
    } else {
      i++;
    }
  }

  const spans: InlineCodeSpan[] = [];
  const byStart = new Map<number, InlineCodeSpan>();
  i = 0;
  while (i < line.length) {
    if (line[i] === "`" && !isEscaped(line, i)) {
      const start = i;
      while (i < line.length && line[i] === "`") i++;
      const len = i - start;
      const arr = runsByLen.get(len);
      if (arr) {
        let cur = cursors.get(len) ?? 0;
        while (cur < arr.length && arr[cur]! < i) cur++;
        cursors.set(len, cur);
        if (cur < arr.length) {
          const closeStart = arr[cur]!;
          const end = closeStart + len;
          const span: InlineCodeSpan = { start, end, inner: line.slice(i, closeStart) };
          spans.push(span);
          byStart.set(start, span);
          i = end;
          continue;
        }
      }
      continue;
    }
    i++;
  }
  return { spans, byStart };
}

/** True when `[start, end)` overlaps any span in a sorted non-overlapping span list. */
function overlapsSpan(start: number, end: number, spans: readonly Span[]): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [a, b] = spans[mid]!;
    if (b <= start) lo = mid + 1;
    else if (a >= end) hi = mid - 1;
    else return true;
  }
  return false;
}

/** True when index `idx` falls inside any pre-scanned CommonMark inline code span. */
function insideInlineCode(idx: number, spans: readonly InlineCodeSpan[]): boolean {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const s = spans[mid]!;
    if (s.end <= idx) lo = mid + 1;
    else if (s.start > idx) hi = mid - 1;
    else return true;
  }
  return false;
}

const DISCORD_TOKEN_Y = /<(?:#\d+|@!?\d+|@&\d+|t:\d+(?::[tTdDfFR])?|a?:\w+:\d+)>/y;
const BARE_URL_Y = /<?https?:\/\/[^\s<>`"'\\{}]+>?/iy;
const REDACTED_Y = /\[(?:REDACTED(?:-[A-Z-]+)?|SENSITIVE-REDACTED)\]/iy;

/**
 * Strictly O(N) scanner for protected spans on a prose line:
 * markdown links `[label](target)`, bare `http(s)://` URLs, Discord angle tokens, and `[REDACTED...]` markers.
 */
function findProtectedSpans(line: string, codeByStart: ReadonlyMap<number, InlineCodeSpan>): Span[] {
  const spans: Span[] = [];
  const n = line.length;
  let failedAngleAfter = -1;
  let failedBracketAfter = -1;

  let i = 0;
  while (i < n) {
    const ch = line[i]!;

    // Skip backslash-escaped Markdown delimiter characters so outer & inner loops keep identical parity.
    if (ch === "\\" && i + 1 < n) {
      const nxt = line[i + 1]!;
      if (nxt === "\\" || nxt === "[" || nxt === "]" || nxt === "`" || nxt === "<") {
        i += 2;
        continue;
      }
    }

    // Skip over matched inline code spans while scanning for links/URLs.
    if (ch === "`") {
      const cs = codeByStart.get(i);
      i = cs ? cs.end : i + 1;
      continue;
    }

    if (ch === "[") {
      // 1. Redacted placeholder
      REDACTED_Y.lastIndex = i;
      const rm = REDACTED_Y.exec(line);
      if (rm) {
        spans.push([i, i + rm[0].length]);
        i += rm[0].length;
        continue;
      }

      // 2. Markdown link `[label](target ["title"])` — strictly linear-time scan with nested bracket & title support
      if (i > failedBracketAfter) {
        let j = i + 1;
        let foundCloseBracket = -1;
        let bracketDepth = 1;
        while (j < n) {
          const cj = line[j]!;
          if (cj === "\\") {
            j += 2;
            continue;
          }
          if (cj === "`") {
            const cs = codeByStart.get(j);
            j = cs ? cs.end : j + 1;
            continue;
          }
          if (cj === "[") {
            bracketDepth++;
            if (bracketDepth > MAX_PAREN_DEPTH) break;
          } else if (cj === "]") {
            bracketDepth--;
            if (bracketDepth === 0) {
              foundCloseBracket = j;
              break;
            }
          }
          j++;
        }
        if (foundCloseBracket === -1) {
          if (j >= n) failedBracketAfter = n;
          i++;
          continue;
        }
        if (foundCloseBracket + 1 < n && line[foundCloseBracket + 1] === "(") {
          const tStart = foundCloseBracket + 2;
          let linkEnd = -1;
          if (tStart < n && line[tStart] === "<") {
            if (tStart > failedAngleAfter) {
              const gt = line.indexOf(">", tStart + 1);
              if (gt === -1) {
                failedAngleAfter = n;
              } else {
                let k = gt + 1;
                while (k < n && isHws(line[k]!)) k++;
                if (k < n && (line[k] === '"' || line[k] === "'")) {
                  const q = line[k]!;
                  k++;
                  while (k < n && line[k] !== q) k += line[k] === "\\" ? 2 : 1;
                  if (k < n && line[k] === q) k++;
                  while (k < n && isHws(line[k]!)) k++;
                }
                if (k < n && line[k] === ")") linkEnd = k + 1;
                else failedAngleAfter = gt;
              }
            }
          } else {
            let k = tStart;
            let depth = 0;
            while (k < n) {
              const ck = line[k]!;
              if (isHws(ck)) {
                if (depth === 0 && k > tStart) {
                  let tq = k;
                  while (tq < n && isHws(line[tq]!)) tq++;
                  if (tq < n && (line[tq] === '"' || line[tq] === "'")) {
                    const q = line[tq]!;
                    tq++;
                    while (tq < n && line[tq] !== q) tq += line[tq] === "\\" ? 2 : 1;
                    if (tq < n && line[tq] === q) {
                      tq++;
                      while (tq < n && isHws(line[tq]!)) tq++;
                      if (tq < n && line[tq] === ")") linkEnd = tq + 1;
                    }
                  }
                }
                break;
              }
              if (ck === "\r" || ck === "\n") break;
              if (ck === "(") {
                depth++;
                if (depth > MAX_PAREN_DEPTH) break;
              } else if (ck === ")") {
                if (depth === 0) {
                  linkEnd = k + 1;
                  break;
                }
                depth--;
              }
              k++;
            }
          }
          if (linkEnd !== -1) {
            spans.push([i, linkEnd]);
            i = linkEnd;
            continue;
          }
        }
      }
      i++;
      continue;
    }

    if (ch === "<") {
      DISCORD_TOKEN_Y.lastIndex = i;
      const dm = DISCORD_TOKEN_Y.exec(line);
      if (dm) {
        spans.push([i, i + dm[0].length]);
        i += dm[0].length;
        continue;
      }
      if (i + 8 < n && (line[i + 1] === "h" || line[i + 1] === "H")) {
        BARE_URL_Y.lastIndex = i;
        const um = BARE_URL_Y.exec(line);
        if (um) {
          spans.push([i, i + um[0].length]);
          i += um[0].length;
          continue;
        }
      }
      i++;
      continue;
    }

    if ((ch === "h" || ch === "H") && i + 7 < n && (line[i + 4] === ":" || line[i + 5] === ":")) {
      BARE_URL_Y.lastIndex = i;
      const um = BARE_URL_Y.exec(line);
      if (um) {
        spans.push([i, i + um[0].length]);
        i += um[0].length;
        continue;
      }
    }

    i++;
  }

  return spans;
}

type SpanMarker = "***" | "**" | "__" | "~~" | "||" | "*" | "_";

interface EmphasisSnapshot {
  pos: number;
  codeIdx: number;
  protIdx: number;
  stack: SpanMarker[];
  atLineLead: boolean;
}

/**
 * Incremental O(N) Markdown emphasis & spoiler tracker across a single prose line.
 * Skips inline code spans, protected spans (URLs/links), backslash escapes, list bullets,
 * non-flanking `*`, and intraword `_` / `__`.
 */
class EmphasisTracker {
  private readonly line: string;
  private readonly codeSpans: readonly InlineCodeSpan[];
  private readonly protectedSpans: readonly Span[];
  private pos = 0;
  private codeIdx = 0;
  private protIdx = 0;
  private stack: SpanMarker[] = [];
  private atLineLead = true;

  constructor(line: string, codeSpans: readonly InlineCodeSpan[], protectedSpans: readonly Span[]) {
    this.line = line;
    this.codeSpans = codeSpans;
    this.protectedSpans = protectedSpans;
  }

  advanceTo(target: number): void {
    const line = this.line;
    const limit = Math.min(target, line.length);
    while (this.pos < limit) {
      while (this.codeIdx < this.codeSpans.length && this.codeSpans[this.codeIdx]!.end <= this.pos) this.codeIdx++;
      if (this.codeIdx < this.codeSpans.length && this.codeSpans[this.codeIdx]!.start <= this.pos) {
        this.atLineLead = false;
        this.pos = Math.min(this.codeSpans[this.codeIdx]!.end, limit);
        continue;
      }
      while (this.protIdx < this.protectedSpans.length && this.protectedSpans[this.protIdx]![1] <= this.pos) this.protIdx++;
      if (this.protIdx < this.protectedSpans.length && this.protectedSpans[this.protIdx]![0] <= this.pos) {
        this.atLineLead = false;
        this.pos = Math.min(this.protectedSpans[this.protIdx]![1], limit);
        continue;
      }

      const ch = line[this.pos]!;
      if (this.atLineLead && !isHws(ch) && ch !== ">" && ch !== "*") this.atLineLead = false;
      if (ch === "\\") {
        this.pos += 2;
        continue;
      }

      if (ch === "*") {
        // Scan at most 4 chars to detect 1/2/3 vs 4+ runs in O(1); skip 4+ runs in one linear sweep.
        let run = 0;
        while (run < 4 && this.pos + run < line.length && line[this.pos + run] === "*") run++;
        if (run >= 4) {
          while (this.pos < limit && line[this.pos] === "*") this.pos++;
          continue;
        }
        // Ignore a single `* ` list bullet at the start of the line.
        if (run === 1 && this.atLineLead && this.pos + 1 < line.length && isHws(line[this.pos + 1]!)) {
          this.atLineLead = false;
          this.pos += 1;
          continue;
        }
        if (run === 3 && this.pos + 3 <= limit) {
          this.toggle("***");
          this.pos += 3;
          continue;
        }
        if (run === 2 && this.pos + 2 <= limit) {
          this.toggle("**");
          this.pos += 2;
          continue;
        }
        if (run === 1) {
          const prev = this.pos > 0 ? line[this.pos - 1]! : "";
          const next = this.pos + 1 < line.length ? line[this.pos + 1]! : "";
          const prevSpace = !prev || isHws(prev);
          const nextSpace = !next || isHws(next);
          if (this.stack.includes("*")) {
            // Right-flanking closer: must not be preceded by whitespace.
            if (!prevSpace) this.toggle("*");
          } else {
            // Left-flanking opener: must be followed by non-whitespace, and not intraword math like `2*3`.
            const intrawordMath = prev >= "0" && prev <= "9" && next >= "0" && next <= "9";
            if (!nextSpace && !intrawordMath && (prevSpace || !isAlnum(prev))) {
              this.toggle("*");
            }
          }
          this.pos += 1;
          continue;
        }
        break;
      }

      if (ch === "_") {
        if (this.pos + 1 < line.length && line[this.pos + 1] === "_") {
          if (this.pos + 2 > limit) break;
          const prevWord = this.pos > 0 && isWordChar(line[this.pos - 1]!);
          const nextWord = this.pos + 2 < line.length && isWordChar(line[this.pos + 2]!);
          if (!(prevWord && nextWord)) this.toggle("__");
          this.pos += 2;
          continue;
        }
        // Single-underscore italic `_..._` (CommonMark intraword-safe rules)
        const prev = this.pos > 0 ? line[this.pos - 1]! : "";
        const next = this.pos + 1 < line.length ? line[this.pos + 1]! : "";
        const prevAlnum = Boolean(prev) && isAlnum(prev);
        const nextAlnum = Boolean(next) && isAlnum(next);
        if (this.stack.includes("_")) {
          if (prev && !isHws(prev) && !nextAlnum) this.toggle("_");
        } else {
          if (!prevAlnum && next && !isHws(next)) this.toggle("_");
        }
        this.pos += 1;
        continue;
      }

      if (ch === "~" && this.pos + 1 < line.length && line[this.pos + 1] === "~") {
        if (this.pos + 2 > limit) break;
        this.toggle("~~");
        this.pos += 2;
        continue;
      }

      if (ch === "|" && this.pos + 1 < line.length && line[this.pos + 1] === "|") {
        if (this.pos + 2 > limit) break;
        this.toggle("||");
        this.pos += 2;
        continue;
      }

      this.pos++;
    }
  }

  private toggle(marker: SpanMarker): void {
    const idx = this.stack.lastIndexOf(marker);
    if (idx !== -1) {
      this.stack.splice(idx, 1);
    } else {
      this.stack.push(marker);
    }
  }

  snapshot(): SpanMarker[] {
    return [...this.stack];
  }

  inSpoiler(): boolean {
    return this.stack.includes("||");
  }

  save(): EmphasisSnapshot {
    return {
      pos: this.pos,
      codeIdx: this.codeIdx,
      protIdx: this.protIdx,
      stack: [...this.stack],
      atLineLead: this.atLineLead,
    };
  }

  restore(s: EmphasisSnapshot): void {
    this.pos = s.pos;
    this.codeIdx = s.codeIdx;
    this.protIdx = s.protIdx;
    this.stack = [...s.stack];
    this.atLineLead = s.atLineLead;
  }
}

/** Word immediately before index `idx` on `line` (lowercased), returning both the word and its start index. */
function precedingWordInfo(line: string, idx: number): { word: string; start: number } {
  let end = idx;
  while (end > 0 && (isHws(line[end - 1]!) || line[end - 1] === "*" || line[end - 1] === "_")) {
    end--;
  }
  let start = end;
  while (start > 0 && isAlnum(line[start - 1]!)) start--;
  return { word: line.slice(start, end).toLowerCase(), start };
}

type LabelKind = "compound" | "verb-code" | "bare-code" | "short-auth" | "verb-auth";

const LABEL_RE = new RegExp(
  [
    // 1. Compound auth/device/verification/pairing code labels
    String.raw`(?<compound>(?<![A-Za-z0-9])(?:device|user|verification|verify|pairing|pair|one[- \u00A0]time|otp|login|log[- \u00A0]?in|sign[- \u00A0]?in|signin|auth(?:entication)?|activation|activate|confirmation|confirm|security|2fa|mfa|pin|connect(?:ion)?|link(?:ing)?)[ \t\u00A0-]+(?:code|passcode)(?![A-Za-z0-9])|(?<![A-Za-z0-9])(?:passcode|otp)(?![A-Za-z0-9]))`,
    // 2. Action verb + optional adjective + "code"
    String.raw`(?<verbCode>(?<![A-Za-z0-9])(?:enter|type|use|paste|input|copy|submit)[ \t\u00A0]+(?:(?:the|this|your)[ \t\u00A0]+)?(?:(?:device|user|verification|pairing|one[- \u00A0]time|login|sign[- \u00A0]?in|auth(?:entication)?|activation|confirmation|security|2fa|mfa|pin)[ \t\u00A0-]+)?code(?![A-Za-z0-9]))`,
    // 3. Standalone short auth labels ("2FA: 482910", "MFA: 482910", "PIN: 482910") — require explicit separator
    String.raw`(?<shortAuth>(?<![A-Za-z0-9])(?:2fa|mfa|pin)(?![A-Za-z0-9]))`,
    // 4. Standalone "code" (filtered by NON_AUTH_CODE_PREFIX + requires explicit separator)
    String.raw`(?<bareCode>(?<![A-Za-z0-9])code(?![A-Za-z0-9]))`,
    // 5. Action verb without the word "code" (only active when auth/login context is present)
    String.raw`(?<verbAuth>(?<![A-Za-z0-9])(?:enter|type|paste|input|submit)(?:[ \t\u00A0]+(?:this|the|your))?(?![A-Za-z0-9]))`,
  ].join("|"),
  "gi",
);

interface InlineMatch {
  prefixEnd: number;
  matchEnd: number;
  code: string;
  openMarkers: SpanMarker[];
  unclosedMarkers: SpanMarker[];
}

const TOKEN_END_FORBIDDEN = /[A-Za-z0-9_/@\\`+=#%&$]/;

/** True when the character(s) immediately after a code token indicate it is part of a larger identifier, base64, path, domain, or query. */
function isForbiddenTokenBoundary(line: string, end: number, openMarkers: readonly SpanMarker[]): boolean {
  if (end >= line.length) return false;
  const ch = line[end]!;
  // Allow closing Markdown underline `__` or italic `_` when open (and not followed by alnum).
  if (ch === "_") {
    if (line.startsWith("__", end) && openMarkers.includes("__") && (end + 2 >= line.length || !isWordChar(line[end + 2]!))) {
      return false;
    }
    if (openMarkers.includes("_") && (end + 1 >= line.length || !isAlnum(line[end + 1]!))) return false;
  }
  if (TOKEN_END_FORBIDDEN.test(ch)) return true;
  if ((ch === "." || ch === ":") && end + 1 < line.length && /[A-Za-z0-9/]/.test(line[end + 1]!)) return true;
  return false;
}

/** Consume matching closing spanning markers (in LIFO order) immediately after `end`, allowing an optional `.`/`!`/`?` before them. */
function consumeClosingSpanMarkers(
  line: string,
  end: number,
  openMarkers: readonly SpanMarker[],
): { newEnd: number; remaining: SpanMarker[] } {
  if (openMarkers.length === 0) return { newEnd: end, remaining: [] };

  const remaining = [...openMarkers];
  let cur = end;
  let consumedAny = false;

  // Peek optional sentence punctuation (., !, ?) if immediately followed by a matching closing spanning marker.
  if (cur < line.length && (line[cur] === "." || line[cur] === "!" || line[cur] === "?")) {
    const top = remaining[remaining.length - 1]!;
    if (line.startsWith(top, cur + 1)) {
      cur += 1;
    }
  }

  while (remaining.length > 0) {
    const top = remaining[remaining.length - 1]!;
    if (line.startsWith(top, cur)) {
      cur += top.length;
      remaining.pop();
      consumedAny = true;
    } else {
      break;
    }
  }

  return { newEnd: consumedAny ? cur : end, remaining: consumedAny ? remaining : [...openMarkers] };
}

/**
 * Unwrap nested formatting wrappers around a candidate code starting at `pos` on `line` in O(1) bounded window.
 */
function parseTokenAt(
  line: string,
  pos: number,
  spans: readonly Span[],
  codeByStart: ReadonlyMap<number, InlineCodeSpan>,
  kind: LabelKind,
  openMarkers: readonly SpanMarker[],
): { code: string; end: number; unclosedMarkers: SpanMarker[] } | null {
  if (pos >= line.length) return null;

  let cur = pos;
  const wrappers: string[] = [];
  let wrapped = false;

  for (let layer = 0; layer < 3 && cur < line.length; layer++) {
    if (line[cur] === "`") {
      const span = codeByStart.get(cur);
      if (!span || span.end - span.start > MAX_TOKEN_WINDOW) return null;
      let after = span.end;
      for (let w = wrappers.length - 1; w >= 0; w--) {
        const wm = wrappers[w]!;
        if (!line.startsWith(wm, after)) return null;
        after += wm.length;
      }
      if (overlapsSpan(pos, after, spans)) return null;
      const inner = span.inner.trim();
      if (kind === "verb-auth" && !HYPHEN_CODE_RE.test(inner) && !GOOGLE_CODE_RE.test(inner)) return null;
      if (!isDeviceCodeCandidate(inner, { allowSpaceGroup: true })) return null;
      if (isForbiddenTokenBoundary(line, after, openMarkers)) return null;
      const closed = consumeClosingSpanMarkers(line, after, openMarkers);
      return { code: inner, end: closed.newEnd, unclosedMarkers: closed.remaining };
    }

    let wm: string | null = null;
    if (line.startsWith("***", cur) && !openMarkers.includes("***")) wm = "***";
    else if (line.startsWith("**", cur) && !openMarkers.includes("**")) wm = "**";
    else if (line.startsWith("__", cur) && !openMarkers.includes("__")) wm = "__";
    else if (line[cur] === "*" && line[cur + 1] !== "*" && !openMarkers.includes("*")) wm = "*";
    else if (line[cur] === "_" && line[cur + 1] !== "_" && !openMarkers.includes("_")) wm = "_";
    else if (line[cur] === '"' || line[cur] === "'") wm = line[cur]!;

    if (!wm) break;
    wrappers.push(wm);
    wrapped = true;
    cur += wm.length;
  }

  const win = line.slice(cur, cur + MAX_TOKEN_WINDOW);
  let rawToken = "";
  let allowSpace = false;

  if (wrapped) {
    const spaceM = win.match(/^(?:\d{4}[ \u00A0]\d{4}|\d{3}[ \u00A0]\d{3})/);
    if (spaceM) {
      rawToken = spaceM[0];
      allowSpace = true;
    }
  } else {
    const spaceM = win.match(
      /^(?:\d{4}[ \u00A0]\d{4}|\d{3}[ \u00A0]\d{3})(?=$|[.,;!?)\]}—–-]|(?:\*\*\*|\*\*|__|~~|_|\*)|[ \t\u00A0]+(?:\(|—|–|$))/,
    );
    if (spaceM) {
      rawToken = spaceM[0];
      allowSpace = true;
    }
  }

  if (!rawToken) {
    const gMatch = win.match(/^G-\d{6}(?![A-Za-z0-9-])/);
    if (gMatch) {
      rawToken = gMatch[0];
    } else {
      const plain = win.match(/^[A-Z0-9]+(?:-[A-Z0-9]+)*/);
      if (!plain) return null;
      rawToken = plain[0];
    }
  }

  let end = cur + rawToken.length;

  if (end < line.length && line[end] === "-" && end + 1 < line.length && isAlnum(line[end + 1]!)) {
    return null;
  }

  for (let w = wrappers.length - 1; w >= 0; w--) {
    const wm = wrappers[w]!;
    if (!line.startsWith(wm, end)) return null;
    end += wm.length;
  }

  if (overlapsSpan(pos, end, spans)) return null;
  if (isForbiddenTokenBoundary(line, end, openMarkers)) return null;

  if (kind === "verb-auth" && !HYPHEN_CODE_RE.test(rawToken) && !GOOGLE_CODE_RE.test(rawToken)) return null;
  if (!isDeviceCodeCandidate(rawToken, { allowSpaceGroup: allowSpace })) return null;

  const closed = consumeClosingSpanMarkers(line, end, openMarkers);
  return { code: rawToken, end: closed.newEnd, unclosedMarkers: closed.remaining };
}

const SEP_WINDOW_Y = /[ \t\u00A0]*(?:\([^()\n]{1,60}\)[ \t\u00A0]*)?(?::(?=[ \t\u00A0*`_"'A-Z0-9])|=|->|→|—|–|\bis\b[ \t\u00A0]*:?)/iy;

/** True when index `start..end` touches a snake_case `_` (allows Markdown `__` and flanking `_` italics). */
function isSnakeCaseBoundary(line: string, start: number, end: number): boolean {
  if (start > 0 && line[start - 1] === "_") {
    const isMdUnderline = start >= 2 && line[start - 2] === "_" && (start === 2 || !isWordChar(line[start - 3]!));
    const isMdItalic = (start === 1 || !isWordChar(line[start - 2]!)) && line[start - 1] === "_";
    if (!isMdUnderline && !isMdItalic) return true;
  }
  if (end < line.length && line[end] === "_") {
    const isMdUnderline = end + 1 < line.length && line[end + 1] === "_" && (end + 2 >= line.length || !isWordChar(line[end + 2]!));
    const isMdItalic = end + 1 >= line.length || !isWordChar(line[end + 1]!);
    if (!isMdUnderline && !isMdItalic) return true;
  }
  return false;
}

/** Find the first eligible labelled device code on `line`, or null. Strictly O(N). */
function findFirstInlineMatch(line: string, hasAuthContext: boolean): InlineMatch | null {
  const { spans: codeSpans, byStart: codeByStart } = scanInlineCodeSpans(line);
  const protectedSpans = findProtectedSpans(line, codeByStart);
  const tracker = new EmphasisTracker(line, codeSpans, protectedSpans);

  LABEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = LABEL_RE.exec(line)) !== null) {
    const labelStart = m.index;
    const labelEnd = labelStart + m[0].length;
    if (insideInlineCode(labelStart, codeSpans) || overlapsSpan(labelStart, labelEnd, protectedSpans)) continue;
    if (isSnakeCaseBoundary(line, labelStart, labelEnd)) continue;

    let kind: LabelKind;
    if (m.groups?.compound) kind = "compound";
    else if (m.groups?.verbCode) kind = "verb-code";
    else if (m.groups?.shortAuth) kind = "short-auth";
    else if (m.groups?.bareCode) kind = "bare-code";
    else kind = "verb-auth";

    if (kind === "verb-auth" && !hasAuthContext) continue;

    if (kind === "bare-code") {
      if (labelStart > 0) {
        const chBefore = line[labelStart - 1]!;
        if (chBefore === "-" || chBefore === "." || chBefore === "/" || chBefore === "\\") continue;
      }
      const prev1 = precedingWordInfo(line, labelStart);
      if (prev1.word && Object.hasOwn(NON_AUTH_CODE_PREFIX, prev1.word)) continue;
      if (prev1.word === "with") {
        const prev2 = precedingWordInfo(line, prev1.start);
        if (prev2.word && Object.hasOwn(EXIT_WITH_VERBS, prev2.word)) continue;
      }
    }

    tracker.advanceTo(labelEnd);
    if (tracker.inSpoiler()) continue;

    // Checkpoint tracker at labelEnd so failed lookahead through SEP_WINDOW_Y never overshoots inner labels.
    const savedAtLabel = tracker.save();

    let pos = labelEnd;
    let sepEnd = labelEnd;
    let hasExplicitSep = false;

    const matchesExactMarker = (marker: SpanMarker, at: number): boolean => {
      if (!line.startsWith(marker, at)) return false;
      const ch = marker[0]!;
      return line[at + marker.length] !== ch;
    };

    const consumeClosingOpenMarkers = () => {
      let curMarkers = tracker.snapshot();
      while (curMarkers.length > 0) {
        const top = curMarkers[curMarkers.length - 1]!;
        if (!matchesExactMarker(top, pos)) break;
        const beforeClose = tracker.save();
        const prevLen = curMarkers.length;
        const nextPos = pos + top.length;
        tracker.advanceTo(nextPos);
        const nextMarkers = tracker.snapshot();
        if (nextMarkers.length >= prevLen) {
          tracker.restore(beforeClose);
          break;
        }
        pos = nextPos;
        sepEnd = pos;
        curMarkers = nextMarkers;
      }
    };

    consumeClosingOpenMarkers();

    SEP_WINDOW_Y.lastIndex = pos;
    const sepMatch = SEP_WINDOW_Y.exec(line);
    if (sepMatch) {
      hasExplicitSep = true;
      pos += sepMatch[0].length;
      sepEnd = pos;
      tracker.advanceTo(pos);
      consumeClosingOpenMarkers();
    }

    if ((kind === "bare-code" || kind === "short-auth") && !hasExplicitSep) {
      tracker.restore(savedAtLabel);
      continue;
    }

    const wsStart = pos;
    while (pos < line.length && isHws(line[pos]!)) pos++;
    if (!hasExplicitSep && pos === wsStart) {
      tracker.restore(savedAtLabel);
      continue;
    }

    if (tracker.inSpoiler()) {
      tracker.restore(savedAtLabel);
      continue;
    }

    const openMarkers = tracker.snapshot();
    const parsed = parseTokenAt(line, pos, protectedSpans, codeByStart, kind, openMarkers);
    if (!parsed) {
      tracker.restore(savedAtLabel);
      continue;
    }

    return {
      prefixEnd: sepEnd,
      matchEnd: parsed.end,
      code: parsed.code,
      openMarkers,
      unclosedMarkers: parsed.unclosedMarkers,
    };
  }
  return null;
}

/** Trim trailing horizontal whitespace using a backward index loop (zero regex backtracking). */
function trimEndHws(s: string): string {
  let end = s.length;
  while (end > 0 && isHws(s[end - 1]!)) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Strip trailing Markdown emphasis characters (`*`, `_`, `~`) via a linear backward scan. */
function stripTrailingEmphasis(s: string): string {
  let end = s.length;
  while (end > 0) {
    const ch = s[end - 1]!;
    if (ch === "*" || ch === "_" || ch === "~") end--;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

/** Normalize the label prefix placed right above the fenced code block (strictly O(1) at tail). */
function cleanPrefix(rawPrefix: string, openMarkers: readonly SpanMarker[]): string {
  let p = trimEndHws(rawPrefix);
  // Replace a dangling "=", "->", "→", "—", "–" separator at the end of the prefix with ":".
  if (p.endsWith("->")) {
    p = `${trimEndHws(p.slice(0, -2))}:`;
  } else if (p.length > 0) {
    const last = p[p.length - 1]!;
    if (last === "=" || last === "→" || last === "—" || last === "–") {
      p = `${trimEndHws(p.slice(0, -1))}:`;
    }
  }
  for (let i = openMarkers.length - 1; i >= 0; i--) {
    p += openMarkers[i]!;
  }
  return p;
}

/**
 * True when a prose line ends with a code-prompt trigger expecting a standalone code on the next line.
 * Bounded to the last `MAX_PROMPT_TAIL` chars with backward index scans — strictly O(1) worst-case.
 */
function isNextLineCodePrompt(line: string, hasAuthContext: boolean): boolean {
  const trimmedEnd = trimEndHws(line);
  if (!trimmedEnd) return false;
  const tail = trimmedEnd.length > MAX_PROMPT_TAIL ? trimmedEnd.slice(-MAX_PROMPT_TAIL) : trimmedEnd;

  const bare = trimEndHws(stripTrailingEmphasis(tail));
  if (!bare) return false;

  // Must end with a prompt separator (`->`, `:`, `—`, `–`, `→`)
  let beforeSep: string;
  if (bare.endsWith("->")) {
    beforeSep = trimEndHws(bare.slice(0, -2));
  } else {
    const last = bare[bare.length - 1]!;
    if (last !== ":" && last !== "—" && last !== "–" && last !== "→") return false;
    beforeSep = trimEndHws(bare.slice(0, -1));
  }

  // Strip trailing emphasis and an optional parenthetical note like "(expires in 15 min)"
  let s = trimEndHws(stripTrailingEmphasis(beforeSep));
  if (s.endsWith(")")) {
    const openParen = s.lastIndexOf("(");
    if (openParen !== -1 && s.length - openParen <= 62 && !s.slice(openParen + 1, -1).includes("(")) {
      s = trimEndHws(stripTrailingEmphasis(s.slice(0, openParen)));
    }
  }
  if (!s) return false;

  // Helper: read one trailing alphanumeric word ending at `idx`, skipping emphasis markers `*` / `~`.
  // Preserves `.` and single `_` so `err.code:` and `exit_code:` are cleanly detected and rejected.
  const readPrevWord = (str: string, endIdx: number): { word: string; start: number; sepBefore: string } => {
    let end = endIdx;
    while (end > 0 && (isHws(str[end - 1]!) || str[end - 1] === "*" || str[end - 1] === "~")) end--;
    // Strip Markdown `__` underline only (not single `_` snake_case)
    while (end >= 2 && str[end - 1] === "_" && str[end - 2] === "_") end -= 2;
    let start = end;
    while (start > 0 && isAlnum(str[start - 1]!)) start--;
    const sepBefore = start > 0 ? str[start - 1]! : "";
    return { word: str.slice(start, end).toLowerCase(), start, sepBefore };
  };

  let cur = s.length;
  let lastWord = readPrevWord(s, cur);
  if (!lastWord.word) return false;

  // Allow optional trailing "below" or "here" ("Enter the code below:")
  if (lastWord.word === "below" || lastWord.word === "here") {
    cur = lastWord.start;
    lastWord = readPrevWord(s, cur);
    if (!lastWord.word) return false;
  }

  // Reject snake_case (`exit_code:`, `error_code:`), property access (`err.code:`), and URL/path segments (`/code:`)
  if (lastWord.sepBefore === "." || lastWord.sepBefore === "/" || lastWord.sepBefore === "\\") return false;
  if (lastWord.sepBefore === "_") {
    const isMdUnderline =
      lastWord.start >= 2 &&
      s[lastWord.start - 2] === "_" &&
      (lastWord.start === 2 || !isWordChar(s[lastWord.start - 3]!));
    if (!isMdUnderline) return false;
  }

  if (Object.hasOwn(NEXT_LINE_CODE_LABELS, lastWord.word)) {
    // Check preceding word(s) against NON_AUTH_CODE_PREFIX and EXIT_WITH_VERBS
    let prevStart = lastWord.start;
    // Skip a hyphen connecting a compound word like `exit-code:` or `device-code:`
    if (prevStart > 0 && s[prevStart - 1] === "-") prevStart--;
    const prev1 = readPrevWord(s, prevStart);
    if (prev1.word && Object.hasOwn(NON_AUTH_CODE_PREFIX, prev1.word)) return false;
    if (prev1.word === "with") {
      const prev2 = readPrevWord(s, prev1.start);
      if (prev2.word && Object.hasOwn(EXIT_WITH_VERBS, prev2.word)) return false;
    }
    return true;
  }

  if (hasAuthContext) {
    let verb = lastWord;
    if (verb.word === "this" || verb.word === "the" || verb.word === "your") {
      verb = readPrevWord(s, verb.start);
    }
    if (verb.word && Object.hasOwn(NEXT_LINE_AUTH_VERBS, verb.word)) return true;
  }

  return false;
}

/** Parse a standalone code line (after a code-prompt line). */
function parseStandaloneCodeLine(line: string): { code: string; trailing: string } | null {
  const { byStart: codeByStart } = scanInlineCodeSpans(line);
  const protectedSpans = findProtectedSpans(line, codeByStart);

  // Strip optional bullet/quote lead ("- ", "* ", "• ", "> ")
  const lead = line.match(/^[ \t\u00A0]*(?:[-*•>][ \t\u00A0]+)?/);
  const pos = lead ? lead[0].length : 0;
  if (pos >= line.length) return null;

  const parsed = parseTokenAt(line, pos, protectedSpans, codeByStart, "compound", []);
  if (parsed) {
    const rest = line.slice(parsed.end).trim();
    if (rest === "" || /^[.!?]$/.test(rest)) return { code: parsed.code, trailing: "" };
    if (/^(?:\([^)]+\)[.!?]?|[—–-][ \t\u00A0]+\S.*)$/.test(rest)) return { code: parsed.code, trailing: rest };
  }

  // Handle bold/underlined standalone line wrapping code + note, e.g. `**CZVN-CNSK (expires in 15 min)**`
  const body = line.slice(pos).trim();
  for (const marker of ["***", "**", "__"] as const) {
    if (body.length > marker.length * 2 && body.startsWith(marker) && body.endsWith(marker)) {
      const inner = body.slice(marker.length, -marker.length).trim();
      const innerScan = scanInlineCodeSpans(inner);
      const innerProt = findProtectedSpans(inner, innerScan.byStart);
      const innerParsed = parseTokenAt(inner, 0, innerProt, innerScan.byStart, "compound", []);
      if (innerParsed) {
        const rest = inner.slice(innerParsed.end).trim();
        if (rest === "" || /^[.!?]$/.test(rest)) return { code: innerParsed.code, trailing: "" };
        if (/^(?:\([^)]+\)[.!?]?|[—–-][ \t\u00A0]+\S.*)$/.test(rest)) {
          return { code: innerParsed.code, trailing: `${marker}${rest}${marker}` };
        }
      }
    }
  }

  return null;
}

/** Format one prose line (outside fenced blocks), splitting out any matched device codes into fenced blocks. */
function formatProseLine(line: string, prevAuthContext: boolean, depth = 0): { lines: string[]; matched: boolean } {
  if (depth >= MAX_MATCHES_PER_LINE) return { lines: [line], matched: false };
  const hasAuthContext = prevAuthContext || AUTH_CONTEXT_RE.test(line);
  const hit = findFirstInlineMatch(line, hasAuthContext);
  if (!hit) return { lines: [line], matched: false };

  const prefix = cleanPrefix(line.slice(0, hit.prefixEnd), hit.openMarkers);
  const block = formatCodeBlock(hit.code);
  let tail = line.slice(hit.matchEnd).trim();
  const unclosed = [...hit.unclosedMarkers];

  const out: string[] = [];
  if (prefix) out.push(prefix);
  out.push(block);

  // Drop lone sentence-ending punctuation (".", "!", "?") so we never emit an orphan punctuation line.
  if (tail && !/^[.!?]$/.test(tail)) {
    // Strip leading joiner punctuation (", ", "; ", "· ", "— ", "– ")
    tail = tail.replace(/^[,;·—–][ \t\u00A0]*/, "").trim();

    // Cancel any unclosed spanning emphasis markers that close immediately at the start of `tail`
    // (e.g. `**Device code: CZVN-CNSK,** expires in 15 min` -> `,` stripped, then `**` cancels cleanly).
    while (unclosed.length > 0 && tail.length > 0) {
      const top = unclosed[unclosed.length - 1]!;
      if (tail.startsWith(top)) {
        tail = tail.slice(top.length).trim();
        unclosed.pop();
        // Also strip a joiner immediately after the cancelled closing marker (e.g. `** — expires...`)
        tail = tail.replace(/^[,;·—–][ \t\u00A0]*/, "").trim();
      } else {
        break;
      }
    }

    if (tail && !/^[.!?]$/.test(tail)) {
      if (unclosed.length > 0) {
        const reopen = unclosed.join("");
        const strippedTail = tail.replace(/(?:\*\*\*|\*\*|__|~~|\*|_)/g, "").trim();
        if (strippedTail && !/^[.!?]$/.test(strippedTail)) {
          tail = `${reopen}${tail}`;
          const next = formatProseLine(tail, hasAuthContext, depth + 1);
          out.push(...next.lines);
        }
      } else {
        const next = formatProseLine(tail, hasAuthContext, depth + 1);
        out.push(...next.lines);
      }
    }
  }

  return { lines: out, matched: true };
}

/**
 * Scan outbound Discord text and promote bare, bold, underlined, quoted, or inline-backticked
 * device, verification, and pairing codes into tap-to-copy fenced code blocks (```` ```\nCODE\n``` ````).
 *
 * Existing fenced code blocks, inline code snippets, URLs, markdown links, Discord mentions,
 * spoilers, secrets, and redacted placeholders are left completely untouched. Idempotent and O(N).
 */
export function formatDeviceCodes(text: string): string {
  if (!text) return text;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];

  let fence: { char: "`" | "~"; len: number } | null = null;
  let prevAuthContext = false;
  let pendingPrompt = false;
  let blanksSincePrompt = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fence) {
      out.push(line);
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      continue;
    }

    const open = matchFenceOpen(line);
    if (open) {
      fence = open;
      pendingPrompt = false;
      blanksSincePrompt = 0;
      out.push(line);
      continue;
    }

    if (line.trim() === "") {
      if (pendingPrompt) {
        blanksSincePrompt++;
        if (blanksSincePrompt > 1) pendingPrompt = false;
      }
      out.push(line);
      continue;
    }

    // Check next-line standalone code after a prompt line (e.g. "Device code:\n**CZVN-CNSK**")
    if (pendingPrompt) {
      const standalone = parseStandaloneCodeLine(line);
      if (standalone) {
        out.push(formatCodeBlock(standalone.code));
        if (standalone.trailing) out.push(standalone.trailing);
        pendingPrompt = false;
        blanksSincePrompt = 0;
        continue;
      }
      pendingPrompt = false;
      blanksSincePrompt = 0;
    }

    const lineHasAuth = AUTH_CONTEXT_RE.test(line);
    const res = formatProseLine(line, prevAuthContext);
    out.push(...res.lines);

    if (!res.matched && isNextLineCodePrompt(line, prevAuthContext || lineHasAuth)) {
      pendingPrompt = true;
      blanksSincePrompt = 0;
    }
    prevAuthContext = lineHasAuth;
  }

  return out.join("\n");
}
