/**
 * Fast, local-only outbound URL validation (card bot-validate-report-links-no-truncate).
 *
 * - Catches truncated Discord channel/message URLs (snowflakes < 15 or > 22 digits; `@me` allowed for guild).
 * - Validates `/reports/...` URLs on the local tailnet/loopback host against `REPORTS_WEB_DIR`
 *   (default `~/Documents/reports/web`) without any external network calls.
 * - Allows dynamic `/reports/firstmate` routes served by `front.mjs` and existing directories
 *   (matching `serve.py` directory listings).
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { tailnetSuffix } from "../ops/tailnet.ts";

export type BrokenLinkReason = "truncated-discord-url" | "missing-local-report" | "invalid-report-path" | "credential-in-link";

export interface BrokenLink {
  url: string;
  reason: BrokenLinkReason;
  detail?: string;
}

export interface ValidateLinkOpts {
  reportsRoot?: string;
}

const DISCORD_CHANNELS_RE =
  /^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels(?:\/([^/?#]+)(?:\/([^/?#]+)(?:\/([^/?#]+))?)?)?(?:[/?#]|$)/i;

const SNOWFLAKE_RE = /^\d{15,22}$/;

export const URL_IN_TEXT_RE =
  /https?:\/\/(?:\[[^\s<>`"'()[\]]+\]|[^\s<>`"'()[\]]+)(?:\([^\s<>`"'()[\]]*\)|[^\s<>`"'()[\]])*/gi;

export function defaultReportsRoot(): string {
  const envRoot = (process.env.OMP_LINKVALIDATE_REPORTS_ROOT || process.env.REPORTS_WEB_DIR || "").trim();
  return envRoot || join(homedir(), "Documents", "reports", "web");
}

/** Strip surrounding/trailing prose, markdown, JSON, or backtick punctuation from a URL candidate. */
export function trimUrlPunct(raw: string): string {
  let s = raw.trim().replace(/^[<(`'"*~]+/, "");
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (
      last === "." ||
      last === "," ||
      last === ";" ||
      last === ":" ||
      last === "!" ||
      last === "*" ||
      last === "~" ||
      last === ">" ||
      last === "`" ||
      last === "'" ||
      last === '"'
    ) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (s.match(/\(/g) ?? []).length;
      const closes = (s.match(/\)/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (s.match(/\[/g) ?? []).length;
      const closes = (s.match(/\]/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

/** True when a Discord `/channels/...` URL has a truncated or invalid numeric snowflake (<15 or >22 digits). */
export function isTruncatedDiscordUrl(url: string): boolean {
  const m = DISCORD_CHANNELS_RE.exec(trimUrlPunct(url));
  if (!m) return false;
  const [, guild, channel, message] = m;
  if (!guild) return true;
  if (!channel) return guild !== "@me";
  if (guild !== "@me" && !SNOWFLAKE_RE.test(guild)) return true;
  if (!SNOWFLAKE_RE.test(channel)) return true;
  if (message !== undefined && !SNOWFLAKE_RE.test(message)) return true;
  return false;
}

export function isLocalReportHost(u: URL): boolean {
  const host = u.hostname.toLowerCase();
  const port = u.port;
  if (host === "127.0.0.1" || host === "localhost") {
    return port === "8791" || port === "8790";
  }
  // Ignore non-default ports on tailnet hosts (e.g. GitLab :8446).
  if (port && port !== "443" && port !== "80") return false;
  const suffix = tailnetSuffix();
  if (suffix && host.endsWith(`.${suffix}`)) return true;
  if (host.endsWith(".ts.net")) return true;
  return false;
}

export type ResolvedReportTarget =
  | { kind: "file"; path: string }
  | { kind: "dynamic" }
  | { kind: "invalid"; detail: string }
  | null;

/** Resolve a local `/reports/...` URL to a filesystem path under `reportsRoot`, or `null` if not a local report URL. */
export function resolveLocalReportPath(url: string, reportsRoot?: string): ResolvedReportTarget {
  const clean = trimUrlPunct(url);
  let u: URL;
  try {
    u = new URL(clean);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const rawHadReports = /^https?:\/\/[^/?#]+\/reports(?:\/|$)/i.test(clean);
  if (u.pathname !== "/reports" && !u.pathname.startsWith("/reports/")) {
    if (rawHadReports && isLocalReportHost(u)) {
      return { kind: "invalid", detail: "path traversal outside reports root" };
    }
    return null;
  }
  if (!isLocalReportHost(u)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(u.pathname);
  } catch {
    return { kind: "invalid", detail: "malformed percent-encoding in report path" };
  }
  if (decoded.includes("\0")) {
    return { kind: "invalid", detail: "null byte in report path" };
  }

  const root = resolve(reportsRoot ?? defaultReportsRoot());
  const rel = decoded.replace(/^\/reports\/+/, "").replace(/^\/reports$/, "");
  const target = resolve(root, rel);
  if (target !== root && !target.startsWith(`${root}${sep}`)) {
    return { kind: "invalid", detail: "path traversal outside reports root" };
  }

  // Dynamic routes served by firstmate-front.service (front.mjs:8791), checked after containment.
  for (const name of ["firstmate", "chief"]) {
    const app = resolve(root, name);
    if (target === app || target.startsWith(`${app}${sep}`)) return { kind: "dynamic" };
  }
  return { kind: "file", path: target };
}

/** Validate a single local `/reports/...` URL against `reportsRoot` (fast, local filesystem check only). */
export function validateLocalReportUrl(
  url: string,
  opts: ValidateLinkOpts = {},
): { ok: boolean; reason?: BrokenLinkReason; resolvedPath?: string; detail?: string } {
  const root = resolve(opts.reportsRoot ?? defaultReportsRoot());
  const resolved = resolveLocalReportPath(url, root);
  if (!resolved) return { ok: true };
  if (resolved.kind === "dynamic") return { ok: true };
  if (resolved.kind === "invalid") {
    return { ok: false, reason: "invalid-report-path", detail: resolved.detail };
  }
  // If reportsRoot itself does not exist on this host/test env, skip local fs checks.
  if (!existsSync(root)) return { ok: true };
  if (existsSync(resolved.path)) {
    return { ok: true, resolvedPath: resolved.path };
  }
  return {
    ok: false,
    reason: "missing-local-report",
    resolvedPath: resolved.path,
    detail: `report path does not exist: ${resolved.path}`,
  };
}

/** Validate one outbound URL (Discord snowflake truncation + local `/reports/...` existence). */
export function validateOutboundUrl(url: string, opts: ValidateLinkOpts = {}): BrokenLink | null {
  const clean = trimUrlPunct(url);
  if (!clean) return null;
  if (isTruncatedDiscordUrl(clean)) {
    return { url: clean, reason: "truncated-discord-url", detail: "Discord channel/message snowflake is truncated" };
  }
  const rep = validateLocalReportUrl(clean, opts);
  if (!rep.ok) {
    return { url: clean, reason: rep.reason ?? "missing-local-report", detail: rep.detail };
  }
  return null;
}

/** Scan outbound Discord text for broken `/reports/...` or truncated Discord URLs. */
export function validateOutboundLinks(
  text: string,
  opts: ValidateLinkOpts = {},
): { ok: boolean; broken: BrokenLink[] } {
  if (!text) return { ok: true, broken: [] };
  const broken: BrokenLink[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(URL_IN_TEXT_RE)) {
    const clean = trimUrlPunct(m[0]);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    const err = validateOutboundUrl(clean, opts);
    if (err) broken.push(err);
  }
  return { ok: broken.length === 0, broken };
}
