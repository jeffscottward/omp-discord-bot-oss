import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type BillingCycle = "monthly" | "annual";
export type BillingStatus = "active" | "canceled";

export interface BillingAccount {
  id: string;
  provider: string;
  match: string[];
  label?: string;
  plan?: string;
  cycle?: BillingCycle;
  renewalDay?: number;
  renewalMonth?: number;
  nextRenewalDate?: string;
  status?: BillingStatus;
  remindDaysBefore?: number[];
  cost?: string;
  source?: string;
  verified?: boolean;
}

export interface BillingConfig {
  version?: number;
  updatedAt?: string;
  defaultRemindDaysBefore?: number[];
  accounts: BillingAccount[];
}

export interface ResolvedRenewal {
  date: string;
  daysUntil: number;
}

export interface BillingReminderHit {
  key: string;
  account: BillingAccount;
  renewalDate: string;
  daysUntil: number;
  message: string;
}

export const DEFAULT_BILLING_CONFIG_PATH = path.join(os.homedir(), ".config", "omp-discord", "billing-cycles.json");
export const DEFAULT_REMIND_DAYS_BEFORE = [3, 1];
export const BILLING_REMINDERS_CHANNEL_ID = "1450000000939524096";

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const AG_PROVIDERS: Record<string, true> = { "antigravity-cli": true, "google-antigravity": true };

function normalizeProvider(p: string): string {
  const s = p.trim().toLowerCase();
  return AG_PROVIDERS[s] ? "antigravity-cli" : s;
}

export function formatLocalYmd(now = Date.now()): string {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function parseYmd(ymd: string): { year: number; month: number; day: number } | null {
  const m = YMD_RE.exec(ymd.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const maxDay = daysInMonth(year, month);
  if (day > maxDay) return null;
  return { year, month, day };
}

export function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

export function clampDay(year: number, month1Based: number, day: number): number {
  const clamped = Math.max(1, Math.min(day, daysInMonth(year, month1Based)));
  return clamped;
}

export function toYmdString(year: number, month1Based: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month1Based).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function daysBetweenYmd(fromYmd: string, toYmd: string): number {
  const a = parseYmd(fromYmd);
  const b = parseYmd(toYmd);
  if (!a || !b) return Number.NaN;
  const msA = Date.UTC(a.year, a.month - 1, a.day);
  const msB = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((msB - msA) / 86_400_000);
}

export function formatShortDate(ymd: string, currentYear?: number): string {
  const p = parseYmd(ymd);
  if (!p) return ymd;
  const mon = MONTHS[p.month - 1] ?? String(p.month);
  if (currentYear !== undefined && p.year !== currentYear) {
    return `${mon} ${p.day}, ${p.year}`;
  }
  return `${mon} ${p.day}`;
}

export function resolveNextRenewalDate(acct: BillingAccount, todayYmd: string): ResolvedRenewal | null {
  if (acct.verified === false) return null;
  const today = parseYmd(todayYmd);
  if (!today) return null;

  const cycle: BillingCycle = acct.cycle === "annual" ? "annual" : "monthly";
  const canceled = acct.status === "canceled";

  if (acct.nextRenewalDate) {
    const parsed = parseYmd(acct.nextRenewalDate);
    if (!parsed) return null;
    const diff = daysBetweenYmd(todayYmd, acct.nextRenewalDate);
    if (diff >= 0) return { date: acct.nextRenewalDate, daysUntil: diff };
    if (canceled) return null;

    // Roll forward past nextRenewalDate
    const anchorDay = acct.renewalDay && acct.renewalDay >= 1 && acct.renewalDay <= 31 ? acct.renewalDay : parsed.day;
    let y = parsed.year;
    let m = parsed.month;
    for (let guard = 0; guard < 1200; guard++) {
      if (cycle === "annual") {
        y += 1;
      } else {
        m += 1;
        if (m > 12) {
          m = 1;
          y += 1;
        }
      }
      const cand = toYmdString(y, m, clampDay(y, m, anchorDay));
      const d = daysBetweenYmd(todayYmd, cand);
      if (d >= 0) return { date: cand, daysUntil: d };
    }
    return null;
  }
  if (canceled) return null;


  if (acct.renewalDay && acct.renewalDay >= 1 && acct.renewalDay <= 31) {
    if (cycle === "annual") {
      if (!acct.renewalMonth || acct.renewalMonth < 1 || acct.renewalMonth > 12) return null;
      let y = today.year;
      let cand = toYmdString(y, acct.renewalMonth, clampDay(y, acct.renewalMonth, acct.renewalDay));
      let d = daysBetweenYmd(todayYmd, cand);
      if (d < 0) {
        y += 1;
        cand = toYmdString(y, acct.renewalMonth, clampDay(y, acct.renewalMonth, acct.renewalDay));
        d = daysBetweenYmd(todayYmd, cand);
      }
      return { date: cand, daysUntil: d };
    }
    let y = today.year;
    let m = today.month;
    let cand = toYmdString(y, m, clampDay(y, m, acct.renewalDay));
    let d = daysBetweenYmd(todayYmd, cand);
    if (d < 0) {
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
      cand = toYmdString(y, m, clampDay(y, m, acct.renewalDay));
      d = daysBetweenYmd(todayYmd, cand);
    }
    return { date: cand, daysUntil: d };
  }

  return null;
}

export function loadBillingConfig(filePath = DEFAULT_BILLING_CONFIG_PATH): BillingConfig | null {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<BillingConfig> | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.accounts)) return null;
    const accounts = parsed.accounts.filter(
      (a): a is BillingAccount =>
        Boolean(a) &&
        typeof a === "object" &&
        typeof a.id === "string" &&
        typeof a.provider === "string" &&
        Array.isArray(a.match),
    );
    return {
      version: parsed.version,
      updatedAt: parsed.updatedAt,
      defaultRemindDaysBefore: Array.isArray(parsed.defaultRemindDaysBefore)
        ? parsed.defaultRemindDaysBefore.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0)
        : undefined,
      accounts,
    };
  } catch {
    return null;
  }
}

