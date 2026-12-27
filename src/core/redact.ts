/**
 * Canonical secret & privacy redactor for the OMP Discord bot.
 * Unifies all rules from src/redact.ts, src/quickreply.ts, and src/secrets.ts,
 * plus provider keys (Anthropic, OpenRouter, Unrestricted), URL credentials,
 * HTTP auth/cookie headers, bot one-time URLs, runtime secret files/env vars,
 * and deep recursive value redaction.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { knownSecretValues } from "../security/secrets.ts";

export interface RedactTextResult {
  text: string;
  redacted: string[];
}

export interface RefreshSecretOptions {
  home?: string;
  env?: Record<string, string | undefined>;
  includeKnownSecrets?: boolean;
}
export interface RedactValueOptions {
  maxDepth?: number;
  maxArrayLen?: number;
  maxObjectKeys?: number;
}

interface RedactRule {
  name: string;
  re?: RegExp;
  replace?: string | ((...args: string[]) => string);
  apply?: (text: string) => string;
  guard?: (text: string) => boolean;
}

const ID_VALUE = String.raw`((?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{4,19})`;
const NOT_ALREADY_REDACTED = String.raw`(?!\[(?:REDACTED(?:-[A-Z-]+)?|SENSITIVE-REDACTED)\])`;

const NON_SENSITIVE_OBJECT_KEY_RE =
  /^(?:bypass[_-]?[a-z0-9]*|author(?:id|name|handle|tag|avatar|url|ed[_-]?by)?|.*tokens|tokenizer.*|o?auth[_-]?(?:provider|mode|type|method|status|flow|scope|url|uri|domain|issuer))$/i;

const SENSITIVE_OBJECT_KEY_RE =
  /(?:api|private|secret|access|signing|shortcut|auth|encrypt(?:ion)?|client)[_-]?key|apikey|pass(?:word|wd|phrase)|(?:^|[_-])pass$|secret(?!ary)|token(?!s(?:$|[_-])|iz)|(?:^|[_-])auth$|authorization|cookie|credential|private|webhook|dsn|topic/i;

function isSensitiveObjectKey(key: string): boolean {
  return !NON_SENSITIVE_OBJECT_KEY_RE.test(key) && SENSITIVE_OBJECT_KEY_RE.test(key);
}

const ENV_SECRET_KEY_RE =
  /^(?:DISCORD_.*(?:TOKEN|SECRET|KEY|WEBHOOK).*|.*TOKEN.*|.*SECRET.*|.*API_KEY.*|.*APIKEY.*|.*PASSWORD.*|.*PASSWD.*|.*PRIVATE_KEY.*|.*CREDENTIAL.*|.*COOKIE.*|.*WEBHOOK.*)$/i;
const IGNORED_SECRET_VALUE_RE = /^(?:true|false|null|none|undefined|\d+)$/i;
const TOKEN_SHAPED_VALUE_RE = /(?:[0-9._~+/=-]|[a-z][A-Z]|[A-Z]{2})/;
export const KV_SECRET_KEY = String.raw`(?:[A-Za-z0-9_.-]{0,40}(?:password|passwd|passphrase|secret(?!ary)|(?:api|private|access|signing|shortcut|encrypt(?:ion)?|client|auth)[_-]?key|apikey|credentials?|cookie)[A-Za-z0-9_.-]{0,40}|(?:[A-Za-z0-9_.-]{0,40}[_.-])?[A-Za-z0-9]{0,20}token(?:[_.-]?(?:val(?:ue)?|str(?:ing)?|secret|key|data))?|(?:[A-Za-z0-9_.-]{0,40}[_.-])?auth(?:[_.-]?header)?)`;

const MAX_STRING_LEN = 4000;
const MAX_ARRAY_LEN = 50;
const MAX_OBJECT_KEYS = 200;
const DEFAULT_MAX_DEPTH = 8;
const PEM_BASE64_LINE_RE = /^[A-Za-z0-9+/=]{16,}$/;
const PEM_END_PRIVATE_KEY_RE = /^-----END [A-Z0-9 ]*PRIVATE KEY-----/;

/** O(N) truncated PEM private-key tail redactor (contiguous base64 lines before `-----END ... PRIVATE KEY-----`). */
function redactPemPrivateKeyTails(text: string): string {
  if (!text.includes("PRIVATE KEY-----") || !text.includes("-----END ")) return text;
  const lines: string[] = [];
  const seps: string[] = [];
  let start = 0;
  // Same line starts as a regex `^` with the m flag: LF, CR, U+2028 and U+2029.
  for (const m of text.matchAll(/\r\n|[\n\r\u2028\u2029]/g)) {
    lines.push(text.slice(start, m.index));
    seps.push(m[0]);
    start = m.index + m[0].length;
  }
  lines.push(text.slice(start));
  seps.push("");

  const drop = new Uint8Array(lines.length);
  let changed = false;
  for (let i = 1; i < lines.length; i++) {
    const endMatch = lines[i]!.match(PEM_END_PRIVATE_KEY_RE);
    if (!endMatch) continue;
    let j = i - 1;
    while (j >= 0 && !drop[j] && PEM_BASE64_LINE_RE.test(lines[j]!)) j--;
    const firstBase64 = j + 1;
    if (firstBase64 < i) {
      for (let k = firstBase64; k < i; k++) drop[k] = 1;
      lines[i] = `[REDACTED-PRIVATE-KEY]${lines[i]!.slice(endMatch[0].length)}`;
      changed = true;
    }
  }
  if (!changed) return text;
  let out = "";
  for (let i = 0; i < lines.length; i++) {
    if (drop[i]) continue;
    out += lines[i]! + seps[i]!;
  }
  return out;
}

