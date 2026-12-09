/**
 * Read-only Google access for the personal feed (card personal-email-feed, docs/designs/personal-email-feed.md).
 * Owner decision 2026-11-14: read-only is enforced by this allowlist on the existing gws login (it has
 * gmail.modify), not by a second read-only login. Only the three calls below exist; nothing else may call gws.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { redactText } from "../security/redact";

export const GWS_BIN = process.env.PFEED_GWS_BIN ?? join(homedir(), ".local", "bin", "gws");

export type GwsCall = "messages.list" | "messages.get" | "events.list";

/** The complete allowlist: call name → fixed argv prefix (the JSON params are appended). */
export const GWS_ALLOWLIST: Readonly<Record<GwsCall, readonly string[]>> = Object.freeze({
  "messages.list": ["gmail", "users", "messages", "list"],
  "messages.get": ["gmail", "users", "messages", "get"],
  "events.list": ["calendar", "events", "list"],
});

export type FeedFailKind = "gws-auth" | "gws" | "classify" | "limit" | "timeout" | "store" | "post";

export class FeedError extends Error {
  constructor(
    readonly kind: FeedFailKind,
    message: string,
    /** The model answered, but off-schema (parseAnswer). Process and provider failures leave it false. */
    readonly rejected = false,
  ) {
    super(message);
  }
}

export function gwsArgv(call: GwsCall, params: Record<string, unknown>): string[] {
  const prefix = Object.hasOwn(GWS_ALLOWLIST, call) ? GWS_ALLOWLIST[call] : undefined;
  if (!prefix) throw new Error(`gws call not allowed: ${String(call)}`);
  return [GWS_BIN, ...prefix, "--params", JSON.stringify(params)];
}

/** Default retry backoffs (ms) for transient transport / 5xx / 429 gws failures (4 attempts, 14 s total wait). */
export const GWS_RETRY_DELAYS_MS: readonly number[] = Object.freeze([2_000, 4_000, 8_000]);

/** Max sanitized detail length so `gws <call> exit <code>: <detail>` fits in personal-feed.ts's 120-char log slice. */
const DETAIL_MAX_LEN = 92;
/** Cap raw error text before running regexes/redaction to keep latency strictly linear on huge proxy error bodies. */
const RAW_DETAIL_CAP = 4_096;
/** Minimum remaining budget required to start another retry attempt instead of overwriting the real error with a SIGKILL timeout. */
const MIN_RETRY_ATTEMPT_MS = 3_000;

const KEYRING_BANNER_RE = /^using keyring backend\b.*$/i;
const BRACE_ONLY_RE = /^[\[\]{}]$/;
const BACKTRACE_STOP_RE = /^(?:stack )?backtrace:?\s*$|^note:\s/i;
const STACK_FRAME_RE = /^(?:at\s+|0x[0-9a-f]+\b|\d+:\s*0x[0-9a-f]+\b)/i;
const HARD_AUTH_RE = /invalid_grant|token (?:has been )?(?:expired|revoked)|login required|no credentials/i;
const TRANSPORT_REFRESH_RE = /failed to send token refresh request|error sending request for url/i;
const ERROR_LINE_RE =
  /\b(?:error|err|fail(?:ed|ure)?|timed ?out|timeout|refused|reset|unreachable|dns|tls|ssl|eof|invalid|unauth|denied|forbidden|unavailable|bad gateway|too many|rate ?limit|status|http|os error|exception|panic)\b/i;
