/**
 * Status emoji + short reason for queued cards in the Master Queue, arming-shield detection,
 * and shared future-date / time-gate parsing across Master Queue and Blockers views
 * (cards master-queue-status-emojis, master-queue-calendar-emoji).
 */
// Keep in sync with VERTEX_STACKS in src/models.ts and scripts/fm-spawn (avoid importing effect via models.ts).
const VERTEX_STACKS = new Set(["vertex", "vertex-ui"]);

import { stripMetaClauseForNonVertex, vertexGateHit } from "../ask/vertex-gate.ts";

export type QueueCardLike = {
  id: string;
  t?: string;
  s?: string;
  n?: string;
  job?: string | string[];
  stack?: string;
  area?: string;
  risk?: string;
  action?: string;
  until?: string;
  window?: string;
  owner?: unknown;
  blockedBy?: string | string[];
};

export type QueueStatus = {
  icon: string;
  label: string;
  arming?: boolean;
};

export type FutureDateGate = {
  ms: number;
  dateOnly: boolean;
  sameDayEt: boolean;
  /** Short calendar date label: "Dec 9" or "May 19, 2027". */
  shortDate: string;
  /** Compact top-line calendar date label: "Dec 9" or "May 19 '27". */
  compactDate: string;
  /** Time-of-day label in ET when sameDayEt && !dateOnly (e.g. "16:00 ET"). */
  timeEt?: string;
  /** Chip/status label: same-day ET timestamp -> "16:00 ET", else shortDate ("Dec 9" / "May 19, 2027"). */
  chipLabel: string;
};

export type FutureDateOpts = {
  /** Active blocked receipt `until` ISO field (used only when card.until is unset). */
  receiptUntil?: string;
  /** Active blocked receipt summary (checked for future-date prose when card.until is unset). */
  receiptSummary?: string;
  /** Autogrind skip reason (checked for `waits until <date>`). */
  skipReason?: string;
};

type ParsedDate = { ms: number; dateOnly: boolean; y?: number; m?: number; d?: number };

const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const MONTH_INDEX: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};
const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[ \t]*(Z|UTC|GMT|ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|[+-]\d{2}:?\d{2}))?$/i;
const WAITS_UNTIL_REASON =
  /^waits until (\d{4}-\d{2}-\d{2}(?:[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[ \t]*(?:Z|UTC|GMT|ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|[+-]\d{2}:?\d{2}))?)?)(?!(?:\.\w|:\d|[\w-]))/i;
