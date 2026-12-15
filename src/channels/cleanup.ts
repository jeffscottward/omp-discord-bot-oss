// Idle channel/tab cleanup (owner 2026-10-18). Pure helpers are exported for tests; the CLI is
// scripts/channel-cleanup.ts. It deletes no channel itself: it closes finished tabs, and scripts/purge-archive.py
// deletes the channel after 7 idle days with no open work, once the learners processed its log (owner 2026-11-05).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const API = "https://discord.com/api/v10";

export function loadToken(file = join(homedir(), ".config/omp-discord/bot.env")): string {
  const m = readFileSync(file, "utf8").match(/^DISCORD_BOT_TOKEN=(.*)$/m);
  if (!m) throw new Error("DISCORD_BOT_TOKEN missing");
  return m[1]!.trim().replace(/^["']|["']$/g, "");
}

export type Msg = { id: string; authorId: string; bot: boolean; ts: number; content: string };

export async function discord(token: string, path: string, init: RequestInit = {}): Promise<unknown> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
    if (r.status === 429) {
      const j = (await r.json().catch(() => ({}))) as { retry_after?: number };
      await Bun.sleep(((j.retry_after ?? 1) + 0.2) * 1000);
      continue;
    }
    if (!r.ok) throw new Error(`discord ${init.method ?? "GET"} ${path.split("?")[0]} -> ${r.status}`);
    return r.status === 204 ? null : r.json();
  }
  throw new Error("discord rate limited");
}

/** Newest-first pages; returns oldest-first, at most `max` messages. */
export async function fetchMessages(token: string, channelId: string, max = 100): Promise<Msg[]> {
  const all: Msg[] = [];
  let before = "";
  while (all.length < max) {
    const page = (await discord(token, `/channels/${channelId}/messages?limit=100${before ? `&before=${before}` : ""}`)) as {
      id: string; author: { id: string; bot?: boolean }; timestamp: string; content: string; embeds?: { description?: string; title?: string }[];
    }[];
    if (!page.length) break;
    for (const m of page)
      all.push({
        id: m.id, authorId: m.author.id, bot: !!m.author.bot, ts: Date.parse(m.timestamp),
        content: [m.content, ...(m.embeds ?? []).map((e) => `${e.title ?? ""} ${e.description ?? ""}`)].join("\n").trim(),
      });
    before = page.at(-1)!.id;
    if (page.length < 100) break;
  }
  return all.sort((a, b) => a.ts - b.ts);
}

export function percentile(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((q / 100) * s.length) - 1))]!;
}

/** Channels that are never touched (owner list 2026-10-18). Matched on the channel slug. */
export const PROTECTED = /firstmate|dashboard|alert|p2b|links|youtube|bake-?off|ibkr/i;

/** Long-lived helpers every idle omp keeps as children; anything else below omp is real work. */
const HELPER = [
  /jev-browser\/bridge\.py mcp/,
  /context-mode\/server\.bundle\.mjs/,
  /__omp_worker_(daemon_broker|js_eval_process)/,
  /\btsc\b.*--lsp/,
  /omp-python-runner-\d+\/runner-/,
  /language-server|--stdio/,
];

/**
 * True when the pane runs anything besides its shell, omp, and omp's long-lived helpers.
 * Unknown input counts as busy (never close what we cannot see). Pure; exported for tests.
 */
export function paneBusy(processInfoRaw: string, ps: string): boolean {
  let info: { shell_pid?: number; foreground_processes?: { name?: string; argv?: string[] }[] } | undefined;
  try {
    info = (JSON.parse(processInfoRaw) as { result?: { process_info?: typeof info } }).result?.process_info;
  } catch {
    return true;
  }
  if (!info?.shell_pid) return true;
  const fg = info.foreground_processes ?? [];
  if (fg.some((p) => !/^(bash|zsh|sh|fish|omp)$/.test(p.name ?? ""))) return true;
  const rows: { pid: number; ppid: number; name: string; args: string }[] = [];
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]!, args: m[4] ?? "" });
  }
  if (!rows.length) return true;
  const kids = (pid: number) => rows.filter((r) => r.ppid === pid);
  for (const c of kids(info.shell_pid)) {
    if (!/^(omp)$/.test(c.name) && !/(^|\/)omp(\s|$)/.test(c.args)) return true; // another job under the shell
    // Walk below omp: only helper processes (and their own children) are allowed.
    const stack = kids(c.pid);
    while (stack.length) {
      const p = stack.pop()!;
      if (!HELPER.some((h) => h.test(p.args))) return true;
    }
  }
  return false;
}

