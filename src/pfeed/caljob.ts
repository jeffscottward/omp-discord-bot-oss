/**
 * Calendar step of the personal feed (card personal-email-feed, design v2). Rows are written only when due:
 * reminders 35–45 min before a timed event, invites once, the day plan on the first run at/after planHour.
 * Buckets come from a cached classification of the redacted title + organizer domain (owner rule: same
 * bucketing as mail). Card personal-feed-code-gaps (G1): the model never blocks a row. Due rows are written first with
 * the cached bucket or scheduling; their events then get a short model window (rows still `ready` are relabeled) before
 * the bot is woken; the rest of the run budget fills the cache for later runs.
 */
import type { ClassResult } from "./classify";
import { FeedError, type GwsCall } from "./gwsread";
import { redactMail } from "./mailredact";
import { bucket } from "./rules";
import type { FeedStore, Item } from "./store";

export interface CalEvent {
  id: string;
  /** Set on each instance of a recurring event (singleEvents=true): one invite card per series. */
  recurringEventId?: string;
  status?: string;
  summary?: string;
  updated?: string;
  htmlLink?: string;
  start?: { dateTime?: string; date?: string };
  organizer?: { email?: string };
  attendees?: { self?: boolean; responseStatus?: string }[];
}

export interface CalDeps {
  store: FeedStore;
  gws: (call: GwsCall, params: Record<string, unknown>) => Promise<unknown>;
  /** `timeoutMs`: the most time this call may take (the run budget sets it). */
  classify: (envelope: string, timeoutMs: number) => Promise<ClassResult>;
  flush: () => Promise<void>;
  log: (line: string) => void;
  cfg: { timeZone: string; planHour: number };
  now?: () => number;
}

export const REMIND_MIN = 35;
export const REMIND_MAX = 45;
export const WINDOW_DAYS = 30;
/** The cal step timeout is 120 s (systemd/personal-feed.steps): model calls stop after 90 s of the run. */
export const CAL_BUDGET_MS = 90_000;
/** Model window for the events behind this run's rows, before the bot is woken. */
export const CAL_DUE_BUDGET_MS = 30_000;
export const CAL_CALL_MAX_MS = 30_000;
export const CAL_CALL_MIN_MS = 5_000;

/** Local date parts in the configured zone. */
export function localParts(ms: number, timeZone: string): { day: string; hour: number; label: string } {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), label: `${p.year}-${p.month}-${p.day}` };
}

export function timeLabel(ms: number, timeZone: string, withDay = false): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false, ...(withDay ? { weekday: "short", month: "short", day: "numeric" } : {}) }).format(new Date(ms));
}

function isDeclined(e: CalEvent): boolean {
  return !!e.attendees?.some((a) => a.self && a.responseStatus === "declined");
}

function needsAnswer(e: CalEvent): boolean {
  return !!e.attendees?.some((a) => a.self && a.responseStatus === "needsAction");
}

/** Cached bucket of an event, or null when the event was never classified at its current `updated` value. */
function cachedBucket(e: CalEvent, store: FeedStore): string | null {
  const cached = store.meta(`evb:${e.id}`);
  return cached && cached.startsWith(`${e.updated ?? ""}|`) ? cached.split("|")[1]! : null;
}

/**
 * Classify one event and cache its bucket. A rejected answer is cached as scheduling (no retry every run); a timeout or
 * usage limit is not cached, so a later run tries again. Returns the failure kind, or null on success.
 */
async function classifyEvent(e: CalEvent, deps: CalDeps, timeoutMs: number): Promise<string | null> {
  const domain = (e.organizer?.email ?? "").split("@")[1] ?? "";
  const env = redactMail(`Event: ${e.summary ?? "(no title)"}\nOrganizer domain: ${domain}`).text;
  try {
    const r = await deps.classify(env, timeoutMs);
    deps.store.setMeta(`evb:${e.id}`, `${e.updated ?? ""}|${r.bucket === "noise" ? "other" : r.bucket}`);
    return null;
  } catch (err) {
    const kind = err instanceof FeedError ? err.kind : "classify";
    if (err instanceof FeedError && err.rejected) deps.store.setMeta(`evb:${e.id}`, `${e.updated ?? ""}|scheduling`);
    return kind;
  }
}

