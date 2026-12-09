// Live run feed (card agenttrail-run-feed, owner 2026-11-08 "Build it now"): workers POST agenttrail-style tool events
// (SessionStart / PreToolUse / PostToolUse{files_written} / Stop, plus Boat/worker telemetry events ModelChange /
// ThinkingChange / SubagentUpdate / Note / Git) to the bot's /hook; the bot keeps one small record per card in
// <FM_DIR>/runfeed.json, and the dashboard live board + Stack Sub-Queue + Inspect show current tool, model, steps,
// and files written.
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const HOOK_EVENTS = [
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "ModelChange",
  "ThinkingChange",
  "SubagentUpdate",
  "Note",
  "Git",
] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

export interface HookSubagent {
  name: string;
  model?: string;
  done: boolean;
  lastTool?: string;
  running?: boolean;
  calls: number;
  lastWrite: number;
}

export interface HookEvent {
  event: HookEventName;
  card?: string;
  pane?: string;
  session?: string;
  tool?: string;
  intent?: string;
  call_id?: string;
  files_written?: string[];
  cwd?: string;
  host?: string;
  sandbox?: string;
  model?: string;
  thinking?: string;
  task?: string;
  text?: string;
  label?: string;
  reason?: string;
  subagents?: HookSubagent[];
  ts?: number;
}

export interface FeedStep {
  ts: number;
  label: string;
}

export interface FeedEntry {
  event: HookEventName;
  tool: string | null;
  files: string[];
  session: string | null;
  started: number;
  ts: number;
  tools: number;
  pane?: string | null;
  host?: string | null;
  sandbox?: string | null;
  model?: string | null;
  thinking?: string | null;
  task?: string | null;
  intent?: string | null;
  lastTool?: string | null;
  lastToolDone?: boolean;
  lastToolTs?: number | null;
  recentSteps?: FeedStep[];
  subagents?: HookSubagent[];
}

export interface Feed {
  updated: number;
  cards: Record<string, FeedEntry>;
}

export const MAX_FILES = 8;
export const MAX_STEPS = 8;
export const MAX_SUBAGENTS = 8;
export const MAX_CARDS = 200;
const s = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function parseSubagents(raw: unknown): HookSubagent[] | { error: string } | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return { error: "subagents must be a list" };
  const out: HookSubagent[] = [];
  for (const item of raw.slice(0, MAX_SUBAGENTS)) {
    if (!item || typeof item !== "object") return { error: "subagents entries must be objects" };
    const o = item as Record<string, unknown>;
    const name = s(o.name, 60);
    if (!name) return { error: "subagent name is required" };
    const model = s(o.model, 100);
    const lastTool = s(o.lastTool ?? o.last_tool, 40);
    out.push({
      name,
      ...(model ? { model } : {}),
      done: Boolean(o.done),
      ...(lastTool ? { lastTool } : {}),
      ...(typeof o.running === "boolean" ? { running: o.running } : {}),
      calls: Math.max(0, Math.floor(Number(o.calls) || 0)),
      lastWrite: Number.isFinite(Number(o.lastWrite ?? o.last_write)) ? Number(o.lastWrite ?? o.last_write) : Date.now(),
    });
  }
  return out;
}

