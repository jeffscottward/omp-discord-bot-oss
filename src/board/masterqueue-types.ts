/**
 * Leaf types, constants, and pure card/Herdr helpers for the Master queue board.
 *
 * Extracted from `src/masterqueue.ts` to break circular dependencies with `src/mainblocker.ts`
 * and `src/runningcollapse.ts`. Must only import leaf/domain modules (never `masterqueue*.ts`,
 * `mainblocker.ts`, or `runningcollapse.ts`).
 */
import { HOST_EMOJI, type JobHost } from "../mirror/hostlabel.ts";
import { jobStack } from "../router/router.ts";
import { channelMention } from "../format/mention.ts";
import { isTradingCard, itemLink, type McItem } from "./needsyou.ts";
import type { FinalJobState, JobState } from "../jobs/jobstate.ts";

export const RULE = "━━━━━━━━━━━━━━━━━━━━";
export const SUB = "———————————";
export const MASTER_HEAD = "📋 **Master queue**";
export const isMasterBoard = (text: string): boolean => text.startsWith(MASTER_HEAD) || text.startsWith("\u2063") || text.startsWith(`${RULE}\n${MASTER_HEAD}`);
export const KEEP_FINISHED_MS = 12 * 3_600_000; // owner 2026-10-24: finished jobs older than 12 h are not listed

export type RowState = JobState | "blocked" | "check" | "bot" | "needs" | "paused";
export type Row = {
  /** Discord guild id: bullets render channel links as short masked links (card mq-unified-rows). */
  guild?: string;
  key: string;
  /** Needs-you rows: the owner's action steps (owner 2026-10-25, needs-you-action-gate). */
  steps?: string[];
  /** Needs-you root rows: how many cards this owner step unblocks. */
  unblocks?: number;
  title: string;
  link?: string;
  /** Where it runs: `<#channel>` for bot jobs, the job tab/unit for cards. */
  where: string;
  state: RowState;
  /** Queued/running: since when. Finished: finish time. */
  at: number;
  /** Stack name from the Chief router, when routed. */
  stack?: string;
  /** Discord thread/channel of that stack (shown as a channel link). */
  stackChannel?: string;
  /** Card firstmate-stack-no-jobs: thread URL when the thread exists but is archived (a <#id> mention would not resolve). */
  stackUrl?: string;
  /** The card's dashboard page (`?item=<id>`): the item title always links here across every collapsible section (owner 2026-12-09, card mq-links-uniform-and-stats-audit). */
  card?: string;
  /** Blocked/check rows: link to the worker receipt with the full reason (card mq-blocked-reason-full). */
  why?: string;
  /** Blocked rows waiting on an owner question: the open menu message (card q), linked directly (owner 2026-11-05). */
  question?: string;
  /** Blocked rows: one "why" emoji + ≤4-word reason chip, linked to the blocker (owner 2026-11-07, card mq-blocked-compact). */
  chip?: string;
  /** Running card rows: the job's latest one-line status ("now doing"; card job-title-follows-answer). */
  now?: string;
  /** Running card rows: the Herdr agent state of its pane (working / idle / done), from the real pane. OMP panes
   *  can show `idle` while they work, so only `done` (the agent finished) changes the row. */
  agent?: string;
  /** Running card rows: the card's open, unanswered owner question (q) — the job waits on the owner. */
  ownerQ?: string;
  /** Running rows: where the job runs (owner 2026-11-22, card mq-running-where). Unknown -> absent, no emoji. */
  host?: JobHost;
  /** Running rows: the model maker's logo emoji (card provider-logo-emoji); absent -> 🤖. */
  mark?: string;
  /** Running rows: live subagents of the job (owner pick 2026-11-22: 🐝×N). */
  bees?: number;
  /** Running rows: thinking level mark (provider.ts thinkMark). */
  think?: string;
  /** Running rows: fast mode on (⚡, owner 2026-11-22). */
  fast?: boolean;
  /** ⛔ Blocked rows and Running rows that other cards wait for: `🔎 [trace](<url>)` + verdict emoji (card flow-unblock-engine). */
  trace?: string;
  /** Queued rows: specific status emoji from queueStatus (card master-queue-status-emojis). */
  queueIcon?: string;
  /** Needs-you / queued rows involving trading arming: appends 🛡️ after ✍️/🙏 (card master-queue-status-emojis). */
  arming?: boolean;
  /** Blocked / Needs Check / Paused rows held by an active future-date / time-gate requirement: appends 📅 (card master-queue-calendar-emoji). */
  timeGate?: boolean;
  /** Blocked rows: number of other unfinished cards directly or transitively blocked by this card (card remove-main-blocker-sort-by-blocked-count). */
  blocksCount?: number;
};