/** Only a mark, also with the metadata labels that a filter keeps behind it. */
const ALREADY_REDACTED_RE = /^\[redacted[a-z -]{0,30}\](?: (?:(?:evidence|verified):|🧹 ?tab closed))*$/iu;
const REDACTED_MARK_RE = /^\[(?:REDACTED(?:-[A-Z-]+)?|SENSITIVE-REDACTED)\]$/;

/**
 * Replaces every JWT (`eyJ…` plus two more dot-separated base64url parts). A run that starts no JWT is matched as a whole
 * and stays: the later `eyJ` in it start none either, and to try each of them again is quadratic (`eyJ-eyJ-…`).
 */
export function replaceJwts(text: string, mark = "[REDACTED-SECRET]"): string {
  return text.replace(/\beyJ(?:[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}|[\w-]*)/g, (m) => (m.includes(".") ? mark : m));
}

/** Shorter values are no secrets (same as the `{6,}` in the kv-secret regexes). */
const MIN_KV_VALUE = 6;

/**
 * The pattern of a label and its separator, up to the value: `\"secret\":`, `"secret":` or `secret=`.
 * Groups 1 and 2 are the backslashes and the quote before the label. The quote behind it can have more backslashes, when
 * another rule took the ones before the label.
 */
export function escapedLabelRe(quotedKey: string, plainKey = quotedKey): RegExp {
  return new RegExp(String.raw`(?:(?<!\\)(\\*)(["'])(?:${quotedKey})\\*\2|\b(?:${plainKey}))[ \t]*[=:][ \t]*`, "gi");
}

const ESCAPED_KV_KEY_RE = escapedLabelRe(`${KV_SECRET_KEY}|(?:proxy-)?authorization`);

/**
 * End of a quoted value whose opening quote has `level` backslashes, or the end of the line (or of the string around it) when it is cut off.
 * JSON in a JSON string doubles the backslashes: at level 1, `\"` and `\\\\\"` close the value, `\\\"` is a quote inside it.
 */
function escapedValueEnd(text: string, from: number, quote: string, level: number): number {
  let run = 0;
  let i = from;
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") break;
    if (ch === "\\") {
      run++;
      continue;
    }
    if (ch === quote && run >= level && run % (2 * (level + 1)) === level) return i - level;
    // The quote of the string around it: the value was cut off, and the text after that string stays. With almost no
    // value before it, the value can stand in the next string of the line (streamed parts), so the scan goes on.
    if (ch === quote && run < level && i - run - from >= MIN_KV_VALUE && /^[ \t]*(?:[,}\]\r\n]|$)/.test(text.slice(i + 1, i + 20))) return i - run;
    run = 0;
  }
  return i;
}