export async function runCal(deps: CalDeps): Promise<{ events: number; ready: number }> {
  const clock = deps.now ?? Date.now;
  const now = clock();
  const deadline = now + CAL_BUDGET_MS;
  const { store, cfg } = deps;
  const r = (await deps.gws("events.list", {
    calendarId: "primary",
    timeMin: new Date(now).toISOString(),
    timeMax: new Date(now + WINDOW_DAYS * 86_400_000).toISOString(),
    singleEvents: true,
    orderBy: "startTime",
    maxResults: 250,
  })) as { items?: CalEvent[] };
  const events = (r.items ?? []).filter((e) => e.status !== "cancelled" && !isDeclined(e));
  let ready = 0;
  const here = localParts(now, cfg.timeZone);
  const title = (e: CalEvent) => redactMail(e.summary ?? "(no title)").text.slice(0, 200);
  const bucketOf = (e: CalEvent) => cachedBucket(e, store) ?? "scheduling";
  // Rows written in this run, with their event, so a later classification can update a row that is still ready.
  const due: { e: CalEvent; row: Partial<Item> & Pick<Item, "key" | "kind" | "state"> }[] = [];

  for (const e of events) {
    const startMs = e.start?.dateTime ? Date.parse(e.start.dateTime) : NaN;
    const ikey = `i:${e.recurringEventId ?? e.id}`;
    if (needsAnswer(e) && !store.get(ikey)) {
      const row = { key: ikey, kind: "invite" as const, state: "ready" as const, event_id: e.id, bucket: bucketOf(e), summary: title(e), link: e.htmlLink ?? null, starts_at: Number.isFinite(startMs) ? startMs : null };
      store.upsert(row, now);
      due.push({ e, row });
      ready++;
    }
    if (!Number.isFinite(startMs)) continue; // all-day event: plan only via date, no reminder
    const mins = (startMs - now) / 60_000;
    const rkey = `r:${e.id}:${e.start!.dateTime}`;
    if (mins >= REMIND_MIN && mins <= REMIND_MAX && !store.get(rkey)) {
      const row = { key: rkey, kind: "reminder" as const, state: "ready" as const, event_id: e.id, bucket: bucketOf(e), summary: title(e), link: e.htmlLink ?? null, starts_at: startMs };
      store.upsert(row, now);
      due.push({ e, row });
      ready++;
    }
  }

  const today = events.filter((e) => {
    const s = e.start?.dateTime ? Date.parse(e.start.dateTime) : NaN;
    return Number.isFinite(s) && localParts(s, cfg.timeZone).day === here.day;
  });
  const planLines = () =>
    today.map((e) => {
      const bk = bucket(bucketOf(e));
      return `${timeLabel(Date.parse(e.start!.dateTime!), cfg.timeZone)} ${bk.emoji} ${bk.label} · ${title(e)}`;
    }).join("\n");
  const planKey = `p:${here.day}`;
  let plan: string | null = null;
  if (here.hour >= cfg.planHour && store.meta("plan_day") !== here.day) {
    plan = planLines();
    store.upsert({ key: planKey, kind: "plan", state: "ready", summary: plan, date: here.day }, now);
    store.setMeta("plan_day", here.day);
    ready++;
  }

  // Classify uncached events in list order until `until`; a usage limit stops all model calls of this run.
  let classified = 0;
  let stop = "";
  const classifyList = async (list: CalEvent[], until: number) => {
    for (const e of list) {
      if (stop === "limit") return;
      if (cachedBucket(e, store) !== null) continue;
      const left = Math.min(until, deadline) - clock();
      if (left < CAL_CALL_MIN_MS) {
        stop = "budget";
        return;
      }
      const fail = await classifyEvent(e, deps, Math.min(CAL_CALL_MAX_MS, left));
      if (fail === null) classified++;
      if (fail === "limit") stop = "limit";
    }
  };

  // Phase 2: the events behind this run's rows get a short model window (CAL_DUE_BUDGET_MS). The rows are already in
  // the store, so a killed step still posts them (the bot polls every minute); a row the bot claimed keeps its bucket.
  const dueEvents = [...new Set([...due.map((d) => d.e), ...(plan === null ? [] : today)])];
  await classifyList(dueEvents, clock() + CAL_DUE_BUDGET_MS);
  let relabeled = 0;
  for (const { e, row } of due) {
    const b = bucketOf(e);
    if (b !== row.bucket && store.relabel(row.key, { bucket: b }, clock())) relabeled++;
  }
  const newPlan = plan === null ? null : planLines();
  if (newPlan !== null && newPlan !== plan && store.relabel(planKey, { summary: newPlan }, clock())) relabeled++;
  if (ready) await deps.flush();

  // Phase 3: fill the cache for later runs (today's events, then the rest in start order) until the run budget ends.
  if (stop === "budget") stop = "";
  const rest = [...new Set([...today, ...events])].filter((e) => !dueEvents.includes(e));
  await classifyList(rest, deadline);
  const unclassified = events.filter((e) => cachedBucket(e, store) === null).length;
  deps.log(`cal: ${events.length} events, ${ready} rows ready, ${classified} classified, ${relabeled} relabeled${stop ? `, model stopped (${stop}), ${unclassified} unclassified` : ""}`);
  return { events: events.length, ready };
}