/** Where a card's job runs, in plain words (owner 2026-10-23: no raw Herdr ids like "wB:pMC"). */
export type JobPlace = {
  channelId?: string;
  tab?: string;
  /** Herdr answered and the id does not exist: the only case that may say "closed tab" (owner 2026-10-24). */
  gone?: boolean;
  /** Stable session key (Herdr pane id when known), so two cards on one pane show it once. */
  session?: string;
  /** Herdr `agent_status` of the job's pane (working, idle, done) when Herdr reports it. */
  agent?: string;
  /** Where the job runs, only when the data shows it (card mq-running-where): rig pane, Boat sandbox, Mac pane. */
  host?: JobHost;
  /** The job session's model maker as a board emoji (card provider-logo-emoji, provider.ts boardMark). */
  mark?: string;
  /** Live (not done) subagents of the job's working turn (card provider-logo-emoji, owner pick 🐝). */
  bees?: number;
  /** Thinking level mark of the job's session (owner 2026-11-22). */
  think?: string;
  /** Fast mode (service tier priority/ultrafast) for the job's provider (owner 2026-11-22). */
  fast?: boolean;
};
/** Card mq-running-where (owner 2026-11-22): one emoji per Running row for the machine the job runs on. */
export { HOST_EMOJI, type JobHost };
/**
 * Card mq-running-where: the host of a card job from data the bot has. `live` = the rig Herdr lookup (herdrPlace);
 * `boat` = rig panes that run a live mc-boat-worker (mirror.ts boatWorkerPanes). Unknown -> undefined (never guess).
 */
export function jobHost(job: string, live: JobPlace | undefined, boat: Set<string>): JobHost | undefined {
  const j = job.trim();
  if (j.startsWith("remotevps:")) return "vps";
  // 💻 omarchy-mac: card jobs are rig Herdr ids today (src/main/job-places.ts); no data names a Mac job, so no Mac rule.
  if (!live?.session || live.gone) return undefined;
  return boat.has(live.session) || boat.has(j) ? "boat" : "rig";
}
export type HerdrPane = { pane_id: string; tab_id: string; agent_status?: string };
export type HerdrTab = { tab_id: string; label?: string; pane_count?: number };
/** `herdr <pane|tab> list` stdout -> its array, or null when the output is not that shape. */
function herdrList(stdout: string, key: "panes" | "tabs"): Record<string, unknown>[] | null {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object" || !("result" in v) || !v.result || typeof v.result !== "object" || !(key in v.result)) return null;
  const list: unknown = new Map(Object.entries(v.result)).get(key);
  return Array.isArray(list) ? list.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : null;
}
export function parseHerdrPanes(stdout: string): HerdrPane[] | null {
  const l = herdrList(stdout, "panes");
  return l && l.flatMap((p) => (typeof p.pane_id === "string" && typeof p.tab_id === "string" ? [{ pane_id: p.pane_id, tab_id: p.tab_id, ...(typeof p.agent_status === "string" ? { agent_status: p.agent_status } : {}) }] : []));
}
export function parseHerdrTabs(stdout: string): HerdrTab[] | null {
  const l = herdrList(stdout, "tabs");
  return l && l.flatMap((t) => (typeof t.tab_id === "string" ? [{ tab_id: t.tab_id, ...(typeof t.label === "string" ? { label: t.label } : {}) }] : []));
}
/**
 * Live Herdr lookup for a card `job` (pane id, tab id or tab label). Returns the tab label and session key,
 * `{ gone: true }` when the snapshot has no such pane/tab, or undefined when the value is not a Herdr reference.
 */