/** End of a list or object value: after its closing bracket, or the end of the line when it is cut off. */
function escapedGroupEnd(text: string, from: number): number {
  let depth = 0;
  let quote = "";
  let level = 0;
  let run = 0;
  let i = from;
  for (; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") break;
    if (ch === "\\") {
      run++;
      continue;
    }
    if (quote) {
      if (ch === quote && run >= level && run % (2 * (level + 1)) === level) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      level = run;
    } else if (ch === "[" || ch === "{") depth++;
    else if ((ch === "]" || ch === "}") && --depth === 0) return i + 1;
    run = 0;
  }
  return i;
}

export interface EscapedSecretOptions {
  /** From `escapedLabelRe`. */
  label: RegExp;
  /** Shorter values stay. */
  min: number;
  /** Also hide a list or object as a whole. */
  groups?: boolean;
  mark: (value: string) => string;
}

/**
 * Hides the values in JSON that is itself inside a string (`{\"secret\":\"…\"}`, any depth). Labels and quotes stay.
 * Run it on the finished text, AFTER every other rule and every other pass: a hidden value can hold a label that one of
 * them needs. Only then it can never show a value that they hide.
 */
export function hideEscapedSecrets(text: string, opts: EscapedSecretOptions): string {
  if (!text.includes("\\")) return text;
  const label = new RegExp(opts.label);
  const opener = /(\\*)(["'])/y;
  const bare = /[^\s"',;}{]+/y;
  let out = "";
  let copied = 0;
  for (let m = label.exec(text); m; m = label.exec(text)) {
    const at = m.index + m[0].length;
    opener.lastIndex = at;
    const open = opener.exec(text);
    const level = open?.[1]!.length ?? 0;
    // Plain quotes belong to the kv-secret regexes.
    if (level === 0 && !m[0].includes("\\")) continue;
    let from = at;
    let end: number;
    if (open) {
      from = opener.lastIndex;
      end = escapedValueEnd(text, from, open[2]!, level);
    } else if (opts.groups && (text[at] === "[" || text[at] === "{")) {
      end = escapedGroupEnd(text, at);
    } else {
      bare.lastIndex = at;
      end = bare.test(text) ? bare.lastIndex : at;
    }
    if (end - from < opts.min) continue;
    label.lastIndex = end;
    const value = text.slice(from, end);
    if (ALREADY_REDACTED_RE.test(value)) continue;
    out += text.slice(copied, from) + opts.mark(value);
    copied = end;
  }
  return copied === 0 ? text : out + text.slice(copied);
}

const RULES: RedactRule[] = [
  // 1. PEM private keys (full, truncated start, or truncated end; real or escaped newlines)
  {
    name: "pem-private-key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?:\r?\n|\\n)(?:Proc-Type|DEK-Info):(?:(?!\\n)[^\r\n])*)*(?:(?:(?:\r?\n|\\n)[ \t]*)*(?:(?:\r?\n|\\n)[A-Za-z0-9+/=]+)+)?(?:(?:\r?\n|\\n)-----END [A-Z0-9 ]*PRIVATE KEY-----)?/g,
    replace: "[REDACTED-PRIVATE-KEY]",
    guard: (text) => text.includes("-----BEGIN "),
  },
  {
    name: "pem-private-key",
    apply: redactPemPrivateKeyTails,
  },

  // 2. Bot one-time setup / secret-drop URLs
  {
    name: "secret-drop-url",
    re: /\/secret-drop\/(?!\[REDACTED-TOKEN\])[A-Za-z0-9_-]+/g,
    replace: "/secret-drop/[REDACTED-TOKEN]",
  },
  {
    name: "firstmate-setup-url",
    re: /\/(firstmate|chief)\/setup\/(?!\[REDACTED-TOKEN\])[A-Za-z0-9_-]+/g,
    replace: "/$1/setup/[REDACTED-TOKEN]",
  },

  // 3. URL-embedded credentials: https://user:pass@host -> https://[REDACTED-CRED]@host
  {
    name: "url-credentials",
    // The lookbehind tries each scheme run once (linear); the scheme stays in the text.
    re: /(?<![a-zA-Z0-9+.-])([0-9+.-]*[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?!\[REDACTED-CRED\]@)([^\s/@:?#]*:[^\s/@?#]+)@/g,
    replace: "$1[REDACTED-CRED]@",
    guard: (text) => text.includes("://") && text.includes("@"),
  },

  // 4. Specific provider API keys & tokens (before generic sk-/rk-/pk- and KV rules)
  {
    name: "discord-webhook",
    re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w.-]+/gi,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "discord-token",
    re: /\b[MNO][A-Za-z\d_-]{23,27}\.[\w-]{6}\.[\w-]{27,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "gitlab-token",
    re: /\b(?:glpat|gldt|glrt|glsoat|gloas)-[A-Za-z0-9_-]{16,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "google-api-key",
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "slack-token",
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "unrestricted-key",
    re: /\bunr_sk_[A-Za-z0-9_-]{16,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "anthropic-key",
    re: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "openrouter-key",
    re: /\bsk-or-[A-Za-z0-9_-]{16,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "api-key",
    re: /\b(?:sk|rk|pk)[-_][A-Za-z0-9_-]{20,}\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "github-token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
    replace: "[REDACTED-SECRET]",
  },
  {
    name: "jwt",
    guard: (text) => text.includes("eyJ"),
    apply: (text) => replaceJwts(text),
  },
  {
    name: "aws-access-key",
    re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    replace: "[REDACTED-SECRET]",
  },

  // 5. HTTP sensitive headers (JSON-quoted, full header lines, and inline headers)
  {
    name: "http-header",
    re: new RegExp(
      String.raw`(["'])(proxy-authorization|authorization|x-api-key|set-cookie|cookie)\1(\s*:\s*)(["'])` +
        NOT_ALREADY_REDACTED +
        String.raw`(?:\\.|[^"'\\\r\n])+\4`,
      "gi",
    ),
    replace: "$1$2$1$3$4[REDACTED-SECRET]$4",
  },
  {
    name: "http-header",
    re: new RegExp(
      String.raw`\b(proxy-authorization|authorization)([ \t]*:[ \t]*)` +
        NOT_ALREADY_REDACTED +
        String.raw`(?:Bearer|Basic|Token|Digest|ApiKey|Bot|OAuth)[ \t]+[^\s"',;\r\n]+`,
      "gi",
    ),
    replace: "$1$2[REDACTED-SECRET]",
  },
  {
    name: "http-header",
    re: new RegExp(
      String.raw`\b(proxy-authorization|authorization)([ \t]*:[ \t]*)` +
        NOT_ALREADY_REDACTED +
        String.raw`([^\s"',;\r\n]{8,})(?=$|[\s"',;\r\n])`,
      "gi",
    ),
    replace: (m, header, sep, val) => {
      if (!TOKEN_SHAPED_VALUE_RE.test(val)) return m;
      return `${header}${sep}[REDACTED-SECRET]`;
    },
  },
  {
    name: "http-header",
    re: new RegExp(
      String.raw`\b(x-api-key)([ \t]*:[ \t]*)` +
        NOT_ALREADY_REDACTED +
        String.raw`[^\s"',;\r\n]+`,
      "gi",
    ),
    replace: "$1$2[REDACTED-SECRET]",
  },
  {
    name: "http-header",
    re: new RegExp(
      String.raw`(^|[\r\n])([ \t]*(?:set-cookie|cookie)[ \t]*:[ \t]*)` +
        NOT_ALREADY_REDACTED +
        String.raw`[\w.!#$%&'*+^` +
        "`" +
        String.raw`|~-]+=[^\r\n]*`,
      "gi",
    ),
    replace: "$1$2[REDACTED-SECRET]",
  },
  {
    name: "http-header",
    re: new RegExp(
      String.raw`\b(set-cookie|cookie)([ \t]*:[ \t]*)` +
        NOT_ALREADY_REDACTED +
        String.raw`[\w.!#$%&'*+^` +
        "`" +
        String.raw`|~-]+=[^\s"',;\r\n]+(?:[ \t]*;[ \t]*[\w.!#$%&'*+^` +
        "`" +
        String.raw`|~-]+(?:=[^\s"',;\r\n]+)?)*`,
      "gi",
    ),
    replace: "$1$2[REDACTED-SECRET]",
  },

  // 6. HTTP Authorization schemes (standalone Bearer / Basic / Token)
  {
    name: "http-auth-scheme",
    re: /\b(Bearer|Basic|Token)([ \t]+)([A-Za-z0-9._~+/=-]{12,})/gi,
    replace: (m, scheme, sep, tok) => {
      if (!TOKEN_SHAPED_VALUE_RE.test(tok)) return m;
      return `${scheme}${sep}[REDACTED-SECRET]`;
    },
  },

  // 7. Generic KV secrets (password/passwd/secret/token/api_key/apikey/auth/credential/cookie)
  {
    name: "kv-secret",
    re: new RegExp(
      String.raw`(?:(["'])(` +
        KV_SECRET_KEY +
        String.raw`)\1|\b(` +
        KV_SECRET_KEY +
        String.raw`))([ \t]*[=:][ \t]*)(["'])` +
        NOT_ALREADY_REDACTED +
        String.raw`(?:\\.|[^"'\\\r\n]){6,}\5`,
      "gi",
    ),
    replace: (_m, kq, qKey, uKey, sep, vq) =>
      `${kq ? `${kq}${qKey}${kq}` : uKey}${sep}${vq}[REDACTED-SECRET]${vq}`,
  },
  {
    name: "kv-secret",
    re: new RegExp(
      String.raw`(?:(["'])(` +
        KV_SECRET_KEY +
        String.raw`)\1|\b(` +
        KV_SECRET_KEY +
        String.raw`))([ \t]*[=:][ \t]*)(?!["'])` +
        NOT_ALREADY_REDACTED +
        String.raw`([^\s"',;}{]{6,})`,
      "gi",
    ),
    replace: (m, kq, qKey, uKey, sep, val) => {
      const key = (qKey ?? uKey ?? "").toLowerCase();
      if (!kq && sep.includes(":") && (key === "cookie" || key === "auth") && !TOKEN_SHAPED_VALUE_RE.test(val)) {
        return m;
      }
      return `${kq ? `${kq}${qKey}${kq}` : uKey}${sep}[REDACTED-SECRET]`;
    },
  },

  // 8. Financial & PII privacy rules from src/redact.ts
  {
    name: "ibkr-account",
    re: /\b(?:DU|DF|U|F)\d{7,8}\b/g,
    replace: "[REDACTED-ACCOUNT]",
  },
  {
    name: "ssn",
    re: /\b\d{3}([- ])\d{2}\1\d{4}\b/g,
    replace: "[REDACTED-SSN]",
  },
  {
    name: "ssn-labeled",
    re: /\b(SSN|TIN|ITIN|social security(?: number| no\.?| #)?)(\s*[:#]?\s*)\d{9}\b/gi,
    replace: (_m, label, sep) => `${label}${sep}[REDACTED-SSN]`,
  },
  {
    name: "id-document",
    re: new RegExp(
      String.raw`\b(driver'?s?\s+licen[cs]e(?:\s*(?:no\.?|number|num|#))?|DL(?:\s*(?:no\.?|number|#))?|passport(?:\s*(?:no\.?|number|num|#))?|licen[cs]e\s*(?:no\.?|number|num|#)|ID\s*(?:no\.?|number|#))(\s*[:#]?\s*)` +
        ID_VALUE +
        String.raw`\b`,
      "gi",
    ),
    replace: (_m, label, sep) => `${label}${sep}[REDACTED-ID]`,
  },
];

let cachedSecrets: string[] | null = null;
let lastLoadedAt = 0;
let storedExtraValues: string[] = [];
const CACHE_TTL_MS = 10 * 60_000;

function isTestRuntime(): boolean {
  if (process.env.NODE_ENV === "test" || Boolean(process.env.BUN_TEST)) return true;
  // Detect `bun test` invocations where BUN_TEST may not be exported.
  if (process.argv.some((arg) => arg === "test" || /\.test\.[cm]?[jt]sx?$/.test(arg))) {
    return true;
  }
  return false;
}

function addCandidateSecret(set: Set<string>, raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed.length < 8) return;
  if (IGNORED_SECRET_VALUE_RE.test(trimmed)) return;
  if (REDACTED_MARK_RE.test(trimmed)) return;
  set.add(trimmed);
}

function readRawKeyFile(filePath: string, out: Set<string>): void {
  try {
    const content = readFileSync(filePath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      // Support either a raw single-line key or KEY=VALUE lines
      const eq = trimmed.indexOf("=");
      if (eq > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed.slice(0, eq).trim())) {
        const val = trimmed.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, "$2");
        addCandidateSecret(out, val);
      } else {
        addCandidateSecret(out, trimmed);
      }
    }
  } catch {
    // Missing or unreadable optional secret file — skip silently
  }
}

function readNtfyConfigSecrets(filePath: string, out: Set<string>): void {
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const obj = raw as Record<string, unknown>;
    addCandidateSecret(out, obj.topic);
    addCandidateSecret(out, obj.token);
    addCandidateSecret(out, obj.password);
    addCandidateSecret(out, obj.secret);
    addCandidateSecret(out, obj.apiKey);
    if (typeof obj.url === "string") {
      try {
        const parsed = new URL(obj.url);
        if (parsed.password) {
          addCandidateSecret(out, parsed.password);
          try {
            addCandidateSecret(out, decodeURIComponent(parsed.password));
          } catch {
            // Ignore malformed percent-encoding
          }
        }
        if (!parsed.password && parsed.username) {
          addCandidateSecret(out, parsed.username);
          try {
            addCandidateSecret(out, decodeURIComponent(parsed.username));
          } catch {
            // Ignore malformed percent-encoding
          }
        }
        for (const seg of parsed.pathname.split("/").filter(Boolean)) {
          addCandidateSecret(out, seg);
          try {
            addCandidateSecret(out, decodeURIComponent(seg));
          } catch {
            // Ignore malformed percent-encoding
          }
        }
        const authParam = parsed.searchParams.get("auth") ?? parsed.searchParams.get("token");
        if (authParam) addCandidateSecret(out, authParam);
      } catch {
        // Ignore invalid optional URL in ntfy config
      }
    }
    if (obj.auth && typeof obj.auth === "object" && !Array.isArray(obj.auth)) {
      const auth = obj.auth as Record<string, unknown>;
      addCandidateSecret(out, auth.token);
      addCandidateSecret(out, auth.password);
      addCandidateSecret(out, auth.secret);
    }
  } catch {
    // Missing or invalid optional ntfy config — skip silently
  }
}

function collectEnvSecrets(env: Record<string, string | undefined>, out: Set<string>): void {
  for (const [k, v] of Object.entries(env)) {
    if (!v || !ENV_SECRET_KEY_RE.test(k)) continue;
    addCandidateSecret(out, v);
  }
}

function buildSecretCache(extraValues: string[], opts?: RefreshSecretOptions): string[] {
  const home = opts?.home ?? homedir();
  const env = opts?.env ?? process.env;
  const includeKnown = opts?.includeKnownSecrets ?? !isTestRuntime();

  const out = new Set<string>();

  if (includeKnown) {
    try {
      for (const v of knownSecretValues(home)) {
        addCandidateSecret(out, v);
      }
    } catch {
      // Never let discovery failure break redaction
    }
  }

  readRawKeyFile(join(home, ".config", "omp-discord", "shortcut-key"), out);
  readRawKeyFile(join(home, ".config", "unrestricted", "api-key"), out);
  readNtfyConfigSecrets(join(home, ".config", "omp-notify", "ntfy.json"), out);
  collectEnvSecrets(env, out);

  for (const v of extraValues) {
    addCandidateSecret(out, v);
  }

  // Longest-first replacement prevents partial prefix collisions.
  return [...out].sort((a, b) => b.length - a.length);
}

/**
 * Refreshes the in-memory exact-value secret cache from known secret files,
 * `~/.config/omp-discord/shortcut-key`, `~/.config/unrestricted/api-key`,
 * `~/.config/omp-notify/ntfy.json`, secret-looking env vars, and any extra runtime values.
 */
export function refreshSecretValues(extraValues?: string[], opts?: RefreshSecretOptions): void {
  if (extraValues !== undefined) {
    storedExtraValues = [...extraValues];
  }
  cachedSecrets = buildSecretCache(storedExtraValues, opts);
  lastLoadedAt = Date.now();
}

function getActiveSecretValues(): string[] {
  if (cachedSecrets === null || Date.now() - lastLoadedAt >= CACHE_TTL_MS) {
    cachedSecrets = buildSecretCache(storedExtraValues);
    lastLoadedAt = Date.now();
  }
  return cachedSecrets;
}

/**
 * Redacts all known patterns and cached runtime secret values from text.
 * Returns the redacted text and the deduplicated list of matched rule names.
 */
export function redactText(input: string): RedactTextResult {
  const res = redactPlainText(input);
  if (!res.text) return res;
  const text = redactEscapedText(res.text);
  if (text === res.text) return res;
  return { text, redacted: [...new Set([...res.redacted, "kv-secret"])] };
}

/** The last rule of `redactText`: secrets in escaped JSON. */
export function redactEscapedText(text: string): string {
  return hideEscapedSecrets(text, { label: ESCAPED_KV_KEY_RE, min: MIN_KV_VALUE, mark: () => "[REDACTED-SECRET]" });
}

/** `redactText` without its last rule, for a filter that has more rules. Such a filter runs the last rule after its own. */
export function redactPlainText(input: string): RedactTextResult {
  if (!input) return { text: input, redacted: [] };

  let text = input;
  const matched = new Set<string>();

  // First replace exact runtime secret values (longest first) so partial regexes cannot leak substrings.
  const secrets = getActiveSecretValues();
  for (const secret of secrets) {
    if (!text.includes(secret)) continue;
    text = text.split(secret).join("[REDACTED-SECRET]");
    matched.add("runtime-secret");
  }

  for (const rule of RULES) {
    if (rule.guard && !rule.guard(text)) continue;
    if (rule.apply) {
      const next = rule.apply(text);
      if (next !== text) {
        text = next;
        matched.add(rule.name);
      }
      continue;
    }
    if (!rule.re || rule.replace === undefined) continue;
    rule.re.lastIndex = 0;
    if (typeof rule.replace === "string") {
      const next = text.replace(rule.re, rule.replace);
      if (next !== text) {
        text = next;
        matched.add(rule.name);
      }
    } else {
      const replacer = rule.replace;
      const next = text.replace(rule.re, (...args: string[]) => replacer(...args));
      if (next !== text) {
        text = next;
        matched.add(rule.name);
      }
    }
  }

  return { text, redacted: [...matched] };
}

/** Convenience wrapper returning only the redacted string. */
export function redactString(text: string): string {
  return redactText(text).text;
}

/** Returns true if `text` contains any pattern or cached runtime secret that would be redacted. */
export function containsSecret(text: string): boolean {
  if (!text) return false;
  return redactText(text).redacted.length > 0;
}

function redactAndTruncateString(str: string): string {
  const redacted = redactString(str);
  if (redacted.length <= MAX_STRING_LEN) return redacted;
  const omitted = redacted.length - MAX_STRING_LEN;
  return `${redacted.slice(0, MAX_STRING_LEN)}... [truncated ${omitted} chars]`;
}

interface RedactLimits {
  maxDepth: number;
  maxArrayLen: number;
  maxObjectKeys: number;
}

function redactValueInner(
  value: unknown,
  depth: number,
  limits: RedactLimits,
  ancestors: Set<object>,
): unknown {
  if (value === null || value === undefined) return value;

  const t = typeof value;
  if (t === "string") return redactAndTruncateString(value as string);
  if (t === "number" || t === "boolean") return value;
  if (t === "bigint") return `${(value as bigint).toString()}n`;
  if (t === "symbol") return redactString((value as symbol).toString());
  if (t === "function") {
    const fn = value as (...args: unknown[]) => unknown;
    return `[Function: ${fn.name || "anonymous"}]`;
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }

  if (value instanceof RegExp) {
    return redactString(value.toString());
  }

  if (value instanceof Uint8Array || ArrayBuffer.isView(value)) {
    return `[Uint8Array(${value.byteLength} bytes)]`;
  }

  if (value instanceof ArrayBuffer) {
    return `[ArrayBuffer(${value.byteLength} bytes)]`;
  }

  const obj = value as object;
  if (ancestors.has(obj)) return "[Circular]";
  if (depth >= limits.maxDepth) return "[MaxDepth]";

  ancestors.add(obj);
  try {
    if (value instanceof Error) {
      const out: Record<string, unknown> = {
        name: redactString(value.name),
        message: redactAndTruncateString(value.message),
      };
      if (typeof value.stack === "string") {
        out.stack = redactAndTruncateString(value.stack);
      }
      if ("cause" in value && value.cause !== undefined) {
        out.cause = redactValueInner(value.cause, depth + 1, limits, ancestors);
      }
      for (const [k, propVal] of Object.entries(value)) {
        if (k === "name" || k === "message" || k === "stack" || k === "cause") continue;
        const safeKey = redactString(k);
        out[safeKey] = isSensitiveObjectKey(k) && propVal !== undefined && propVal !== null
          ? "[REDACTED-SECRET]"
          : redactValueInner(propVal, depth + 1, limits, ancestors);
      }
      return out;
    }

    if (value instanceof Map) {
      const entries: Array<[unknown, unknown]> = [];
      let count = 0;
      for (const [k, v] of value.entries()) {
        if (count >= limits.maxArrayLen) {
          entries.push(["...", `[truncated ${value.size - limits.maxArrayLen} entries]`]);
          break;
        }
        const safeKey = redactValueInner(k, depth + 1, limits, ancestors);
        const keyStr = typeof k === "string" ? k : String(safeKey);
        const safeVal =
          isSensitiveObjectKey(keyStr) && v !== undefined && v !== null
            ? "[REDACTED-SECRET]"
            : redactValueInner(v, depth + 1, limits, ancestors);
        entries.push([safeKey, safeVal]);
        count++;
      }
      return { __type: "Map", entries };
    }

    if (value instanceof Set) {
      const values: unknown[] = [];
      let count = 0;
      for (const item of value.values()) {
        if (count >= limits.maxArrayLen) {
          values.push(`... [truncated ${value.size - limits.maxArrayLen} items]`);
          break;
        }
        values.push(redactValueInner(item, depth + 1, limits, ancestors));
        count += 1;
      }
      return { __type: "Set", values };
    }

    if (Array.isArray(value)) {
      const limit = Math.min(value.length, limits.maxArrayLen);
      const out: unknown[] = new Array(limit);
      for (let i = 0; i < limit; i++) {
        out[i] = redactValueInner(value[i], depth + 1, limits, ancestors);
      }
      if (value.length > limits.maxArrayLen) {
        out.push(`... [truncated ${value.length - limits.maxArrayLen} items]`);
      }
      return out;
    }

    const entries = Object.entries(value);
    const out: Record<string, unknown> = {};
    const limit = Math.min(entries.length, limits.maxObjectKeys);
    for (let i = 0; i < limit; i++) {
      const [k, v] = entries[i]!;
      const safeKey = redactString(k);
      if (isSensitiveObjectKey(k) && v !== undefined && v !== null) {
        out[safeKey] = "[REDACTED-SECRET]";
      } else {
        out[safeKey] = redactValueInner(v, depth + 1, limits, ancestors);
      }
    }
    if (entries.length > limits.maxObjectKeys) {
      out.__truncatedKeys = entries.length - limits.maxObjectKeys;
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * Deeply redacts any JS value into a safe, JSON-serializable representation:
 * handles circular references, Error, Map, Set, BigInt, Date, Uint8Array,
 * sensitive object keys, long strings (>4000 chars), and huge arrays (>50 items).
 */
export function redactValue<T>(
  value: T,
  optsOrMaxDepth?: number | RedactValueOptions,
): unknown {
  const opts: RedactValueOptions =
    typeof optsOrMaxDepth === "number" ? { maxDepth: optsOrMaxDepth } : (optsOrMaxDepth ?? {});
  const maxDepth = Math.max(1, opts.maxDepth ?? DEFAULT_MAX_DEPTH);
  const maxArrayLen =
    opts.maxArrayLen === Infinity
      ? Infinity
      : Math.max(1, opts.maxArrayLen ?? MAX_ARRAY_LEN);
  const maxObjectKeys =
    opts.maxObjectKeys === Infinity
      ? Infinity
      : Math.max(1, opts.maxObjectKeys ?? MAX_OBJECT_KEYS);
  return redactValueInner(value, 0, { maxDepth, maxArrayLen, maxObjectKeys }, new Set<object>());
}

/**
 * Deeply redacts a structured API or SSE payload with unbounded structural arrays
 * and object keys (`maxArrayLen: Infinity, maxObjectKeys: Infinity`) so endpoints
 * never slice arrays at 50 or inject truncation sentinel strings.
 */
export function redactPayload<T>(value: T): T {
  return redactValue(value, {
    maxDepth: 16,
    maxArrayLen: Infinity,
    maxObjectKeys: Infinity,
  }) as T;
}