/** Last assistant entry in a session tail: did the turn end (stop) with no pending tool call? */
export function sessionEnded(tail: string): boolean | null {
  const lines = tail.trim().split("\n").reverse();
  for (const line of lines) {
    let j: { type?: string; message?: { role?: string; stopReason?: string } };
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type !== "message" || !j.message) continue;
    if (j.message.role === "user" || j.message.role === "toolResult") return false; // a turn is in progress
    if (j.message.role === "assistant") return j.message.stopReason === "stop";
  }
  return null;
}

/** Does this text ask the owner something? */
export function asksOwner(text: string): boolean {
  const t = text.slice(-600);
  return /\?\s*(\*|_|`|\)|$)/m.test(t) || /\b(still waiting|please (confirm|choose|decide)|which (one|option)|should i|do you want|your (call|decision)|approve)\b/i.test(t);
}

/** Final messages that admit unfinished work or an unconfirmed result. */
export function hasCaveat(text: string): boolean {
  return /\b(could not|couldn't|cannot|can't|unable to|not (yet|confirmed|verified|done|pushed)|pending|need(s)? (a )?(rebase|relay|review|approval|decision)|will need|blocked|failed|failing|todo|on hold|unresolved|unknown)\b/i.test(text.slice(-1500));
}

/** Card states that count as finished/closed for channel cleanup. */
export const DONE_CARD_STATES: Record<string, true> = { done: true, destroyed: true, dropped: true };

export type TrackerCard = { id?: string; s?: string; job?: string; q?: string; src?: string; l?: string; n?: string; t?: string };

/** Match FIRSTMATE tracker cards linked to this channel, slug, pane, or tab. */
export function matchTrackerItems(
  items: TrackerCard[],
  target: { slug: string; channelId: string; paneId?: string; tabId?: string },
): { matched: TrackerCard[]; allDone: boolean; anyOpen: boolean } {
  const plain = target.slug.replace(/^[^a-z0-9]+-/i, "");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const paneRe = target.paneId ? new RegExp(`(?:^|[^A-Za-z0-9_-])${esc(target.paneId)}(?:$|[^A-Za-z0-9_-])`) : null;
  const plainRe = plain ? new RegExp(`(?:^|[^a-z0-9-])${esc(plain)}(?:$|[^a-z0-9-])`, "i") : null;
  const matched = items.filter((i) => {
    if (paneRe && i.job && paneRe.test(i.job)) return true;
    if (target.tabId && i.job && i.job === target.tabId) return true;
    const raw = JSON.stringify(i);
    if (target.channelId && raw.includes(target.channelId)) return true;
    if (plain && (i.id === plain || (plainRe && plainRe.test(raw)))) return true;
    return false;
  });
  const anyOpen = matched.some((i) => !DONE_CARD_STATES[(i.s ?? "").toLowerCase()]);
  const allDone = matched.length > 0 && !anyOpen;
  return { matched, allDone, anyOpen };
}

/** True when a not-done FIRSTMATE tracker item names this channel (slug or id). */
export function trackerOpen(items: TrackerCard[], slug: string, channelId: string): boolean {
  return matchTrackerItems(items, { slug, channelId }).anyOpen;
}

export type Verdict = { kind: "finished" | "unsure" | "active" | "protected"; reason: string };

export function classify(a: {
  name: string; idleMs: number; thresholdMs: number; lastFromOwner: boolean; lastText: string;
  agentStatus: string | null; busy: boolean; ended: boolean | null; openTrackerItem?: boolean;
}): Verdict {
  if (PROTECTED.test(a.name)) return { kind: "protected", reason: "owner never-close list" };
  if (a.idleMs < a.thresholdMs) return { kind: "active", reason: "under the idle threshold" };
  if (a.agentStatus === "working" || a.agentStatus === "blocked") return { kind: "unsure", reason: `agent is ${a.agentStatus}` };
  if (a.busy) return { kind: "unsure", reason: "a process still runs in the tab" };
  if (a.lastFromOwner) return { kind: "unsure", reason: "last message is from the owner (no reply)" };
  if (a.openTrackerItem) return { kind: "unsure", reason: "FIRSTMATE tracker has an open item for it" };
  if (!a.lastText.trim()) return { kind: "unsure", reason: "no readable final message" };
  if (asksOwner(a.lastText)) return { kind: "unsure", reason: "last message asks a question" };
  if (hasCaveat(a.lastText)) return { kind: "unsure", reason: "last message reports unfinished or unconfirmed work" };
  if (a.agentStatus !== "idle") return { kind: "unsure", reason: `agent state ${a.agentStatus ?? "unknown"}` };
  if (a.ended === false) return { kind: "unsure", reason: "session turn did not finish" };
  return { kind: "finished", reason: "final report, no open question, agent idle, nothing running" };
}

/** At most one ask per channel per week. */
export function dueForAsk(lastAsked: number | undefined, now: number, weekMs = 7 * 24 * 3_600_000): boolean {
  return lastAsked === undefined || now - lastAsked >= weekMs;
}

export type PrMrRef = { kind: "gh" | "gl"; repo: string; number: number; url: string };
export type PrMrState = "merged" | "closed" | "open" | "unknown";
export type PrMrFetcher = (ref: PrMrRef) => Promise<PrMrState>;

/** Extract deduplicated GitHub PR and GitLab MR references from text snippets. */
export function extractPrMrRefs(texts: string[]): PrMrRef[] {
  const seen = new Set<string>();
  const refs: PrMrRef[] = [];
  const ghRe = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi;
  const glRe = /https?:\/\/[^/\s]+\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d+)/gi;
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(ghRe)) {
      const repo = m[1]!;
      const number = Number(m[2]);
      const key = `gh:${repo.toLowerCase()}#${number}`;
      if (!seen.has(key)) { seen.add(key); refs.push({ kind: "gh", repo, number, url: m[0]! }); }
    }
    for (const m of text.matchAll(glRe)) {
      const repo = m[1]!;
      const number = Number(m[2]);
      const key = `gl:${repo.toLowerCase()}#${number}`;
      if (!seen.has(key)) { seen.add(key); refs.push({ kind: "gl", repo, number, url: m[0]! }); }
    }
  }
  return refs;
}

