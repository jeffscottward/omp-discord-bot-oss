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
import { redactString } from "../core/redact.ts";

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
  /\/(?:secret-drop|firstmate\/setup)\/[A-Za-z0-9_-]+|\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w.-]+/i;

/** Linear-time credential URL check (userinfo, sensitive paths, or sensitive query/fragment keys). */
function isCredentialUrl(url: string): boolean {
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
  if (CREDENTIAL_PATH_RE.test(path)) return true;
  if (qfStart === -1) return false;
  for (const part of tail.slice(qfStart + 1).split(/[?&#]/)) {
    const eq = part.indexOf("=");
    if (eq > 0 && CREDENTIAL_PARAM_RE.test(part.slice(0, eq))) return true;
  }
  return false;
}

const VISIBLE_TEXT_RE = /[^\p{White_Space}\p{Default_Ignorable_Code_Point}]/u;

/** Redact credential patterns & known runtime secrets before any truncation so partial secrets cannot leak across a slice. */
export function redactSecrets(value: string): string {
  // Strip format/zero-width chars to "" BEFORE redacting so zero-width chars cannot evade secret regexes.
  const normalized = value.replace(/\r\n?/g, "\n").replace(/\p{Cf}/gu, "");
  const withLocalRules = normalized
    .replace(/-----BEGIN [^\n]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY(?: BLOCK)?-----|$)/gi, "[redacted private key]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"`]+/gi, (url) =>
      isCredentialUrl(url) ? "[redacted credential URL]" : url)
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=][^\n]*/gi, "[redacted credential]")
    .replace(/\b(?:bearer|basic)\s+[`"']?[A-Za-z0-9+/=_~.-]+[`"']?/gi, "[redacted credential]")
    .replace(/\b[A-Za-z_][A-Za-z0-9_-]*(?:key|token|secret|password|passwd)\b["'`]{0,6}\s*[:=][^\n]*/gi, "[redacted credential]")
    .replace(/(?:["'`*_]{0,6}\b(?:password|passwd|passphrase|pwd|(?:api|private|access|secret)[ _-]?key|(?:access|refresh|id|auth)[ _-]?token|token|secret|client[ _-]?secret|otp|(?:verification|authentication|recovery|backup|security|login|sign[ -]?in|one[ -]?time)[ _-]?code)s?\b["'`*_]{0,6}\s*(?::|=|\bis\b)\s*)[^\n]*/gi, "[redacted credential]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]+|xox[baprs]-[A-Za-z0-9-]+|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, "[redacted credential]");
  return redactString(withLocalRules);
}

/**
 * Sanitize multi-line notification summary while preserving blank lines and `- ` bullets:
 * redacts credentials first, neutralizes non-LF control/bidi/tab chars (which omp-notify rejects),
 * masks 6+ digit account-like runs, and truncates cleanly at a word boundary.
 */
export function cleanSummary(s: string, max = 600): string {
  const safe = redactSecrets(s)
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
  const chars = Array.from(t);
  if (chars.length <= max) return t;
  if (max <= 1) return "…";
  let cut = chars.slice(0, max - 1).join("");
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
  const chars = Array.from(safe);
  return chars.length <= max ? safe : chars.slice(0, max).join("");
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
    const workspace = deps.workspace ?? "FIRSTMATE";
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