const TRANSIENT_GWS_RE =
  /failed to send token refresh request|error sending request|error trying to connect|client error \(connect\)|connect error|transport error|dns error|failed to lookup address|temporary failure in name resolution|name or service not known|could not resolve host|nodename nor servname|no such host|no route to host|\b(?:eai_again|enotfound|econnreset|econnrefused|econnaborted|etimedout|enetunreach|ehostunreach|eaddrnotavail|epipe)\b|network (?:is )?(?:unreachable|down)|host (?:is )?(?:unreachable|down)|software caused connection abort|connection (?:refused|reset|closed|aborted|timed ?out)|broken pipe|socket hang up|timed ?out|\btimeout\b|\bdeadline[_ ]exceeded\b|unexpected eof|early eof|tls handshake|handshake failure|temporarily unavailable|service unavailable|bad gateway|gateway timeout|internal server error|backend ?error|too many requests|\b(?:user)?rateLimitExceeded\b|rate[- ]?limit|resource_exhausted|\bos error (?:100|101|103|104|110|111|112|113)\b|(?:\bhttp(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s+code)?(?:\s*[:=]\s*|\s+)|"(?:code|status)"\s*:\s*"?)(?:429|500|502|503|504)\b|"status"\s*:\s*"(?:UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL|RESOURCE_EXHAUSTED)"/i;
const WRAPPER_PREFIX_RE =
  /^((?:HTTP\s+\d{3}(?::\s*|\s+)|\d{3}\s+)?)(?:error:\s*|http request failed:\s*|failed to send token refresh request:\s*|error sending request:\s*|error trying to connect:\s*|client error\s*\([^)]*\):\s*|tunnel error:\s*|failed to create underlying connection:\s*|hyper(?:_util)?(?:::\w+)*:\s*)(?=\S)/i;
const HTTP_PREFIX_RE = /^(HTTP\s+(?:429|5\d\d)(?:\s+[A-Z_]+)?:\s+)/;

/** Auth failures need the owner (`gws auth login`); everything else is a plain gws failure. */
export function gwsFailKind(stderr: string): FeedFailKind {
  if (HARD_AUTH_RE.test(stderr)) return "gws-auth";
  // gws wraps a network outage during OAuth token refresh as code 401 / authError; keep it transient ("gws").
  if (TRANSPORT_REFRESH_RE.test(stderr)) return "gws";
  return /unauthenticated|\b401\b/i.test(stderr) ? "gws-auth" : "gws";
}

function stripKeyringBanners(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !KEYRING_BANNER_RE.test(l));
}

function looksLikeJsonPayload(text: string): boolean {
  const lines = stripKeyringBanners(text);
  if (lines.length === 0) return false;
  return lines.some((l) => l.startsWith("{") || l.startsWith("["));
}

type JsonParseOutcome = { kind: "none" } | { kind: "data" } | { kind: "error"; text: string; httpCode: number | null };