const DATE_IN_CARD_REASON = /\(date in (?:the )?card\)/i;
const BRACKET_WAITS_UNTIL = /\[waits until ([^\]]+)\]/gi;
const URL_RE = /https?:\/\/\S+/gi;
const PROSE_DATE_GATE =
  /(?:\b(waits?[ \t]+until|waiting[ \t]+until|not[ \t]+before|after|(?<!\b(?:valid|good|active)[ \t]+)until|from|once|starting|earliest|(?<!\bexpir(?:e|es|ed|ing|y|ation)[ \t]+)(?<!\bmatur(?:e|es|ed|ing|ity|ities)[ \t]+)on|(?:do[ \t]+not|don['’]t|never)[ \t]+(?:start|run|begin)(?:[ \t]+(?:it|this|by[ \t]+hand|manually))*[ \t]+before)[ \t]+(?:the[ \t]+)?|\b(post)-)(?:(\d{4})-(\d{2})-(\d{2})|(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?=[ \t]+\d)[ \t]+(\d{1,2})(?:st|nd|rd|th)?(?:,?[ \t]+(\d{4}))?)(?:(?:[T \t]+(?:at[ \t]+)?)(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:[ \t]*(a\.?m\.?|p\.?m\.?))?(?:[ \t]*(ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|UTC|GMT|Z|[+-]\d{2}:?\d{2}))?)?(?!(?:\.\w|:\d|[\w-]))/gi;
const FORWARD_ONLY_TRIGGER = /^(?:waits?[ \t]+until|waiting[ \t]+until|not[ \t]+before|after|until|once|starting|earliest|(?:do[ \t]+not|don['’]t|never)[ \t]+)/i;

const ZONE_FMTS = new Map<string, Intl.DateTimeFormat>();
function zoneFmt(timeZone: string): Intl.DateTimeFormat {
  let fmt = ZONE_FMTS.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    ZONE_FMTS.set(timeZone, fmt);
  }
  return fmt;
}

function etParts(ms: number): { y: number; m: number; d: number; date: string; hour: number; minute: number } {
  const map: Record<string, number> = {};
  for (const p of zoneFmt("America/New_York").formatToParts(new Date(ms))) {
    if (p.type !== "literal") map[p.type] = Number(p.value);
  }
  const y = map.year ?? 1970;
  const m = map.month ?? 1;
  const d = map.day ?? 1;
  const hour = (map.hour ?? 0) % 24;
  const minute = map.minute ?? 0;
  return {
    y,
    m,
    d,
    date: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    hour,
    minute,
  };
}

function validYmd(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function ianaWallToUtcMs(timeZone: string, y: number, m: number, d: number, hh: number, mm: number, ss: number): number {
  const guess = Date.UTC(y, m - 1, d, hh, mm, ss);
  const fmt = zoneFmt(timeZone);
  const wallOf = (ms: number): number => {
    const map: Record<string, number> = {};
    for (const p of fmt.formatToParts(new Date(ms))) {
      if (p.type !== "literal") map[p.type] = Number(p.value);
    }
    return Date.UTC(
      map.year ?? 1970,
      (map.month ?? 1) - 1,
      map.day ?? 1,
      (map.hour ?? 0) % 24,
      map.minute ?? 0,
      map.second ?? 0,
    );
  };
  const off1 = wallOf(guess) - guess;
  const est1 = guess - off1;
  const off2 = wallOf(est1) - est1;
  const res = guess - off2;
  // Clamp nonexistent spring-forward DST wall times forward to the post-transition hour instead of stepping backward.
  return wallOf(res) < guess ? est1 : res;
}

function wallWithTzToMs(
  y: number,
  m: number,
  d: number,
  hh: number,
  mm: number,
  ss: number,
  tz: string | undefined,
  defaultTz: "local" | "America/New_York",
): number | null {
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  if (!tz) {
    if (defaultTz === "America/New_York") return ianaWallToUtcMs("America/New_York", y, m, d, hh, mm, ss);
    const pad = (n: number) => String(n).padStart(2, "0");
    const ts = Date.parse(`${y}-${pad(m)}-${pad(d)}T${pad(hh)}:${pad(mm)}:${pad(ss)}`);
    return Number.isFinite(ts) ? ts : null;
  }
  const u = tz.toUpperCase();
  if (u === "Z" || u === "UTC" || u === "GMT") return Date.UTC(y, m - 1, d, hh, mm, ss);
  const fixed: Record<string, number> = { EST: -5, EDT: -4, CST: -6, CDT: -5, PST: -8, PDT: -7 };
  if (u in fixed) return Date.UTC(y, m - 1, d, hh, mm, ss) - fixed[u]! * 3_600_000;
  const iana: Record<string, string> = { ET: "America/New_York", CT: "America/Chicago", PT: "America/Los_Angeles" };
  if (u in iana) return ianaWallToUtcMs(iana[u]!, y, m, d, hh, mm, ss);
  const om = /^([+-])(\d{2}):?(\d{2})$/.exec(u);
  if (om) {
    const sign = om[1] === "+" ? 1 : -1;
    const oh = Number(om[2]);
    const omin = Number(om[3]);
    if (oh > 23 || omin > 59) return null;
    return Date.UTC(y, m - 1, d, hh, mm, ss) - sign * (oh * 60 + omin) * 60_000;
  }
  return null;
}

/**
 * Strict ISO date (`YYYY-MM-DD`, midnight UTC by default or ET midnight when `dateOnlyTz === "America/New_York"`)
 * or ISO date-time parser matching scripts/fm_gates.py.
 */
export function parseIsoUntil(raw: string, dateOnlyTz: "UTC" | "America/New_York" = "UTC"): ParsedDate | null {
  const s = raw.trim();
  if (!s) return null;
  const dm = ISO_DATE_ONLY.exec(s);
  if (dm) {
    const y = Number(dm[1]);
    const m = Number(dm[2]);
    const d = Number(dm[3]);
    if (!validYmd(y, m, d)) return null;
    const ms = dateOnlyTz === "America/New_York" ? ianaWallToUtcMs("America/New_York", y, m, d, 0, 0, 0) : Date.UTC(y, m - 1, d);
    return { ms, dateOnly: true, y, m, d };
  }
  const dtm = ISO_DATETIME.exec(s);
  if (!dtm) return null;
  const y = Number(dtm[1]);
  const m = Number(dtm[2]);
  const d = Number(dtm[3]);
  if (!validYmd(y, m, d)) return null;
  const ms = wallWithTzToMs(y, m, d, Number(dtm[4]), Number(dtm[5]), Number(dtm[6] ?? 0), dtm[7], "local");
  if (ms === null || !Number.isFinite(ms)) return null;
  return { ms, dateOnly: false };
}

function buildGate(p: ParsedDate, now: number): FutureDateGate {
  const nowEt = etParts(now);
  if (p.dateOnly && p.y !== undefined && p.m !== undefined && p.d !== undefined) {
    const mon = MONTH_SHORT[p.m - 1] ?? String(p.m);
    const sameYear = p.y === nowEt.y;
    const shortDate = sameYear ? `${mon} ${p.d}` : `${mon} ${p.d}, ${p.y}`;
    const compactDate = sameYear ? `${mon} ${p.d}` : `${mon} ${p.d} '${String(p.y).slice(-2)}`;
    return { ms: p.ms, dateOnly: true, sameDayEt: false, shortDate, compactDate, chipLabel: shortDate };
  }
  const dt = etParts(p.ms);
  const mon = MONTH_SHORT[dt.m - 1] ?? String(dt.m);
  const sameYear = dt.y === nowEt.y;
  const shortDate = sameYear ? `${mon} ${dt.d}` : `${mon} ${dt.d}, ${dt.y}`;
  const compactDate = sameYear ? `${mon} ${dt.d}` : `${mon} ${dt.d} '${String(dt.y).slice(-2)}`;
  const sameDayEt = dt.date === nowEt.date;
  const timeEt = sameDayEt ? `${String(dt.hour).padStart(2, "0")}:${String(dt.minute).padStart(2, "0")} ET` : undefined;
  return {
    ms: p.ms,
    dateOnly: false,
    sameDayEt,
    shortDate,
    compactDate,
    ...(timeEt ? { timeEt } : {}),
    chipLabel: timeEt ?? shortDate,
  };
}

/** Extract the latest strictly-future date/timestamp from `[waits until ...]` tags or prose date-gate holds in one field. */
function extractFutureDateFromText(text: string, now: number): ParsedDate | null {
  if (!text) return null;
  let best: ParsedDate | null = null;
  const consider = (p: ParsedDate | null) => {
    if (p && p.ms > now && (!best || p.ms > best.ms)) best = p;
  };

  // Pass 1: structured `[waits until <ISO>( (<window> window))?]` tags written by fm-autoclear
  BRACKET_WAITS_UNTIL.lastIndex = 0;
  for (let m = BRACKET_WAITS_UNTIL.exec(text); m !== null; m = BRACKET_WAITS_UNTIL.exec(text)) {
    const inner = m[1]!.replace(/\s*\([^)]*window\)\s*$/i, "").trim();
    consider(parseIsoUntil(inner, "UTC"));
  }
  if (best) return best;

  // Pass 2: prose future-date holds (aligned with scripts/fm-autogrind DATE_GATE: ET date-only midnight)
  const cleaned = text.replace(URL_RE, " ");
  const nowEt = etParts(now);
  PROSE_DATE_GATE.lastIndex = 0;
  for (let m = PROSE_DATE_GATE.exec(cleaned); m !== null; m = PROSE_DATE_GATE.exec(cleaned)) {
    const trigger = m[1] ?? m[2] ?? "";
    let y: number;
    let mon: number;
    let d: number;
    if (m[3]) {
      y = Number(m[3]);
      mon = Number(m[4]);
      d = Number(m[5]);
    } else {
      const mKey = (m[6] ?? "").toLowerCase().slice(0, 3);
      mon = MONTH_INDEX[mKey] ?? 0;
      d = Number(m[7]);
      const explicitYear = m[8] ? Number(m[8]) : undefined;
      y = explicitYear ?? nowEt.y;
      // Only roll year forward for unambiguous forward-looking triggers ("after Jan 5" in Nov/Dec),
      // never for historical prepositions like "from Jan 5" or "on Feb 10".
      if (!explicitYear && mon <= 3 && nowEt.m >= 10 && FORWARD_ONLY_TRIGGER.test(trigger)) y = nowEt.y + 1;
    }
    if (!validYmd(y, mon, d)) continue;
    let parsedTimeMs: number | null = null;
    if (m[9] !== undefined) {
      const tail = cleaned.slice(m.index + m[0].length);
      if (!m[13] && (/^(?:[A-Za-z]|[+-]\d)/.test(tail) || /^[ \t]*(?:ET|EST|EDT|CT|CST|CDT|PT|PST|PDT|UTC|GMT|Z)-/i.test(tail))) continue;
      let hh = Number(m[9]);
      const mm = Number(m[10]);
      const ss = Number(m[11] ?? 0);
      const ampm = (m[12] ?? "").replace(/\./g, "").toLowerCase();
      if (!ampm || (hh >= 1 && hh <= 12)) {
        if (ampm) hh = ampm === "am" ? (hh === 12 ? 0 : hh) : (hh === 12 ? 12 : hh + 12);
        parsedTimeMs = wallWithTzToMs(y, mon, d, hh, mm, ss, m[13], "America/New_York");
      }
    }
    if (parsedTimeMs !== null) {
      consider({ ms: parsedTimeMs, dateOnly: false });
    } else {
      // Align with scripts/fm-autogrind date_gate: prose date-only holds wait until ET midnight.
      consider({ ms: ianaWallToUtcMs("America/New_York", y, mon, d, 0, 0, 0), dateOnly: true, y, m: mon, d });
    }
  }
  return best;
}

/**
 * Resolve an active (strictly future) date/time gate for a card across `card.until`, an active blocked receipt's
 * `until`, autogrind's `waits until <date>` skip reason, `[waits until ...]` tags in `card.n`, and future-date
 * holds in `card.n` / `card.t` / `receiptSummary` (card master-queue-calendar-emoji).
 */
export function cardFutureDateGate(c: QueueCardLike, now: number, opts?: FutureDateOpts): FutureDateGate | undefined {
  // Explicit card.until is authoritative (valid or invalid): never let a stale receipt or prose override it.
  const rawUntil = String(c.until ?? "").trim();
  if (rawUntil) {
    const parsed = parseIsoUntil(rawUntil, "UTC");
    return parsed && parsed.ms > now ? buildGate(parsed, now) : undefined;
  }

  // Active blocked receipt `until` fallback when card.until is unset.
  const rawRecUntil = String(opts?.receiptUntil ?? "").trim();
  if (rawRecUntil) {
    const parsed = parseIsoUntil(rawRecUntil, "UTC");
    return parsed && parsed.ms > now ? buildGate(parsed, now) : undefined;
  }

  const reason = String(opts?.skipReason ?? "").trim();
  const reasonMatch = WAITS_UNTIL_REASON.exec(reason);
  if (reasonMatch) {
    const tz = DATE_IN_CARD_REASON.test(reason) ? "America/New_York" : "UTC";
    const p = parseIsoUntil(reasonMatch[1]!, tz);
    if (p) return p.ms > now ? buildGate(p, now) : undefined;
  }

  // Scan each text field separately so tokens never bridge across field boundaries.
  let best: ParsedDate | null = null;
  for (const field of [c.n ?? "", c.t ?? "", opts?.receiptSummary ?? ""]) {
    if (!field) continue;
    const hit = extractFutureDateFromText(field, now);
    if (hit && (!best || hit.ms > best.ms)) best = hit;
  }
  return best ? buildGate(best, now) : undefined;
}

/**
 * True when `card.until` or a `[waits until ...]` tag in `card.n` names a strictly future timestamp
 * (aligned with Dashboard `hasFutureUntil` for promoting receipt-less `partial` cards to Blocked).
 */
export function hasExplicitFutureUntil(c: Pick<QueueCardLike, "until" | "n">, now: number): boolean {
  const rawUntil = String(c.until ?? "").trim();
  if (rawUntil) {
    const parsed = parseIsoUntil(rawUntil, "UTC");
    return Boolean(parsed && parsed.ms > now);
  }
  const n = String(c.n ?? "");
  BRACKET_WAITS_UNTIL.lastIndex = 0;
  for (let m = BRACKET_WAITS_UNTIL.exec(n); m !== null; m = BRACKET_WAITS_UNTIL.exec(n)) {
    const inner = m[1]!.replace(/\s*\([^)]*window\)\s*$/i, "").trim();
    const parsed = parseIsoUntil(inner, "UTC");
    if (parsed && parsed.ms > now) return true;
  }
  return false;
}

/** True when a card or its autogrind skip reason involves trading arming. */
export function isArmingCard(c?: QueueCardLike, skipReason?: string): boolean {
  const r = String(skipReason ?? "");
  if (/\btrading orders\/arming\b|\barming\b/i.test(r)) return true;
  if (!c) return false;
  const risk = String(c.risk ?? "").trim().toLowerCase();
  if (risk === "arming" || risk === "orders" || risk === "risk-settings") return true;
  const stack = String(c.stack ?? "").trim().toLowerCase();
  const areaRoot = String(c.area ?? "").trim().toLowerCase().split(":", 1)[0]!.trim();
  const isTradingStack = stack === "trading" || (!VERTEX_STACKS.has(stack) && areaRoot === "trading");
  const isVertex = !isTradingStack && (VERTEX_STACKS.has(stack) || VERTEX_STACKS.has(areaRoot));
  // Exclude card ID slug from prose fallback when a title/action/note is present (matching fm-autogrind).
  const prose = [c.t ?? "", c.action ?? "", c.n ?? ""].filter(Boolean).join("\n") || String(c.id ?? "");
  if (isTradingStack) {
    return /\b(?:re-?|un-?|dis)?arm(?:s|ed|ing)?\b/i.test(prose);
  }
  if (isVertex) {
    return vertexGateHit(prose) !== null;
  }
  // Non-trading, non-Vertex cards mentioning Vertex (e.g., meta-dev/infra): strip only bounded meta-clause prefixes.
  if (/\bvertex\b/i.test(prose)) {
    return vertexGateHit(stripMetaClauseForNonVertex(prose)) !== null;
  }
  if (risk === "code" || risk === "research") return false;
  const tradingCtx = /\b(trading|orders?)\b/i.test(prose);
  return tradingCtx && /\b(?:re-?|un-?|dis)?arm(?:s|ed|ing)?\b/i.test(prose);
}

/**
 * Classify why a queued card is waiting in the Master Queue.
 * Legend (owner 2026-12-01, card master-queue-status-emojis; extended card master-queue-calendar-emoji):
 * - 📅 <date>  Future time gate (`until`, `[waits until ...]`, or future-date hold in note/title)
 * - ✅📅        Elapsed time gate (ready)
 * - ⛔📅        Blocked by another card AND held by a future date
 * - 🧊         Cooldown
 * - 🛣️         Waiting on a free slot
 * - 🙏👷‍♂️      Needs FIRSTMATE to start (read-only host path)
 * - 🙏👑       Owner / manual errand
 * - 🙏🔐       Needs secrets or sign-in
 * - 🙏🚀       Needs deploy release
 * - 🙏🛡️       Needs arming (shield appended after 🙏)
 * - 🅿️         Parked
 * - ⛔         Blocked by another card
 * - 🔄         Reconciling job (transient until tracker moves it to Running or clears stale job)
 */
export function queueStatus(
  c: QueueCardLike,
  skipReason: string | undefined,
  now: number,
  opts?: { jobStale?: boolean },
): QueueStatus {
  const reason = String(skipReason ?? "").trim();
  const arming = isArmingCard(c, reason);
  const futureGate = cardFutureDateGate(c, now, { skipReason: reason });

  if (/already (?:has a job|running)/i.test(reason)) {
    const hasJob = Array.isArray(c.job)
      ? c.job.some((x) => String(x ?? "").trim() !== "")
      : Boolean(String(c.job ?? "").trim());
    // Card fix-queued-already-running-limbo: never render "⚙️ already running" inside ⏳ Queued.
    // If the pane is confirmed stale or the job field is absent/cleared (kit/bin/fm pops `job`), fall through to
    // the real queue status; otherwise show a neutral transient label until fm-autoclear converges the card state.
    if (!opts?.jobStale && hasJob) {
      return { icon: "🔄", label: "reconciling job" };
    }
  }
  if (/^blocked by /i.test(reason)) {
    const short = reason.length > 48 ? `${reason.slice(0, 47).trimEnd()}…` : reason;
    return { icon: futureGate ? "⛔📅" : "⛔", label: short };
  }
  if (/cooldown|post-receipt/i.test(reason)) {
    return { icon: "🧊", label: "cooldown" };
  }
  if (/free slot|at capacity|stack cap|no free .*slot/i.test(reason)) {
    return { icon: "🛣️", label: "waiting on free slot" };
  }
  if (/read-only host path|FIRSTMATE starts/i.test(reason)) {
    return { icon: "🙏👷‍♂️", label: "needs FIRSTMATE (read-only path)" };
  }
  if (/secrets|sign-in|sign in|credentials/i.test(reason) || String(c.risk ?? "").toLowerCase() === "secrets") {
    return { icon: "🙏🔐", label: "needs secrets or sign-in" };
  }
  if (arming) {
    return { icon: "🙏🛡️", label: "needs arming", arming: true };
  }
  if (/service deploy|trading engine deploy|deploy release|needs deploy/i.test(reason)) {
    return { icon: "🙏🚀", label: "needs deploy release" };
  }
  if (/owner-manual|owner's own errand|owner task|owner field|manual errand/i.test(reason) || Boolean(c.owner)) {
    return { icon: "🙏👑", label: "owner / manual errand" };
  }
  // Active future-date / time-gate holds outrank generic "parked" so long-horizon backlog/parked cards show 📅.
  if (futureGate) {
    return { icon: "📅", label: futureGate.chipLabel };
  }
  if (/parked|KB builds|Crown \(disabled\)/i.test(reason)) {
    return { icon: "🅿️", label: /KB builds/i.test(reason) ? "parked (KB build)" : "parked" };
  }

  // Elapsed explicit time gates: card.until or autogrind "waits until <past>" / "time gate passed"
  const rawUntil = String(c.until ?? "").trim();
  if (rawUntil) {
    const parsed = parseIsoUntil(rawUntil, "UTC");
    if (parsed && parsed.ms <= now) {
      return { icon: "✅📅", label: "elapsed time gate (ready)" };
    }
  }
  const untilMatch = WAITS_UNTIL_REASON.exec(reason);
  if (untilMatch) {
    const tz = DATE_IN_CARD_REASON.test(reason) ? "America/New_York" : "UTC";
    const parsed = parseIsoUntil(untilMatch[1]!, tz);
    if (parsed && parsed.ms <= now) {
      return { icon: "✅📅", label: "elapsed time gate (ready)" };
    }
  }
  if (/time gate (?:passed|elapsed|cleared)|past.*gate/i.test(reason)) {
    return { icon: "✅📅", label: "elapsed time gate (ready)" };
  }
  if (/^waits until\b|waits for elapsed time|time\/boot gate|time gate/i.test(reason)) {
    return { icon: "📅", label: "time gate" };
  }

  if (c.s === "backlog") {
    return { icon: "🅿️", label: "parked" };
  }
  return { icon: "⏳", label: "queued" };
}