export function parseHookEvent(b: unknown): HookEvent | { error: string } {
  if (!b || typeof b !== "object") return { error: "body must be a JSON object" };
  const o = b as Record<string, unknown>;
  const event = (o.event ?? o.hook_event_name) as string; // agenttrail / Claude-hook name accepted too
  if (!HOOK_EVENTS.includes(event as HookEventName)) return { error: `event must be one of ${HOOK_EVENTS.join(", ")}` };
  const card = s(o.card, 80), pane = s(o.pane, 40);
  if (card ? !/^[\w.-]+$/.test(card) : !pane) return { error: "card (FIRSTMATE card id) or pane (herdr pane id) is required" };
  const fw = o.files_written;
  if (fw !== undefined && (!Array.isArray(fw) || fw.some((f) => typeof f !== "string"))) return { error: "files_written must be a list of paths" };
  const rawSandbox = s(o.sandbox ?? o.sandbox_id, 80);
  if (rawSandbox !== undefined && (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(rawSandbox) || rawSandbox.includes(".."))) {
    return { error: "invalid sandbox id" };
  }
  const subagents = parseSubagents(o.subagents);
  if (subagents && "error" in subagents) return subagents;
  const rawTs = o.ts;
  const ts = typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs > 0 ? Math.floor(rawTs) : undefined;
  return {
    event: event as HookEventName,
    card,
    pane,
    session: s(o.session ?? o.session_id, 120),
    tool: s(o.tool ?? o.tool_name, 80),
    intent: s(o.intent, 120),
    call_id: s(o.call_id ?? o.callId, 80),
    files_written: (fw as string[] | undefined)?.map((f) => f.slice(0, 300)),
    cwd: s(o.cwd, 300),
    host: s(o.host, 40),
    sandbox: rawSandbox,
    model: s(o.model, 120),
    thinking: s(o.thinking ?? o.reasoning, 40),
    task: s(o.task, 200),
    text: s(o.text, 200),
    label: s(o.label, 160),
    reason: s(o.reason, 80),
    ...(subagents !== undefined ? { subagents } : {}),
    ...(ts !== undefined ? { ts } : {}),
  };
}

/** Pure: the feed after one event. PreToolUse sets the current tool; PostToolUse adds files and clears the tool. */
export function applyHook(feed: Feed, e: HookEvent & { card: string }, now = Date.now()): Feed {
  const ts = e.ts ?? now;
  const prev = Object.hasOwn(feed.cards, e.card) ? feed.cards[e.card] : undefined;
  // Finding #5: ignore late out-of-order telemetry arriving after Stop for the same sandbox.
  if (prev && prev.event === "Stop" && e.event !== "SessionStart" && e.sandbox && prev.sandbox && e.sandbox === prev.sandbox) {
    return feed;
  }
  const fresh = e.event === "SessionStart" || !prev;
  const base: FeedEntry = fresh
    ? {
        event: e.event,
        tool: null,
        files: [],
        session: e.session ?? null,
        started: ts,
        ts,
        tools: 0,
        pane: e.pane ?? prev?.pane ?? null,
        host: e.host ?? prev?.host ?? null,
        sandbox: e.sandbox ?? prev?.sandbox ?? null,
        model: e.model ?? prev?.model ?? null,
        thinking: e.thinking ?? prev?.thinking ?? null,
        task: e.task ?? null,
        intent: null,
        lastTool: null,
        lastToolDone: false,
        lastToolTs: null,
        recentSteps: [],
        subagents: [],
      }
    : { ...prev };

  const n: FeedEntry = {
    ...base,
    event: e.event,
    ts,
    session: e.session ?? base.session,
    ...(e.pane ? { pane: e.pane } : {}),
    ...(e.host ? { host: e.host } : {}),
    ...(e.sandbox ? { sandbox: e.sandbox } : {}),
    ...(e.model ? { model: e.model } : {}),
    ...(e.thinking ? { thinking: e.thinking } : {}),
    ...(e.task ? { task: e.task } : {}),
  };

  if (e.event === "PreToolUse") {
    n.tool = e.tool ?? null;
    n.tools = base.tools + 1;
    if (e.tool) {
      n.lastTool = e.tool;
      n.intent = e.intent ?? null;
      n.lastToolDone = false;
      n.lastToolTs = ts;
      const label = e.intent ? `${e.tool} · ${e.intent}` : e.tool;
      n.recentSteps = [...(base.recentSteps ?? []), { ts, label }].slice(-MAX_STEPS);
    }
  }
  if (e.event === "PostToolUse") {
    n.tool = null;
    if (n.lastTool) n.lastToolDone = true;
    const add = (e.files_written ?? []).filter(Boolean);
    n.files = [...add.reverse(), ...base.files.filter((f) => !add.includes(f))].slice(0, MAX_FILES);
  }
  if (e.event === "Note" && e.text) {
    n.recentSteps = [...(base.recentSteps ?? []), { ts, label: `💬 ${e.text}` }].slice(-MAX_STEPS);
  }
  if (e.event === "Git" && e.label) {
    n.recentSteps = [...(base.recentSteps ?? []), { ts, label: e.label }].slice(-MAX_STEPS);
  }
  if (e.event === "SubagentUpdate" && e.subagents) {
    n.subagents = e.subagents.slice(0, MAX_SUBAGENTS);
  }
  if (e.event === "Stop") {
    n.tool = null;
    if (n.lastTool) n.lastToolDone = true;
  }

  const cards = { ...feed.cards, [e.card]: n };
  const ids = Object.keys(cards);
  if (ids.length > MAX_CARDS) ids.sort((a, b) => cards[a]!.ts - cards[b]!.ts).slice(0, ids.length - MAX_CARDS).forEach((k) => delete cards[k]);
  return { updated: ts, cards };
}