/** Infer a PR/MR reference from a channel slug/tab (e.g. `finish-pr-420`, `pr411-finish`) and its git origin remote URL. */
export function inferPrMrFromSlug(slug: string, remoteUrl?: string): PrMrRef | null {
  if (!remoteUrl) return null;
  const numMatch = slug.match(/(?:^|[^a-z0-9])(?:pr|mr)[-_# ]?(\d+)(?:$|[^0-9])/i);
  if (!numMatch) return null;
  const number = Number(numMatch[1]);
  if (!Number.isInteger(number) || number <= 0) return null;
  const clean = remoteUrl.trim().replace(/\.git$/i, "");
  const gh = clean.match(/github\.com[:/]([\w.-]+\/[\w.-]+)$/i);
  if (gh) return { kind: "gh", repo: gh[1]!, number, url: `https://github.com/${gh[1]!}/pull/${number}` };
  const gl = clean.match(/^(https?:\/\/[^/\s]+)\/([\w.-]+(?:\/[\w.-]+)+)$/i);
  if (gl) return { kind: "gl", repo: gl[2]!, number, url: `${gl[1]!}/${gl[2]!}/-/merge_requests/${number}` };
  return null;
}

/** Live GitHub (`gh api`) and local GitLab (`gitlab-rig`) PR/MR state fetcher. Fails closed to "unknown". */
export const fetchPrMrState: PrMrFetcher = async (ref) => {
  if (!Number.isInteger(ref.number) || ref.number <= 0 || !/^[\w.-]+(\/[\w.-]+)+$/.test(ref.repo)) return "unknown";
  if (ref.kind === "gh") {
    const p = Bun.spawn(["gh", "api", `repos/${ref.repo}/pulls/${ref.number}`], { stdout: "pipe", stderr: "ignore" });
    const kill = setTimeout(() => p.kill(), 15_000);
    try {
      const d = JSON.parse(await new Response(p.stdout).text()) as { state?: string; merged?: boolean; merged_at?: string | null };
      if (d.merged === true || d.merged_at) return "merged";
      if (d.state === "closed") return "closed";
      if (d.state === "open") return "open";
      return "unknown";
    } catch {
      return "unknown";
    } finally {
      clearTimeout(kill);
    }
  }
  try {
    const api = process.env.OMP_GITLAB_API ?? "http://127.0.0.1:8080/api/v4";
    const refUrl = new URL(ref.url);
    const apiUrl = new URL(api);
    const localHosts: Record<string, true> = { "127.0.0.1": true, localhost: true, "gitlab-rig": true, "omarchy-rig": true, "omarchy-rig.example-tailnet.ts.net": true };
    if (refUrl.origin !== apiUrl.origin && !localHosts[refUrl.hostname.toLowerCase()]) return "unknown";
    const tok = readFileSync(join(homedir(), ".config", "gitlab-rig", "token"), "utf8").trim();
    const r = await fetch(`${api}/projects/${encodeURIComponent(ref.repo)}/merge_requests/${ref.number}`, {
      headers: { "PRIVATE-TOKEN": tok },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return "unknown";
    const d = (await r.json()) as { state?: string };
    if (d.state === "merged") return "merged";
    if (d.state === "closed") return "closed";
    if (d.state === "opened") return "open";
    return "unknown";
  } catch {
    return "unknown";
  }
};

/**
 * Cross-check an "unsure" channel against FIRSTMATE dashboard cards and GitHub/GitLab PRs/MRs.
 * Preserves all safety holds: never promotes protected channels, active agents, open asks, or open cards.
 */
export async function crossCheckUnsure(a: {
  verdict: Verdict;
  name: string;
  channelId: string;
  paneId?: string;
  tabId?: string;
  agentStatus: string | null;
  hasOpenAsk: boolean;
  trackerItems: TrackerCard[];
  texts: string[];
  remoteUrl?: string;
  fetchPrMr?: PrMrFetcher;
}): Promise<Verdict> {
  if (a.verdict.kind !== "unsure") return a.verdict;
  if (PROTECTED.test(a.name)) return { kind: "protected", reason: "owner never-close list" };
  if (a.hasOpenAsk) return { kind: "unsure", reason: "channel has an open unanswered ask menu" };
  if (a.agentStatus === "working" || a.agentStatus === "blocked") return a.verdict;

  const tracker = matchTrackerItems(a.trackerItems, { slug: a.name, channelId: a.channelId, paneId: a.paneId, tabId: a.tabId });
  if (tracker.anyOpen) return { kind: "unsure", reason: "FIRSTMATE tracker has an open item for it" };
  if (tracker.allDone) {
    return { kind: "finished", reason: "cross-check: all matching FIRSTMATE card(s) are done" };
  }

  const cardTexts = tracker.matched.flatMap((c) => [c.l ?? "", c.n ?? "", c.q ?? "", c.src ?? ""]);
  const inferred = inferPrMrFromSlug(a.name, a.remoteUrl);
  const refs = extractPrMrRefs([...a.texts, ...cardTexts, ...(inferred ? [inferred.url] : [])]);
  if (refs.length > 0) {
    const fetcher = a.fetchPrMr ?? fetchPrMrState;
    const states = await Promise.all(refs.map((r) => fetcher(r)));
    if (states.every((s) => s === "merged" || s === "closed")) {
      const label = states.includes("merged") ? "merged" : "closed";
      return { kind: "finished", reason: `cross-check: linked PR/MR is ${label}` };
    }
  }

  return a.verdict;
}

/** Reserve room for "None, keep all" + auto-appended "✏️ Other" within MAX_OPT (25). */
export const MAX_IDLE_ARCHIVE_CHANNELS = 23;

export interface IdleArchiveAskBlock {
  questions: [
    {
      id: string;
      question: string;
      options: string[];
      multi: true;
      gate: "deletion";
    },
  ];
}

/**
 * Build a batch-scoped idle-channel archive ask block.
 * - `id` is <= 40 chars (`idle-archive-YYYYMMDD-<sha6>`).
 * - `question` uses the `New question (...)` prefix so yesterday's answered batch never drops today's menu,
 *   while embedding `#<sha6>` so `dropRepeatedQuestions()` `openQ` still dedupes an identical open batch
 *   without colliding on distinct same-day batches of equal size.
 * - `gate: "deletion"` prevents `autoDecide()` from silently swallowing this timer-driven menu as `delegate`.
 */
export function buildIdleArchiveAskBlock(channels: { channelId: string; name: string }[], now: number): IdleArchiveAskBlock {
  const batch = channels.slice(0, MAX_IDLE_ARCHIVE_CHANNELS);
  const isoDate = new Date(now).toISOString().slice(0, 10);
  const stamp = isoDate.replace(/-/g, "");
  const hash = createHash("sha1")
    .update(batch.map((c) => c.channelId).sort().join(","))
    .digest("hex")
    .slice(0, 6);
  return {
    questions: [
      {
        id: `idle-archive-${stamp}-${hash}`,
        question: `New question (not earlier idle-channel batches): Which of these ${batch.length} idle channel(s) (${isoDate} #${hash}) may I archive (and close their Herdr tabs when idle)?`,
        options: [...batch.map((c) => c.name.slice(0, 90)), "None, keep all"],
        multi: true,
        gate: "deletion",
      },
    ],
  };
}

/**
 * True only when `/post` actually surfaced an interactive menu (`asks` with at least one question)
 * or linked an already-open menu (`stillOpen`). Excludes `alreadyAnswered`-only and `decided`-only posts.
 */
export function idleArchiveMenuSurfaced(res: unknown): boolean {
  if (!res || typeof res !== "object" || Array.isArray(res)) return false;
  const r = res as {
    ok?: unknown;
    asks?: { questions?: { url?: unknown }[] }[];
    stillOpen?: unknown[];
  };
  if (r.ok !== true) return false;
  const hasAsk = Array.isArray(r.asks) && r.asks.some((a) => Array.isArray(a?.questions) && a.questions.some((q) => typeof q?.url === "string" && q.url.trim().length > 0));
  const hasOpen = Array.isArray(r.stillOpen) && r.stillOpen.length > 0;
  return hasAsk || hasOpen;
}