export function herdrPlace(job: string, panes: HerdrPane[], tabs: HerdrTab[]): JobPlace | undefined {
  const tabById = new Map(tabs.map((t) => [t.tab_id, t]));
  const onlyPane = (t: HerdrTab) => {
    const ps = panes.filter((p) => p.tab_id === t.tab_id);
    return ps.length === 1 ? ps[0]!.pane_id : t.tab_id;
  };
  const agentOf = (paneId: string) => {
    const st = panes.find((p) => p.pane_id === paneId)?.agent_status;
    return st ? { agent: st } : {};
  };
  if (HERDR_ID.test(job)) {
    const pane = panes.find((p) => p.pane_id === job);
    const tab = tabById.get(pane ? pane.tab_id : job);
    if (!tab) return { gone: true };
    const session = pane ? pane.pane_id : onlyPane(tab);
    return { ...(tab.label ? { tab: tab.label } : {}), session, ...agentOf(session) };
  }
  const byLabel = tabs.find((t) => t.label === job);
  return byLabel ? { tab: byLabel.label, session: onlyPane(byLabel), ...agentOf(onlyPane(byLabel)) } : undefined;
}
export type Resolvers = {
  /** Discord guild id: row names link the job channel (card mq-unified-rows). */
  guild?: string;
  job?: (job: string) => JobPlace | undefined;
  /** Only the open channel of a job's pane, for a pass over all cards (cheaper than `job`; the default asks `job`). */
  channel?: (job: string) => string | undefined;
  /** The stack's thread id. Card ux-stable-threads-links: reopening is not done here; main.ts onRows reopens busy stacks only. */
  stackChannel?: (stack: string) => string | undefined;
  /** Card firstmate-stack-no-jobs (owner 2026-11-26): web URL of the stack's thread, even when it is archived, so every stack name is a link. */
  stackUrl?: (stack: string) => string | undefined;
  /** Owner 2026-10-24: stack of a card area (router areas), for cards without a `stack` field. */
  areaStack?: (area: string) => string | undefined;
};
/**
 * Stack for a card's terminal job: its `stack` field, else its area's stack (owner 2026-10-24). Card
 * firstmate-stack-no-jobs (owner 2026-11-26): a job is never shown under Chief; "chief" or none -> meta-dev.
 */
export function cardStack(c: Pick<McCard, "stack" | "area">, res?: Resolvers): string {
  return jobStack(c.stack || res?.areaStack?.(c.area ?? ""));
}
const HERDR_ID = /^w[A-Za-z0-9]+:[pt][A-Za-z0-9]+$/;

/** Plain-English place for a card's `job` field: its Discord channel, else its terminal tab name, else the unit. */
export function jobPlace(raw: string | string[], r?: Resolvers): string {
  // `mc field <id> job a,b` stores a list: show the first place (live board crash 2026-10-23: job.startsWith on an array).
  const job = String(Array.isArray(raw) ? (raw[0] ?? "") : raw).trim();
  if (!job) return "no job recorded";
  const p = r?.job?.(job);
  if (p?.channelId) return channelMention(p.channelId, p.tab ? p.tab : "💬 a closed channel");
  // Owner 2026-10-24 ("we should never have an unknown"): a terminal job always names its Herdr tab.
  if (p?.tab) return p.tab;
  if (HERDR_ID.test(job)) return p?.gone ? "closed tab" : p?.session ? "terminal tab" : "terminal tab (Herdr not reachable)"; // "closed" only when Herdr confirms it
  if (/\.(timer|service)$/.test(job)) return `background service ${job.replace(/\.(timer|service)$/, "")}`;
  if (job.startsWith("remotevps:")) return `RemoteVPS service ${job.slice(9)}`;
  return job;
}

