/**
 * Owner 2026-10-15: /usage posts the same provider usage limits as `omp usage`, for every authenticated
 * account. It runs OMP's own command (`--json --redact`), so it reads OMP's credential store the supported
 * way and shows only shortened account names. The formatter is pure so it can be tested.
 */
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { bar } from "../ops/rigstats.ts";
import { type BillingConfig, formatBillingBadge, loadBillingConfig, matchBillingAccount } from "./billing.ts";

const run = promisify(execFile);

interface Limit {
  label?: string;
  status?: string;
  scope?: { shared?: boolean; sharedGroup?: string };
  window?: { label?: string; resetsAt?: number };
  amount?: { usedFraction?: number };
}
interface Report {
  provider: string;
  fetchedAt?: number;
  metadata?: { email?: string; orgName?: string; planType?: string; limitReached?: boolean };
  resetCredits?: { availableCount?: number };
  limits?: Limit[];
}
interface Capacity {
  window: string;
  meter?: string;
  accounts: number;
  remainingAccounts: number;
}
export interface UsageJson {
  generatedAt?: number;
  reports?: Report[];
  capacity?: Record<string, Capacity[]>;
  accountsWithoutUsage?: unknown[];
  disabledCredentials?: unknown[];
  /** Added by usageReport from `omp usage accounts --json`: provider ids only, no identities. */
  signedIn?: { provider: string }[];
  /** Added by usageReport from `agy -p /usage --output-format json` (card usage-antigravity-quota-groups). */
  antigravity?: AgGroup[];
  /** Added by usageReport when multiple Antigravity accounts are configured under ~/.omp/antigravity-cli/gemini/. */
  antigravityAccounts?: AgAccount[];
}
/** One Antigravity quota group as the antigravity CLI reports it; each group has its own weekly and 5-hour limit. */
export interface AgGroup {
  name?: string;
  buckets?: { name?: string; description?: string; window?: string; remaining_fraction?: number; reset_time?: string; disabled?: boolean }[];
}
/** One Antigravity account's quota groups with a shortened/redacted label (never raw email or secrets). */
export interface AgAccount {
  label?: string;
  groups: AgGroup[];
}
const AG_PROVIDERS: Record<string, true> = { "antigravity-cli": true, "google-antigravity": true };
const AG_WINDOW: Record<string, string> = { weekly: "Weekly Limit", "5h": "Five Hour Limit" };

/**
 * Card usage-markdown-broken (owner 2026-11-26): text that comes from data (redacted account names such as
 * "js*7@*", org names, plan types, limit labels, CLI descriptions) is escaped, so a `*`, `_`, `~`, `` ` `` or `|`
 * in it never opens italics, code or a spoiler that swallows the next lines. A newline in it becomes a space,
 * so data never starts a line of its own (a `#` header or `>` quote).
 */