export function matchBillingAccount(
  config: BillingConfig | null | undefined,
  provider: string,
  candidates: readonly (string | undefined)[],
): BillingAccount | undefined {
  if (!config?.accounts.length) return undefined;
  const normProv = normalizeProvider(provider);
  const normCands = candidates
    .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
    .map((c) => c.trim().toLowerCase());
  if (!normCands.length) return undefined;

  return config.accounts.find((acct) => {
    if (normalizeProvider(acct.provider) !== normProv) return false;
    return acct.match.some((m) => normCands.includes(m.trim().toLowerCase()));
  });
}

export function formatBillingBadge(
  acct: BillingAccount,
  now = Date.now(),
  defaultRemindDays: readonly number[] = DEFAULT_REMIND_DAYS_BEFORE,
): string | null {
  if (acct.verified === false) return "🗓️ billing date unknown";
  const todayYmd = formatLocalYmd(now);
  const resolved = resolveNextRenewalDate(acct, todayYmd);
  if (!resolved) return null;

  const currentYear = new Date(now).getFullYear();
  const shortDate = formatShortDate(resolved.date, currentYear);
  const remindDays = acct.remindDaysBefore?.length ? acct.remindDaysBefore : defaultRemindDays;
  const maxRemind = remindDays.length ? Math.max(...remindDays) : 3;
  const canceled = acct.status === "canceled";
  const icon = resolved.daysUntil <= maxRemind ? "⏰" : canceled ? "⏳" : "🗓️";
  const verb = canceled ? "Expires" : "Renews";
  const daysText = resolved.daysUntil === 0 ? "today" : `${resolved.daysUntil}d`;
  return `${icon} ${verb} ${shortDate} (${daysText})`;
}

export function loadSentReminders(stateFile: string): Record<string, string> {
  try {
    const raw = readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveSentReminders(stateFile: string, sent: Record<string, string>): void {
  mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(sent, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, stateFile);
}

export function checkDueBillingReminders(
  config: BillingConfig | null | undefined,
  stateFile: string,
  now = Date.now(),
): BillingReminderHit[] {
  if (!config?.accounts.length) return [];
  const todayYmd = formatLocalYmd(now);
  const currentYear = new Date(now).getFullYear();
  const sent = loadSentReminders(stateFile);
  const defaultRemind = config.defaultRemindDaysBefore?.length ? config.defaultRemindDaysBefore : DEFAULT_REMIND_DAYS_BEFORE;
  const hits: BillingReminderHit[] = [];

  for (const acct of config.accounts) {
    if (acct.verified === false) continue;
    const resolved = resolveNextRenewalDate(acct, todayYmd);
    if (!resolved) continue;
    const remindDays = acct.remindDaysBefore?.length ? acct.remindDaysBefore : defaultRemind;
    if (!remindDays.includes(resolved.daysUntil)) continue;

    const key = `${acct.id}:${resolved.date}:${resolved.daysUntil}`;
    if (sent[key]) continue;

    const shortDate = formatShortDate(resolved.date, currentYear);
    const canceled = acct.status === "canceled";
    const verb = canceled ? "expires" : "renews";
    const daysText = resolved.daysUntil === 0 ? "today" : resolved.daysUntil === 1 ? "in 1 day" : `in ${resolved.daysUntil} days`;
    const esc = (s: string) => s.replace(/\s*[\r\n]+\s*/g, " ").replace(/[\\*_~`|]/g, "\\$&");
    const planName = esc(acct.plan || acct.provider);
    const label = esc(acct.label || acct.match[0] || acct.id);
    const costPart = acct.cost ? ` · ${esc(acct.cost)}` : "";
    const rawMsg = `⏰ **Plan ${canceled ? "expiration" : "renewal"} reminder** — **${planName}** (${label}) ${verb} on **${shortDate}** (${daysText})${costPart}.`;
    const message = rawMsg.length <= 2000 ? rawMsg : `${rawMsg.slice(0, 1999)}…`;
    hits.push({
      key,
      account: acct,
      renewalDate: resolved.date,
      daysUntil: resolved.daysUntil,
      message,
    });
  }

  return hits;
}

export function markBillingRemindersSent(stateFile: string, keys: readonly string[], now = Date.now()): void {
  if (!keys.length) return;
  const sent = loadSentReminders(stateFile);
  const iso = new Date(now).toISOString();
  for (const k of keys) sent[k] = iso;
  saveSentReminders(stateFile, sent);
}