/** A live bot job (src/queue.ts view plus the bridge's own maps). `state`: queued or running (src/jobstate.ts). */
export type LiveJob = { id: number; title: string; channelId: string; link?: string; state: JobState; since: number; stack?: string };
/** A finished bot job, saved for 12 h. */
export type DoneJob = { id: number; title: string; channelId: string; link?: string; state: FinalJobState; at: number; stack?: string };

export type McCardAnswer = { ts?: string; tsMs?: number; summary?: string; links?: string[]; artifacts?: string[]; verified?: string; pane?: string };
export type McCard = { id: string; action?: string; t?: string; area?: string; s?: string; q?: string; src?: string; job?: string | string[]; cts?: number | string; doneAt?: number; stack?: string; blockedBy?: string | string[]; blocks?: string | string[]; ext?: string; until?: string; gate?: unknown; risk?: string; window?: string; owner?: unknown; queued?: unknown; l?: string; n?: string; beat?: unknown; beatNote?: string; answers?: McCardAnswer[] };

/**
 * Card job-title-follows-answer (owner 2026-10-29): the "now doing" line of a running card. The worker's latest
 * `mc status`/`mc beat` note, unless an owner answer (card `queued`, note "📨 answered …") came after it: then the
 * answer shows until the worker posts a new status. Trading cards show nothing (notes may carry money/sizes).
 */
export function nowLine(c: McCard): string | undefined {
  // Notes can carry money/sizes: hide them for every trading-like card (the broad rule of pauseall.ts isTradingCard).
  if (isTradingCard(c) || /trad|ibkr|\bmarkets?\b|\boptions?\b|portfolio/.test(`${c.area ?? ""} ${c.stack ?? ""}`.toLowerCase())) return undefined;
  const beat = num(c.beat);
  // A note from before this run started (re-spawned card) is the last job's, not this one's.
  const note = beat && num(c.cts) && beat < num(c.cts) ? "" : String(c.beatNote ?? "").replace(/\s+/g, " ").trim();
  const answered = String(c.n ?? "").startsWith("📨 answered") ? String(c.n).split(" ⏪ before: ")[0]!.replace(/\s+/g, " ").trim() : "";
  const text = answered && num(c.queued) > beat ? answered : note || answered;
  return text ? text.replace(/^now:\s*/i, "") : undefined;
}
export type Receipt = { card?: string; result?: string; tsMs?: number | string; summary?: string; /** File name under receipts/ (set by readReceipts). */ file?: string; /** Blocker cards a blocked receipt named (`mc receipt … --blocked-by`): a list, "a,b" or a Python list text. */ blockedBy?: unknown; until?: string; window?: string };

/** Card id of a ref: an id, or a card title (case-insensitive), as src/blockers.ts edges() resolves it. */
export function cardRef(ref: string, byId: Map<string, { id: string; t?: string }>): string | undefined {
  if (byId.has(ref)) return ref;
  const t = ref.trim().toLowerCase();
  for (const it of byId.values()) if ((it.t ?? "").trim().toLowerCase() === t) return it.id;
  return undefined;
}