export const md = (s: string): string => s.replace(/\s*[\r\n]+\s*/g, " ").replace(/[\\*_~`|]/g, "\\$&");

/**
 * Cut text to at most `max` characters at a line boundary. Every line of the report is balanced Markdown on
 * its own, so a cut between lines never leaves an open `` ` `` or `**` (a cut inside the bar did: card
 * usage-markdown-broken). Trailing headers, blank lines and account lines without rows are dropped too.
 * `note` is appended on its own line when something was cut. When `allowMidLineSlice` is true (default), a
 * first line longer than `max` is sliced (keeping plain-text channel edits useful for any text); when false,
 * lines are never split mid-line so embed Markdown stays balanced even under tight budgets.
 */
export function cutLines(text: string, max: number, note = "", allowMidLineSlice = true): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  const room = max - (note ? note.length + 1 : 0);
  const lines = text.split("\n");
  const keep: string[] = [];
  let len = -1;
  for (const l of lines) {
    if (len + 1 + l.length > room) break;
    keep.push(l);
    len += 1 + l.length;
  }
  if (!keep.length && allowMidLineSlice && room > 0) keep.push(lines[0]!.slice(0, room).replace(/[\uD800-\uDBFF]$/, ""));
  while (keep.length && /^(\s*|#{1,3} .*|-# .*|👤 .*|\*\*(?:\\.|[^*\\])*\*\*)$/u.test(keep.at(-1)!)) keep.pop();
  if (!keep.length) {
    if (!allowMidLineSlice) return note && note.length <= max ? note : "";
    if (room < 0) return "";
  }
  return note ? [...keep, note].join("\n") : keep.join("\n");
}

/**
 * Owner 2026-11-22 (https://discord.com/channels/1450000000012582912/1450000000029360128/1450000001048576000, FIRSTMATE
 * clarification 1450000001052770304): `omp usage` returns no Antigravity report, so /usage shows the antigravity CLI's
 * own "Models & Quota" numbers: per model group (Gemini; Claude and GPT) the weekly and 5-hour limit REMAINING, with
 * two decimals and "Refreshes in Xh Ym" exactly like the CLI screen, and a disabled limit with the CLI's own reason.
 * Every group is shown, also an empty one. The bar here shows what is left (the CLI's bar), not what is used.
 */
const isFiniteNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function formatAgGroups(groups: AgGroup[], now: number): string[] {
  const out: string[] = [];
  for (const g of groups) {
    out.push(`**${md((g.name || "Models").toUpperCase())}**`);
    for (const b of g.buckets ?? []) {
      const rawLabel = (b.name || AG_WINDOW[b.window ?? ""] || b.window || "Limit").trim();
      const label = md(rawLabel.replace(/(?:^|\s+)remaining$/i, "").trim() || "Limit");
      if (b.disabled) {
        // The CLI prints "Disabled: <the bucket description>" (whole text; capped so the section stays short).
        const why = md((b.description ?? "").trim() || "this limit does not apply now.");
        out.push(`⏸️ ${label}`, `\u2003↳ Disabled: ${why.slice(0, 300).replace(/\\$/, "")}`);
        continue;
      }
      if (!isFiniteNum(b.remaining_fraction)) continue;
      const left = Math.max(0, Math.min(1, b.remaining_fraction));
      const leftPct = Math.round(left * 10_000) / 100;
      out.push(`${dotLeftPct(leftPct)} \`${bar(leftPct)}\` **${leftPct.toFixed(2)}% left** ${label}`);
      const reset = Date.parse(b.reset_time ?? "");
      if (reset > now) {
        const mins = Math.floor((reset - now) / 60_000);
        out.push(`\u2003↳ Refreshes in ${Math.floor(mins / 60)}h ${mins % 60}m · ${ts(reset, "f")}`);
      }
    }
  }
  return out;
}

function formatAgSingleBody(groups: AgGroup[], now: number): string[] {
  return ["-# Models & Quota from the antigravity CLI · each model group has its own quota", ...formatAgGroups(groups, now)];
}

function formatAgAccountBody(accounts: AgAccount[], now: number, billing?: BillingConfig | null): string[] {
  const out = [`-# ${accounts.length} account${accounts.length === 1 ? "" : "s"} · Models & Quota from the antigravity CLI`];
  accounts.forEach((acct, idx) => {
    const matched = matchBillingAccount(billing, "antigravity-cli", [acct.label]);
    const badge = matched ? formatBillingBadge(matched, now, billing?.defaultRemindDaysBefore) : null;
    out.push(`👤 ${acct.label ? md(acct.label) : `Account ${idx + 1}`}${badge ? ` · ${badge}` : ""}`);
    out.push(...formatAgGroups(acct.groups, now));
  });
  return out;
}

export function formatAntigravity(groups: AgGroup[], now = Date.now()): string[] {
  return ["", `### ${providerDot("antigravity-cli")} Google Antigravity`, ...formatAgSingleBody(groups, now)];
}

export function formatAntigravityAccounts(accounts: AgAccount[], now = Date.now(), billing?: BillingConfig | null): string[] {
  return ["", `### ${providerDot("antigravity-cli")} Google Antigravity`, ...formatAgAccountBody(accounts, now, billing)];
}

/** Shorten an email to match `omp usage --redact` (never expose full address). */
export function redactEmail(email: string): string {
  const s = email.trim();
  const at = s.indexOf("@");
  if (at <= 0) return s.length > 2 ? `${s.slice(0, 2)}*` : "account";
  const local = s.slice(0, at);
  return `${local.slice(0, 2)}*${local.length > 3 ? local.slice(-1) : ""}@*`;
}

const rec = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
/** The groups of the CLI's `/usage` JSON (`command.data.groups`); undefined for any other shape. */
export function agGroups(doc: unknown): AgGroup[] | undefined {
  const groups = rec(rec(rec(doc)?.command)?.data)?.groups;
  if (!Array.isArray(groups)) return undefined;
  return groups.flatMap((g) => {
    const o = rec(g);
    if (!o || !Array.isArray(o.buckets)) return [];
    const buckets = o.buckets.flatMap((b) => {
      const x = rec(b);
      if (!x || (typeof x.remaining_fraction !== "number" && x.disabled !== true)) return [];
      return [
        {
          name: str(x.name),
          description: str(x.description),
          window: str(x.window),
          remaining_fraction: typeof x.remaining_fraction === "number" ? x.remaining_fraction : undefined,
          reset_time: str(x.reset_time),
          disabled: x.disabled === true,
        },
      ];
    });
    return [{ name: str(o.name), buckets }];
  });
}

const NAMES: Record<string, string> = {
  anthropic: "Anthropic (Claude)",
  "openai-codex": "OpenAI Codex",
  openai: "OpenAI",
  google: "Google",
  "google-gemini-cli": "Gemini CLI",
  "antigravity-cli": "Google Antigravity",
  "google-antigravity": "Google Antigravity",
  openrouter: "OpenRouter",
};
const providerName = (p: string) => NAMES[p] ?? p.replace(/(^|-)(\w)/g, (_, s: string, c: string) => `${s ? " " : ""}${c.toUpperCase()}`);
// Owner 2026-11-05: brand-colour circle before each provider name, for fast reading on the phone.
const BRAND: Record<string, string> = { anthropic: "🟠", "openai-codex": "⚪", openai: "⚪", google: "🔵", "google-gemini-cli": "🔵", "google-antigravity": "🔵", "antigravity-cli": "🔵", openrouter: "🟣", venice: "🟤", xai: "⚫" };
export const providerDot = (p: string) => BRAND[p] ?? (/google|gemini/.test(p) ? "🔵" : /openai|codex/.test(p) ? "⚪" : "⚫");
const DOT_COLOR: Record<string, number> = { "🟠": 0xe67e22, "⚪": 0x95a5a6, "🔵": 0x3498db, "🟣": 0x9b59b6, "🟤": 0xa0522d, "⚫": 0x2c2f33 };
export const providerColor = (p: string): number => DOT_COLOR[providerDot(p)] ?? 0x5865f2;
const INFO_EMBED_COLOR = 0x5865f2;
export const MAX_USAGE_EMBED_CHARS = 5900;

/** One Discord embed card in the /usage report (plain JSON object compatible with discord.js APIEmbed). */
export interface UsageEmbed {
  title?: string;
  description?: string;
  color?: number;
}

/** Complete Discord message payload for /usage and 📊-usage: header content plus per-provider embed cards. */
export interface UsageMessage {
  content: string;
  embeds: UsageEmbed[];
}
const clampUsedFraction = (raw: unknown, status?: string): number => {
  if (raw === Number.POSITIVE_INFINITY) return 1;
  if (raw === Number.NEGATIVE_INFINITY) return 0;
  if (isFiniteNum(raw)) return Math.max(0, Math.min(1, raw));
  return status && status !== "ok" ? 1 : 0;
};
const dotLeftPct = (leftPct: number, status?: string) => (status && status !== "ok" ? "🔴" : leftPct <= 10 ? "🔴" : leftPct <= 30 ? "🟡" : "🟢");
const ts = (ms: number, style: "R" | "T" | "f") => `<t:${Math.floor(ms / 1000)}:${style}>`;
const WIN = /\b(\d+\s*(?:hours?|hrs?|h|days?|d|weeks?|w|months?))\b/i;
export function splitLabel(label: string, fallback = "Limit"): { name: string; window: string } {
  const m = label.match(WIN);
  if (!m) return { name: label, window: "" };
  const name = label.replace(m[0], "").replace(/\s{2,}/g, " ").trim();
  return { name: name || fallback, window: m[1] ?? m[0] };
}

function age(ms: number): string {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

/** Drop duplicate rows for the same shared bucket/window (e.g. OMP's google-antigravity emits 3p-weekly for both anthropic and openai with the same sharedGroup). */
function dedupeLimits(limits: readonly Limit[]): Limit[] {
  const seen = new Set<string>();
  const out: Limit[] = [];
  for (const l of limits) {
    const sg = l.scope?.shared ? (l.scope.sharedGroup?.trim() ?? "") : "";
    if (sg) {
      const wl = typeof l.window?.label === "string" ? l.window.label.trim().toLowerCase() : "";
      const key = `${sg}\0${wl}\0${l.window?.resetsAt ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    out.push(l);
  }
  return out;
}

function limitWindow(l: Limit, name: string, parsedWindow: string): string {
  if (parsedWindow) return parsedWindow;
  const wl = typeof l.window?.label === "string" ? l.window.label.trim() : "";
  return wl && wl.toLowerCase() !== name.trim().toLowerCase() ? wl : "";
}

function filterAgGroups(groups: readonly AgGroup[] | undefined): AgGroup[] {
  return (groups ?? [])
    .map((g) => ({
      ...g,
      buckets: (g.buckets ?? []).filter((b) => b.disabled === true || isFiniteNum(b.remaining_fraction)),
    }))
    .filter((g) => g.buckets.length > 0);
}

function normalizeAg(u: UsageJson): { agAccounts: AgAccount[]; ag: AgGroup[]; hasAg: boolean } {
  const agAccounts = (u.antigravityAccounts ?? [])
    .map((a) => ({ label: a.label, groups: filterAgGroups(a.groups) }))
    .filter((a) => a.groups.length > 0);
  const ag = filterAgGroups(u.antigravity);
  return { agAccounts, ag, hasAg: agAccounts.length > 0 || ag.length > 0 };
}

function formatProviderBody(provider: string, reports: Report[], caps: Capacity[], now: number, billing?: BillingConfig | null): string[] {
  const note = AG_PROVIDERS[provider] ? " · from OMP (agy CLI unavailable)" : "";
  const out: string[] = [`-# ${reports.length} account${reports.length === 1 ? "" : "s"}${note}`];
  for (const r of reports) {
    const m = r.metadata ?? {};
    const who = md([m.email, m.orgName].filter(Boolean).join(" · ") || "account");
    const extra: string[] = [];
    if (m.planType) extra.push(`plan ${md(m.planType)}`);
    if (r.resetCredits?.availableCount) extra.push(`✦ ${r.resetCredits.availableCount} saved resets`);
    if (r.fetchedAt && now - r.fetchedAt > 15 * 60_000) extra.push(`data ${age(now - r.fetchedAt)} old`);
    const matched = matchBillingAccount(billing, provider, [m.email, m.orgName]);
    const badge = matched ? formatBillingBadge(matched, now, billing?.defaultRemindDaysBefore) : null;
    if (badge) extra.push(badge);
    out.push(`👤 ${who}${extra.length ? ` · ${extra.join(" · ")}` : ""}`);
    for (const l of dedupeLimits(r.limits ?? [])) {
      const used = clampUsedFraction(l.amount?.usedFraction, l.status);
      const leftPct = Math.round((1 - used) * 100);
      // Owner 2026-11-05: bar in inline code so every segment has the same width; window + reset on an
      // indented second line so nothing wraps. "Claude 7 Day (Fable)" -> name "Claude (Fable)", window "7 Day".
      // Owner 2026-12-21 (card bot-unify-usage-left-pct): every provider displays 100% left down to 0% left.
      const { name, window } = splitLabel(l.label ?? "limit", provider === "anthropic" ? "Claude" : /codex/.test(provider) ? "Codex" : providerName(provider));
      const win = limitWindow(l, name, window);
      const reset = l.window?.resetsAt && l.window.resetsAt > now ? `resets ${ts(l.window.resetsAt, "R")}` : "";
      out.push(`${dotLeftPct(leftPct, l.status)} \`${bar(leftPct)}\` **${leftPct}% left** ${md(name)}`);
      const sub = [md(win), reset].filter(Boolean).join(" · ");
      if (sub) out.push(`\u2003↳ ${sub}`);
    }
  }
  for (const c of caps) out.push(`📦 ${md(c.window)}${c.meter ? ` (${md(c.meter)})` : ""}: ${c.remainingAccounts.toFixed(2)} of ${c.accounts} accounts left`);
  return out;
}

function collectSections(u: UsageJson) {
  const { agAccounts, ag, hasAg } = normalizeAg(u);
  const byProvider = new Map<string, Report[]>();
  // Card usage-antigravity-discrepancy: when `agy -p /usage` returned Antigravity Models & Quota groups,
  // suppress OMP's `google-antigravity`/`antigravity-cli` report at the provider level so /usage never shows
  // two conflicting Google Antigravity sections or mixes `% remaining` with `% used` (OMP's direct
  // retrieveUserQuotaSummary omits Gemini Models and reports % used, while `agy /usage` reports both
  // Gemini Models and Claude & GPT models as % remaining; redacted labels also differ between OMP and agy).
  for (const r of u.reports ?? []) {
    if (hasAg && AG_PROVIDERS[r.provider]) continue;
    byProvider.set(r.provider, [...(byProvider.get(r.provider) ?? []), r]);
  }
  // Claude first: it is the main subscription (code writing runs on it).
  const order = [...byProvider].sort(([a], [b]) => Number(b === "anthropic") - Number(a === "anthropic"));
  // Owner 2026-11-20: list every signed-in provider, also when OMP has no usage meter for it (Antigravity).
  // If any Antigravity source already rendered (agy CLI or OMP fallback), suppress both AG provider ids from quiet;
  // otherwise collapse both AG ids under one "antigravity-cli" quiet entry so Google Antigravity appears once.
  const hasAgReport = hasAg || [...byProvider.keys()].some((p) => AG_PROVIDERS[p]);
  const quiet = new Map<string, number>();
  for (const a of u.signedIn ?? []) {
    if (byProvider.has(a.provider) || (hasAgReport && AG_PROVIDERS[a.provider])) continue;
    const key = AG_PROVIDERS[a.provider] ? "antigravity-cli" : a.provider;
    quiet.set(key, (quiet.get(key) ?? 0) + 1);
  }
  return { byProvider, order, agAccounts, ag, hasAg, quiet };
}

function formatQuietLines(quiet: Map<string, number>): string[] {
  const out: string[] = [];
  for (const [p, n] of quiet) out.push(`${providerDot(p)} ${md(providerName(p))} · ${n} account${n === 1 ? "" : "s"} · quota not reported by OMP`);
  return out;
}

function trimTitle(s: string, max: number): string {
  if (max <= 0) return "";
  if (s.length <= max) return s;
  if (max === 1) return "…";
  const body = s
    .slice(0, max - 1)
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/(^|[^\\])((?:\\\\)*)\\$/, "$1$2");
  return `${body}…`;
}

/**
 * Enforce all Discord limits on a usage message payload (`content <= 2000`, `embeds <= 10`, each `title <= 256`,
 * each `description <= 4096`, total embed chars `<= Math.min(6000, maxTotal)`). Descriptions cut strictly on
 * whole lines (`allowMidLineSlice = false`) so Markdown stays balanced even under overflow.
 */
export function clipUsageMessage(msg: UsageMessage, maxTotal = MAX_USAGE_EMBED_CHARS): UsageMessage {
  const content = cutLines(msg.content, 2000, "…");
  const cap = Number.isNaN(maxTotal) ? MAX_USAGE_EMBED_CHARS : Math.max(0, Math.min(6000, Math.floor(maxTotal)));
  let embeds: UsageEmbed[] = [];
  for (const raw of msg.embeds ?? []) {
    const title = raw.title?.trim() || undefined;
    const description = raw.description?.trim() || undefined;
    if (!title && !description) continue;
    embeds.push({
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(typeof raw.color === "number" ? { color: raw.color } : {}),
    });
  }
  if (embeds.length > 10) {
    const folded = embeds
      .slice(9)
      .map((e) => [e.title ? `**${e.title.replace(/\s*[\r\n]+\s*/g, " ")}**` : "", e.description ?? ""].filter(Boolean).join("\n"))
      .filter(Boolean)
      .join("\n\n");
    embeds = [...embeds.slice(0, 9), { title: "Other providers", ...(folded ? { description: folded } : {}), color: INFO_EMBED_COLOR }];
  }
  embeds = embeds
    .map((e): UsageEmbed => {
      const title = e.title ? trimTitle(e.title, 256).trim() || undefined : undefined;
      const description = e.description ? cutLines(e.description, 4096, "… (shortened)", false).trim() || undefined : undefined;
      return {
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...(typeof e.color === "number" ? { color: e.color } : {}),
      };
    })
    .filter((e) => Boolean(e.title || e.description));

  let titleSum = embeds.reduce((acc, e) => acc + (e.title?.length ?? 0), 0);
  while (embeds.length > 1 && titleSum > cap) {
    const dropped = embeds.pop()!;
    titleSum -= dropped.title?.length ?? 0;
  }
  if (embeds.length === 1 && titleSum > cap) {
    const trimmed = trimTitle(embeds[0]!.title ?? "", cap).trim() || undefined;
    embeds[0] = {
      ...(trimmed ? { title: trimmed } : {}),
      ...(embeds[0]!.description ? { description: embeds[0]!.description } : {}),
      ...(typeof embeds[0]!.color === "number" ? { color: embeds[0]!.color } : {}),
    };
    titleSum = trimmed?.length ?? 0;
  }

  const descBudget = Math.max(0, cap - titleSum);
  const descSum = embeds.reduce((acc, e) => acc + (e.description?.length ?? 0), 0);
  if (descSum > descBudget) {
    let remaining = descBudget;
    const order = embeds.map((e, i) => ({ i, len: e.description?.length ?? 0 })).sort((a, b) => a.len - b.len);
    const nextDescs: (string | undefined)[] = embeds.map((e) => e.description);
    for (let k = 0; k < order.length; k++) {
      const { i, len } = order[k]!;
      const share = Math.floor(remaining / (order.length - k));
      if (len <= share) {
        remaining -= len;
      } else {
        const cut = share > 0 ? cutLines(embeds[i]!.description ?? "", share, "… (shortened)", false).trim() : "";
        nextDescs[i] = cut || undefined;
        remaining -= cut.length;
      }
    }
    embeds = embeds
      .map((e, i): UsageEmbed => ({
        ...(e.title ? { title: e.title } : {}),
        ...(nextDescs[i] ? { description: nextDescs[i] } : {}),
        ...(typeof e.color === "number" ? { color: e.color } : {}),
      }))
      .filter((e) => Boolean(e.title || e.description));
  } else {
    embeds = embeds.filter((e) => Boolean(e.title || e.description));
  }
  return { content, embeds };
}

/**
 * Card usage-report-shortened-codex (2026-11-26): render `/usage` and `📊-usage` as one Discord message with
 * per-provider embeds (up to 6,000 embed chars across up to 10 embeds) so every account fits without truncation.
 */
export function formatUsageMessage(u: UsageJson, now = Date.now(), billing?: BillingConfig | null): UsageMessage {
  const { byProvider, order, agAccounts, ag, hasAg, quiet } = collectSections(u);
  const contentLines: string[] = [`📊 **AI usage** · ${ts(u.generatedAt ?? now, "T")}`];
  const embeds: UsageEmbed[] = [];

  for (const [provider, reports] of order) {
    const caps = (u.capacity?.[provider] ?? []).filter((c) => c.accounts > 1);
    embeds.push({
      title: `${providerDot(provider)} ${md(providerName(provider))}`,
      description: formatProviderBody(provider, reports, caps, now, billing).join("\n"),
      color: providerColor(provider),
    });
  }
  if (agAccounts.length) {
    embeds.push({
      title: `${providerDot("antigravity-cli")} Google Antigravity`,
      description: formatAgAccountBody(agAccounts, now, billing).join("\n"),
      color: providerColor("antigravity-cli"),
    });
  } else if (ag.length) {
    embeds.push({
      title: `${providerDot("antigravity-cli")} Google Antigravity`,
      description: formatAgSingleBody(ag, now).join("\n"),
      color: providerColor("antigravity-cli"),
    });
  }
  if (quiet.size) {
    embeds.push({
      title: "Signed in, no usage data",
      description: formatQuietLines(quiet).join("\n"),
      color: INFO_EMBED_COLOR,
    });
  }
  if (!byProvider.size && !quiet.size && !hasAg) contentLines.push("", "No usage reports. No authenticated provider returned usage.");
  const missing = u.accountsWithoutUsage?.length ?? 0;
  const disabled = u.disabledCredentials?.length ?? 0;
  if (missing || disabled) contentLines.push("");
  if (missing) contentLines.push(`⚠️ ${missing} account(s) returned no usage data`);
  if (disabled) contentLines.push(`⚠️ ${disabled} credential(s) are disabled in OMP`);
  return clipUsageMessage({ content: contentLines.join("\n"), embeds }, MAX_USAGE_EMBED_CHARS);
}

export function formatUsage(u: UsageJson, now = Date.now(), billing?: BillingConfig | null): string {
  const out: string[] = [`📊 **AI usage** · ${ts(u.generatedAt ?? now, "T")}`];
  const { byProvider, order, agAccounts, ag, hasAg, quiet } = collectSections(u);
  for (const [provider, reports] of order) {
    const caps = (u.capacity?.[provider] ?? []).filter((c) => c.accounts > 1);
    out.push("", `### ${providerDot(provider)} ${md(providerName(provider))}`, ...formatProviderBody(provider, reports, caps, now, billing));
  }
  // Kept outside the length cut below, so a long report never drops these lines.
  const tail: string[] = agAccounts.length
    ? formatAntigravityAccounts(agAccounts, now, billing)
    : ag.length
      ? formatAntigravity(ag, now)
      : [];
  if (quiet.size) {
    tail.push("", "### Signed in, no usage data", ...formatQuietLines(quiet));
  }
  if (!byProvider.size && !quiet.size && !hasAg) out.push("", "No usage reports. No authenticated provider returned usage.");
  const missing = u.accountsWithoutUsage?.length ?? 0;
  const disabled = u.disabledCredentials?.length ?? 0;
  if (missing) out.push("", `⚠️ ${missing} account(s) returned no usage data`);
  if (disabled) out.push(`⚠️ ${disabled} credential(s) are disabled in OMP`);
  const text = out.join("\n");
  // tail starts with "", so joining with "\n" before it keeps the blank line above its heading.
  // Both cuts keep whole lines: a cut inside a line left an open ` that broke the rest (card usage-markdown-broken).
  const cutTail = tail.length ? cutLines("\n" + tail.join("\n"), 1500, "… (shortened)") : "";
  const end = !cutTail || cutTail.startsWith("\n") ? cutTail : `\n${cutTail}`;
  return cutLines(text, 1990 - end.length, "… (shortened)") + end;
}

function readAgAccountLabel(accountDir: string): string | undefined {
  try {
    const logPath = join(accountDir, "antigravity-cli", "cli.log");
    if (!existsSync(logPath)) return undefined;
    const text = readFileSync(logPath, "utf8");
    const matches = text.match(/applyAuthResult:\s+email=([^,\s]+)/g);
    const last = matches?.at(-1);
    const email = last?.split("email=")[1];
    return email ? redactEmail(email) : undefined;
  } catch {
    return undefined;
  }
}

async function fetchAntigravityAccounts(
  agyBin: string,
  opts: { maxBuffer: number; cwd: string },
  agGeminiDir = join(homedir(), ".omp", "antigravity-cli", "gemini"),
): Promise<AgAccount[] | undefined> {
  let dirs: string[] = [];
  try {
    dirs = readdirSync(agGeminiDir)
      .filter((d) => /^[0-9a-f]{64}$/.test(d) && existsSync(join(agGeminiDir, d, "antigravity-cli", "antigravity-oauth-token")))
      .sort();
  } catch {
    dirs = [];
  }
  if (!dirs.length) return undefined;
  const results = await Promise.all(
    dirs.map(async (d, idx): Promise<AgAccount | undefined> => {
      const accountDir = join(agGeminiDir, d);
      const tmp = mkdtempSync(join(tmpdir(), "omp-agy-usage-"));
      try {
        symlinkSync(accountDir, join(tmp, ".gemini"));
        // Disable DBus keyring lookup so each account uses its own file-based antigravity-oauth-token.
        const { stdout } = await run(agyBin, ["-p", "/usage", "--output-format", "json"], {
          ...opts,
          timeout: 20_000,
          env: { ...process.env, HOME: tmp, DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent" },
        });
        const groups = agGroups(JSON.parse(stdout));
        if (!groups?.length) return undefined;
        return { label: readAgAccountLabel(accountDir) ?? `Account ${idx + 1}`, groups };
      } catch {
        return undefined;
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }),
  );
  const accounts = results.filter((a): a is AgAccount => Boolean(a));
  return accounts.length ? accounts : undefined;
}

/** Everything `/usage` shows, as data: `omp usage --json --redact` plus signed-in providers and Antigravity groups. */
export async function usageData(ompBin: string, agyBin = process.env.AGY_BIN || "agy"): Promise<UsageJson> {
  const opts = { timeout: 45_000, maxBuffer: 4 * 1024 * 1024, cwd: "/tmp" };
  // Query all configured OMP Antigravity accounts in parallel; fall back to default `agy` if none found.
  const agP = fetchAntigravityAccounts(agyBin, opts).then(async (accounts) => {
    if (accounts?.length) return { accounts };
    const groups = await run(agyBin, ["-p", "/usage", "--output-format", "json"], { ...opts, timeout: 20_000 })
      .then(({ stdout }) => agGroups(JSON.parse(stdout)))
      .catch(() => undefined);
    return groups ? { groups } : undefined;
  });
  const { stdout } = await run(ompBin, ["usage", "--json", "--redact"], opts);
  const u = JSON.parse(stdout) as UsageJson;
  // Provider ids only; account identities are dropped here and never reach Discord.
  try {
    const acc = JSON.parse((await run(ompBin, ["usage", "accounts", "--json"], opts)).stdout) as { accounts?: { provider: string }[] };
    u.signedIn = (acc.accounts ?? []).map((a) => ({ provider: a.provider }));
  } catch {
    /* older OMP without `usage accounts`: show reports only */
  }
  const agRes = await agP;
  if (agRes?.accounts?.length) u.antigravityAccounts = agRes.accounts;
  else if (Array.isArray(agRes?.groups)) u.antigravity = agRes.groups;
  return u;
}

export async function usageReport(ompBin: string, agyBin = process.env.AGY_BIN || "agy"): Promise<string> {
  return formatUsage(await usageData(ompBin, agyBin), Date.now(), loadBillingConfig());
}

export async function usageReportMessage(ompBin: string, agyBin = process.env.AGY_BIN || "agy"): Promise<UsageMessage> {
  return formatUsageMessage(await usageData(ompBin, agyBin), Date.now(), loadBillingConfig());
}

/**
 * True when at least one Anthropic account in `u` has usable quota for `targetModel`
 * (mirrors `parse_anthropic_pool` in `kit/bin/fm-stallheal` and `claude_pool_state` in `scripts/fm_boat.py`).
 * Limits whose label mentions "fable" only gate Fable models.
 */
export function hasUsableAnthropicQuota(
  u: UsageJson | null | undefined,
  targetModel = "anthropic/claude-opus-5-5",
): boolean {
  const reports = (u?.reports ?? []).filter((r) => r.provider === "anthropic");
  if (!reports.length) return false;
  const wantFable = targetModel.toLowerCase().includes("fable");
  for (const r of reports) {
    if (r.metadata?.limitReached) continue;
    const limits = (r.limits ?? []).filter((l) => wantFable || !String(l.label ?? "").toLowerCase().includes("fable"));
    if (!limits.length) continue;
    // Matches parse_anthropic_pool (fm-stallheal) and _claude_report_state (fm_boat.py): status === "exhausted" + metadata.limitReached.
    const exhausted = limits.some((l) => l.status === "exhausted");
    if (!exhausted) return true;
  }
  return false;
}

/** Live check via `omp usage -p anthropic --json --redact`. Never throws; returns false when unavailable. */
export async function checkAnthropicQuotaAvailable(
  ompBin: string,
  targetModel = "anthropic/claude-opus-5-5",
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const { stdout } = await run(ompBin, ["usage", "-p", "anthropic", "--json", "--redact"], {
      timeout: 30_000,
      maxBuffer: 2 * 1024 * 1024,
      cwd: "/tmp",
      ...(signal ? { signal } : {}),
    });
    const doc = JSON.parse(stdout) as UsageJson;
    return hasUsableAnthropicQuota(doc, targetModel);
  } catch {
    return false;
  }
}

/** One quota row in the dashboard status modal: a window of one account (or one Antigravity group bucket). */
export interface DashRow {
  account: string;
  name: string;
  window: string;
  pct: number;
  status: string;
  resetsAt: number | null;
}
/** One provider in the dashboard status modal (card dash-status-provider-quotas). */
export interface DashProvider {
  id: string;
  name: string;
  dot: string;
  accounts: number;
  worstPct: number | null;
  nextReset: number | null;
  state: "ok" | "warn" | "full" | "unknown";
  note?: string;
  rows: DashRow[];
}

const rowState = (r: DashRow): DashProvider["state"] => ((r.status !== "ok" && r.status !== "warning") || r.pct >= 100 ? "full" : r.pct >= 80 || r.status === "warning" ? "warn" : "ok");

/** Summary fields of one provider: worst %, next reset of a used-up window (else any window), overall state. */
function finishProvider(p: Omit<DashProvider, "worstPct" | "nextReset" | "state">): DashProvider {
  const states = p.rows.map(rowState);
  const full = p.rows.filter((r, i) => states[i] === "full" && r.resetsAt);
  const resets = (full.length ? full : p.rows).map((r) => r.resetsAt).filter((t): t is number => typeof t === "number");
  // "full" only when every window is used up; one free account keeps the provider usable (warn).
  const state: DashProvider["state"] = !p.rows.length ? "unknown" : states.every((s) => s === "full") ? "full" : states.some((s) => s !== "ok") ? "warn" : "ok";
  return { ...p, worstPct: p.rows.length ? Math.max(...p.rows.map((r) => r.pct)) : null, nextReset: resets.length ? Math.min(...resets) : null, state };
}

/**
 * Pure projection of usageData for the FIRSTMATE dashboard providers.json: the same providers and accounts
 * as /usage, with shortened (redacted) account names only. `paused` names Antigravity groups the neon lane paused.
 */
export function dashboardProviders(u: UsageJson, paused: Record<string, unknown> = {}): { generatedAt: number; providers: DashProvider[] } {
  const out: DashProvider[] = [];
  const { agAccounts: rawAgAccounts, ag, hasAg } = normalizeAg(u);
  const agAccounts: AgAccount[] = rawAgAccounts.length ? rawAgAccounts : ag.length ? [{ label: "Account 1", groups: ag }] : [];
  const byProvider = new Map<string, Report[]>();
  // Provider-level suppression matches collectSections() when agy CLI data is available.
  for (const r of u.reports ?? []) {
    if (hasAg && AG_PROVIDERS[r.provider]) continue;
    byProvider.set(r.provider, [...(byProvider.get(r.provider) ?? []), r]);
  }
  const order = [...byProvider].sort(([a], [b]) => Number(b === "anthropic") - Number(a === "anthropic"));
  for (const [provider, reports] of order) {
    const rows: DashRow[] = [];
    reports.forEach((r, i) => {
      const account = (r.metadata?.email ? redactEmail(r.metadata.email) : "") || `Account ${i + 1}`;
      for (const l of dedupeLimits(r.limits ?? [])) {
        const f = clampUsedFraction(l.amount?.usedFraction, l.status);
        const { name, window } = splitLabel(l.label ?? "limit", provider === "anthropic" ? "Claude" : /codex/.test(provider) ? "Codex" : providerName(provider));
        rows.push({ account, name, window: limitWindow(l, name, window), pct: Math.round(f * 100), status: l.status ?? "ok", resetsAt: l.window?.resetsAt ?? null });
      }
    });
    const caps = (u.capacity?.[provider] ?? []).filter((c) => c.accounts > 1);
    const noteParts = [
      ...(AG_PROVIDERS[provider] ? ["from OMP (agy CLI unavailable)"] : []),
      ...caps.map((c) => `${c.window}${c.meter ? ` (${c.meter})` : ""}: ${c.remainingAccounts.toFixed(2)} of ${c.accounts} accounts left`),
    ];
    const note = noteParts.join(" · ") || undefined;
    out.push(finishProvider({ id: provider, name: providerName(provider), dot: providerDot(provider), accounts: reports.length, note, rows }));
  }
  const agRows: DashRow[] = [];
  for (const a of agAccounts)
    for (const g of a.groups)
      for (const b of g.buckets ?? []) {
        if (b.disabled || !isFiniteNum(b.remaining_fraction)) continue;
        const rem = b.remaining_fraction;
        const t = b.reset_time ? Date.parse(b.reset_time) : Number.NaN;
        const group = g.name ?? "Group";
        agRows.push({
          account: a.label ?? "account",
          name: group + (paused[group] || paused.all ? " · ⏸ lane paused" : ""),
          window: b.window === "5h" ? "5 hours" : b.window === "weekly" ? "7 days" : (b.window ?? ""),
          pct: Math.round(Math.max(0, Math.min(1, 1 - rem)) * 100),
          status: rem <= 0 ? "exhausted" : "ok",
          resetsAt: Number.isFinite(t) ? t : null,
        });
      }
  if (agAccounts.length) {
    const note = agRows.length ? undefined : "all reported limits disabled";
    out.push(finishProvider({ id: "antigravity-cli", name: "Google Antigravity", dot: providerDot("antigravity-cli"), accounts: agAccounts.length, ...(note ? { note } : {}), rows: agRows }));
  }
  const seen = new Set(out.map((p) => p.id));
  const hasAgReport = hasAg || [...seen].some((p) => AG_PROVIDERS[p]);
  const quiet = new Map<string, number>();
  for (const a of u.signedIn ?? []) {
    if (seen.has(a.provider) || (hasAgReport && AG_PROVIDERS[a.provider])) continue;
    const key = AG_PROVIDERS[a.provider] ? "antigravity-cli" : a.provider;
    quiet.set(key, (quiet.get(key) ?? 0) + 1);
  }
  for (const [p, n] of quiet) out.push(finishProvider({ id: p, name: providerName(p), dot: providerDot(p), accounts: n, note: "quota not reported by OMP", rows: [] }));
  return { generatedAt: u.generatedAt ?? Date.now(), providers: out };
}