export function loadFeed(file: string): Feed {
  try {
    if (existsSync(file)) {
      const f = JSON.parse(readFileSync(file, "utf8"));
      if (f && f.cards && typeof f.cards === "object") {
        const cards: Record<string, FeedEntry> = {};
        for (const [k, v] of Object.entries(f.cards as Record<string, FeedEntry>))
          if (v && Array.isArray(v.files) && typeof v.ts === "number") cards[k] = { ...v, tools: Number(v.tools) || 0 };
        return { updated: Number(f.updated) || 0, cards };
      }
    }
  } catch {}
  return { updated: 0, cards: {} };
}

const jsonCache = new Map<string, { mtimeMs: number; size: number; data: unknown }>();
/** Parsed JSON of a file, re-read only when its mtime or size changes: items.json is about 1 MB and /hook runs on
 * every tool call of every worker. */
function readJsonCached(file: string): unknown {
  const st = statSync(file);
  const hit = jsonCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.data;
  const data: unknown = JSON.parse(readFileSync(file, "utf8"));
  jsonCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, data });
  return data;
}

/** The open card whose `job` field is this pane (fm field <id> job $HERDR_PANE_ID), newest first. Many cards name
 * their job by tab label ("🗂️ file claims"), not pane id: then the pane's job in running.json (next to items.json,
 * Herdr's pane -> cards map) names the card (card agenttrail-file-claims). */
export function cardForPane(itemsFile: string, pane: string, runningFile = join(dirname(itemsFile), "running.json")): string | null {
  try {
    const d = readJsonCached(itemsFile) as { items?: unknown };
    const raw = Array.isArray(d.items) ? d.items : Object.values((d.items ?? {}) as object);
    const items = (raw as Record<string, unknown>[]).filter(Boolean);
    const newest = (a: Record<string, unknown>, b: Record<string, unknown>) => String(b.changed ?? "").localeCompare(String(a.changed ?? ""));
    const hit = items.filter((i) => i.job === pane && i.s !== "done").sort(newest)[0];
    if (hit) return String(hit.id);
    let ids: unknown[] = [];
    try {
      // same freshness rule as fm_coord.job_activity: jobsOk and generated less than 10 min ago
      const r = readJsonCached(runningFile) as { jobsOk?: boolean; generated?: string; jobs?: Record<string, unknown>[] };
      const fresh = r.jobsOk && Date.now() - Date.parse(String(r.generated)) < 10 * 60_000;
      const job = fresh && Array.isArray(r.jobs) ? r.jobs.find((j) => j && j.id === pane) : undefined;
      ids = Array.isArray(job?.items) ? job.items : [];
    } catch {}
    const open = items.filter((i) => ids.includes(i.id) && i.s !== "done");
    const pick = open.filter((i) => i.s === "running").sort(newest)[0] ?? open.sort(newest)[0];
    return pick ? String(pick.id) : null;
  } catch {
    return null;
  }
}

/** Store one event; a pane-only event is matched to its card through items.json. Null = no card for that pane. */
export function recordHook(file: string, itemsFile: string, e: HookEvent, now = Date.now()): FeedEntry | null {
  const card = e.card ?? (e.pane ? cardForPane(itemsFile, e.pane) : null);
  if (!card) return null;
  const next = applyHook(loadFeed(file), { ...e, card }, now);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next));
  renameSync(tmp, file);
  return next.cards[card] ?? null;
}