function parseJsonError(text: string): JsonParseOutcome {
  const i = text.indexOf("{");
  if (i < 0) return { kind: "none" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(i));
  } catch {
    const j = text.lastIndexOf("}");
    if (j <= i) return { kind: "none" };
    try {
      parsed = JSON.parse(text.slice(i, j + 1));
    } catch {
      return { kind: "none" };
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { kind: "none" };
  const obj = parsed as Record<string, unknown>;
  if (!Object.hasOwn(obj, "error")) return { kind: "data" };
  const err = obj.error;
  if (typeof err === "string") {
    const desc = typeof obj.error_description === "string" ? obj.error_description.trim() : "";
    const out = desc ? `${err.trim()}: ${desc}` : err.trim();
    return out ? { kind: "error", text: out, httpCode: null } : { kind: "none" };
  }
  if (!err || typeof err !== "object" || Array.isArray(err)) return { kind: "none" };
  const e = err as Record<string, unknown>;
  const codeNum = typeof e.code === "number" ? e.code : typeof e.code === "string" && /^\d+$/.test(e.code) ? Number(e.code) : null;
  const validHttp = codeNum !== null && codeNum >= 400 && codeNum <= 599 ? codeNum : null;
  const httpCode = validHttp !== null ? String(validHttp) : "";
  const status = typeof e.status === "string" ? e.status.trim() : "";
  const msg = typeof e.message === "string" ? e.message.trim() : "";
  const firstErr = Array.isArray(e.errors) && e.errors[0] && typeof e.errors[0] === "object" ? (e.errors[0] as Record<string, unknown>) : null;
  const reason = firstErr && typeof firstErr.reason === "string" ? firstErr.reason.trim() : "";

  // gws wraps OAuth token-refresh transport outages in a 401 JSON error; strip auth framing so unitheal classifies it as transient.
  const isTransportRefresh401 = validHttp === 401 && !HARD_AUTH_RE.test(msg) && TRANSPORT_REFRESH_RE.test(msg);
  const cleanMsg = isTransportRefresh401 ? msg.replace(/^authentication failed:\s*/i, "").trim() : msg;
  const isTransientHttp = validHttp === 429 || (validHttp !== null && validHttp >= 500);
  const hasCode =
    Boolean(httpCode && cleanMsg) &&
    (isTransientHttp
      ? new RegExp(`(?:\\bhttp(?:\\s+error)?:?\\s*|\\bstatus:?\\s*|\\bcode:?\\s*)${httpCode}\\b`, "i").test(cleanMsg)
      : new RegExp(`\\b${httpCode}\\b`).test(cleanMsg));
  const includeCode =
    httpCode && !isTransportRefresh401 && !hasCode ? (isTransientHttp ? `HTTP ${httpCode}` : httpCode) : "";
  const includeStatus =
    status && !isTransportRefresh401 && (!cleanMsg || !cleanMsg.toLowerCase().includes(status.toLowerCase())) ? status : "";
  const prefix = [includeCode, includeStatus].filter(Boolean).join(" ");
  if (cleanMsg) {
    const sep = includeStatus || isTransientHttp ? ": " : " ";
    const out = prefix ? `${prefix}${sep}${cleanMsg}` : cleanMsg;
    return { kind: "error", text: out, httpCode: validHttp };
  }
  const fallback = [prefix, reason].filter(Boolean).join(" ");
  return fallback ? { kind: "error", text: fallback, httpCode: validHttp } : { kind: "none" };
}

/** True when a non-zero gws exit looks like a transient transport / DNS / timeout / 429 / 5xx failure safe to retry. */
export function isTransientGwsError(code: number | null, output: string): boolean {
  if (code === 0) return false;
  if (gwsFailKind(output) === "gws-auth") return false;
  // Permanent client 4xx JSON API errors (except 403 rate-limit, 408 timeout, 429, or 401 token-refresh transport errors) must not retry.
  const json = parseJsonError(output);
  if (
    json.kind === "error" &&
    json.httpCode !== null &&
    json.httpCode >= 400 &&
    json.httpCode < 500 &&
    json.httpCode !== 403 &&
    json.httpCode !== 408 &&
    json.httpCode !== 429 &&
    !(json.httpCode === 401 && TRANSPORT_REFRESH_RE.test(output))
  ) {
    return false;
  }
  if (TRANSIENT_GWS_RE.test(output)) return true;
  // gws exit 5 is internal/transport error and code null is timeout kill; retry when no non-transient error message was printed.
  if ((code === null || code === 5) && stripKeyringBanners(output).filter((l) => !BRACE_ONLY_RE.test(l)).length === 0) return true;
  return false;
}

function extractTextError(text: string): string {
  const lines = stripKeyringBanners(text).filter((l) => !BRACE_ONLY_RE.test(l));
  if (lines.length === 0) return "";
  const causedIdx = lines.findIndex((l) => /^caused by:?\s*$/i.test(l));
  if (causedIdx >= 0) {
    const tail = lines.slice(causedIdx + 1);
    const stopIdx = tail.findIndex((l) => BACKTRACE_STOP_RE.test(l));
    const section = stopIdx >= 0 ? tail.slice(0, stopIdx) : tail;
    const causes = section
      .filter((l) => !STACK_FRAME_RE.test(l))
      .map((l) => l.replace(/^\d+:\s*/, "").trim())
      .filter((l) => l.length > 0 && !STACK_FRAME_RE.test(l));
    if (causes.length > 0) return causes[causes.length - 1]!;
  }
  return lines.find((l) => ERROR_LINE_RE.test(l)) ?? lines[0]!;
}

function sanitizeGwsDetail(raw: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  // Cap and flatten whitespace first so downstream regexes and redactText stay linear on large error bodies.
  let s = (raw.length > RAW_DETAIL_CAP ? raw.slice(0, RAW_DETAIL_CAP) : raw)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Strip reqwest's `for url (https://...)` clause and remaining URLs BEFORE redactText, so kv-secret rules on
  // `pageToken=...):` or `access_token=...):` cannot eat the closing `):` and break wrapper stripping.
  s = s.replace(/\bfor url \(https?:\/\/\S+?\)(?=[:\s]|$)/gi, "").replace(/\bhttps?:\/\/[^\s<>()"']+/gi, "<url>");
  s = redactText(s).text;
  // Redact bare Google OAuth access/refresh tokens and client secrets that lack a Bearer/key prefix.
  s = s
    .replace(/\bya29\.[A-Za-z0-9._-]{8,}/g, "[REDACTED]")
    .replace(/\b1\/\/[A-Za-z0-9._-]{8,}/g, "[REDACTED]")
    .replace(/\bGOCSPX-[A-Za-z0-9_-]{12,}/g, "[REDACTED]");
  // Strip email addresses (bounded linear pattern) and local home directory usernames.
  s = s
    .replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+/g, "<email>")
    .replace(/\/(?:home|Users)\/[^\s/:)"']+/g, "~");
  // Final single-line normalization.
  s = s.replace(/\s+/g, " ").replace(/\s+:/g, ":").trim();
  if (!HARD_AUTH_RE.test(raw) && TRANSPORT_REFRESH_RE.test(raw)) {
    s = s.replace(/^authentication failed:\s*/i, "").trim();
  }
  // Peel redundant transport wrappers when over budget so the root cause stays visible inside log slices.
  while (s.length > maxLen) {
    const next = s.replace(WRAPPER_PREFIX_RE, "$1").trim();
    if (next === s) break;
    s = next;
  }
  if (s.length > maxLen) {
    s = s.replace(/\bfailed to lookup address information:\s*/i, "").trim();
  }
  // If still over budget on a colon-chained error, keep any HTTP 429/5xx prefix plus the trailing root-cause segments.
  if (s.length > maxLen) {
    const m = HTTP_PREFIX_RE.exec(s);
    const httpPrefix = m && maxLen - m[1]!.length >= 8 ? m[1]! : "";
    const body = httpPrefix ? s.slice(httpPrefix.length) : s;
    const budget = maxLen - httpPrefix.length;
    const parts = body.split(": ").filter(Boolean);
    if (parts.length > 1) {
      let tail = parts[parts.length - 1]!;
      for (let i = parts.length - 2; i >= 0; i--) {
        const cand = `${parts[i]}: ${tail}`;
        if (cand.length <= budget) tail = cand;
        else break;
      }
      s = tail.length <= budget ? `${httpPrefix}${tail}` : `${httpPrefix}${tail.slice(0, Math.max(1, budget - 1)).trimEnd()}…`;
    }
  }
  if (s.length > maxLen) s = `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  return s;
}

function diagnosticText(stderr: string, stdout: string): string {
  const outJson = parseJsonError(stdout);
  const includeStdout = outJson.kind === "error" || (outJson.kind !== "data" && !looksLikeJsonPayload(stdout));
  return includeStdout && stdout ? `${stderr}\n${stdout}` : stderr;
}

/**
 * Extract a concise, sanitized single-line error cause from gws stderr/stdout for FeedError.message.
 * Never returns raw JSON data payloads (complete, truncated, prefixed, or arrays) from stdout.
 */
export function gwsErrorDetail(stderr: string, stdout: string, maxLen = DETAIL_MAX_LEN): string {
  const errJson = parseJsonError(stderr);
  if (errJson.kind === "error") return sanitizeGwsDetail(errJson.text, maxLen);
  const outJson = parseJsonError(stdout);
  if (outJson.kind === "error") return sanitizeGwsDetail(outJson.text, maxLen);
  const fromStderr = extractTextError(stderr);
  if (fromStderr) return sanitizeGwsDetail(fromStderr, maxLen);
  if (outJson.kind !== "data" && !looksLikeJsonPayload(stdout)) {
    const fromStdout = extractTextError(stdout);
    if (fromStdout) return sanitizeGwsDetail(fromStdout, maxLen);
  }
  return "";
}

export type GwsRunner = (argv: string[], timeoutMs: number) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export interface GwsReadOpts {
  /** Backoff delays (ms) between retries on transient failures. Pass `[]` to disable retries. */
  retryDelaysMs?: readonly number[];
  /** Sleeper injected for tests. Defaults to `Bun.sleep`. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock injected for tests. Defaults to `Date.now`. */
  now?: () => number;
}

export const spawnRunner: GwsRunner = async (argv, timeoutMs) => {
  const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const t = setTimeout(() => {
    timedOut = true;
    p.kill("SIGKILL");
  }, timeoutMs);
  try {
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    const finalStderr = timedOut ? (stderr ? `${stderr}\ntimed out after ${timeoutMs}ms` : `timed out after ${timeoutMs}ms`) : stderr;
    return { code, stdout, stderr: finalStderr };
  } finally {
    clearTimeout(t);
  }
};

/** Parse gws stdout: the first JSON object in it (gws prints a keyring note on stderr only, but be lenient). */
export function parseGwsJson(stdout: string): unknown {
  const i = stdout.indexOf("{");
  if (i < 0) throw new FeedError("gws", "gws returned no JSON");
  return JSON.parse(stdout.slice(i));
}

export async function gwsRead(
  call: GwsCall,
  params: Record<string, unknown>,
  run: GwsRunner = spawnRunner,
  timeoutMs = 60_000,
  opts: GwsReadOpts = {},
): Promise<unknown> {
  const argv = gwsArgv(call, params);
  const delays = opts.retryDelaysMs ?? GWS_RETRY_DELAYS_MS;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const now = opts.now ?? Date.now;
  const deadline = now() + timeoutMs;
  const minAttemptMs = Math.max(1, Math.min(MIN_RETRY_ATTEMPT_MS, Math.floor(timeoutMs / 2)));

  let last: { code: number | null; stdout: string; stderr: string } | undefined;
  for (let attempt = 0; ; attempt++) {
    const remaining = Math.max(1, deadline - now());
    const r = await run(argv, remaining);
    last = r;
    if (r.code === 0) {
      try {
        return parseGwsJson(r.stdout);
      } catch (e) {
        if (e instanceof FeedError) throw e;
        throw new FeedError("gws", `gws ${call}: bad JSON`);
      }
    }
    const diag = diagnosticText(r.stderr, r.stdout);
    const delay = delays[attempt];
    if (delay === undefined || !isTransientGwsError(r.code, diag)) break;
    if (deadline - now() - delay < minAttemptMs) break;
    if (delay > 0) await sleep(delay);
    if (deadline - now() < minAttemptMs) break;
  }

  const diag = diagnosticText(last.stderr, last.stdout);
  const kind = gwsFailKind(diag);
  const detail = gwsErrorDetail(last.stderr, last.stdout) || (last.code === null ? "timed out" : "");
  const msg = detail ? `gws ${call} exit ${last.code}: ${detail}` : `gws ${call} exit ${last.code}`;
  throw new FeedError(kind, msg);
}