/** Card ids a blocked receipt named as its blockers (mc writes a list, "a,b" or a Python list text like "['a', 'b']"). */
export function receiptBlockers(r?: Receipt): string[] {
  const v = r?.blockedBy;
  // Comma split only: a ref can be a card title with spaces ("B1 writers").
  const raw = Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.replace(/^\s*\[|\]\s*$/g, "").split(",").map((x) => x.trim().replace(/^['"]|['"]$/g, "")) : [];
  return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
}

// A link in a receipt summary, and the sentence/markdown punctuation that ends it without being part of it
// (`…/pipelines/10.`, `` `url` ``, `**url**`; card mq-render-small-bugs, same tail rule as src/links.ts BARE).
const URL_RE = /https?:\/\/[^\s,;)>`]+/;
const URL_TAIL = /[.:!?'"*_\]]+$/;

/** First GitHub PR or GitLab MR URL in a text (card `l` field or receipt summary; owner 2026-11-07). */
export function prUrl(s: unknown): string | undefined {
  return /https?:\/\/[^\s,;)>]+?\/(?:pull\/\d+|-\/merge_requests\/\d+)/.exec(String(s ?? ""))?.[0];
}

/** A receipt summary on one board line: links become 🔗 (the board cuts long lines), whitespace collapses. A
 * sentence's final dot after a link stays, so firstSentence still ends there (card mq-render-small-bugs). */
export function receiptReason(summary: unknown): string {
  const links = new RegExp(`<?${URL_RE.source}>?`, "g");
  const text = String(summary ?? "").replace(links, (u) => `🔗${URL_TAIL.exec(u.replace(/>$/, ""))?.[0] ?? ""}`);
  return text.replace(/\s+/g, " ").trim() || "blocked";
}

/** First sentence of a reason: up to the first ". ", "! " or "? " (a dot inside "1.3" or "a.b" does not end it). */
export function firstSentence(s: string): string {
  const m = /^.*?[.!?](?=\s|$)/.exec(s.trim());
  return (m ? m[0].replace(/\.$/, "") : s).trim();
}

/** Text cut to max chars at a word boundary, with "…" (card mq-blocked-reason-full: no cut-off words). */
export function cutWords(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = s.slice(0, max - 1);
  const sp = head.lastIndexOf(" ");
  return `${(sp > max / 2 ? head.slice(0, sp) : head).replace(/[\s,;:(]+$/, "")}…`;
}

export const DISCORD_MSG = /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/;

/** Placeholder for the animated gear in row text built before render (the gear emoji is passed to rowLine). */
export const GEAR_TOKEN = "\u2060GEAR\u2060";
/** Blocker state icons on Blocked rows (owner 2026-11-07); running uses the animated gear. */
export const CARD_STATE_ICON: Record<string, string> = { partial: "🔧", planned: "📋", backlog: "💤", waiting: "⏳", open: "❓", blocked: "⛔", done: "✅" };
/** Dashboard page of one card (deeplink-contract.md: ?item=<id>). */
export function cardItemUrl(id: string, dash: string): string | undefined {
  return dash ? `${dash}?item=${encodeURIComponent(id)}` : undefined;
}

/** A card title's link: the job's source message, else the card page. Never the ask menu `q` (link audit
 * 2026-11-15, owner msg 1450000000838860800): questions have their own ❓ question / 🙋 you links. */
export function cardLink(c: McCard, dash: string): string | undefined {
  if (c.src && DISCORD_MSG.test(c.src)) return c.src;
  return dash ? `${dash}?item=${encodeURIComponent(c.id)}` : undefined;
}

/** Web URL of a card's live job channel (needs res.guild and res.job), else undefined. */
export function jobChannelUrl(c: Pick<McCard, "job">, res?: Resolvers): string | undefined {
  const job = String(Array.isArray(c.job) ? (c.job[0] ?? "") : (c.job ?? "")).trim();
  const ch = job && res?.guild && res.job ? res.job(job)?.channelId : undefined;
  return ch ? `https://discord.com/channels/${res!.guild}/${ch}` : undefined;
}

/** Dashboard 🧾 Why panel for a card's receipt file (deeplink-contract.md: ?item=<id>&why=1&receipt=<file>). */
export function whyLink(dash: string, id: string, file: string): string {
  return `${dash}?item=${encodeURIComponent(id)}&why=1&receipt=${encodeURIComponent(file)}`;
}

/** Cards as the Needs-you code reads them (numeric cts, one job string); other fields stay as they are. */
export function asItems(cards: McCard[]): McItem[] {
  return cards.map((c) => ({ ...c, cts: num(c.cts) || undefined, job: Array.isArray(c.job) ? c.job[0] : c.job }));
}

export function num(v: unknown): number {
  return typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : 0;
}

export function age(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.round(h / 24)}d`;
}


/** View written to a Finished row (what main.ts masterJobView returns). */
export type FinishedView = Omit<LiveJob, "state" | "since">;
