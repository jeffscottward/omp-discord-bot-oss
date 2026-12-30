// Idle channel/tab cleanup (owner 2026-10-18). Pure helpers are exported for tests; the CLI is
// scripts/channel-cleanup.ts. It deletes no channel itself: it closes finished tabs, and scripts/purge-archive.py
// deletes the channel after 7 idle days with no open work, once the learners processed its log (owner 2026-11-05).
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { channelMention } from "../format/mention.ts";

export const API = "https://discord.com/api/v10";

export function loadToken(file = join(homedir(), ".config/omp-discord/bot.env")): string {
  const m = readFileSync(file, "utf8").match(/^DISCORD_BOT_TOKEN=(.*)$/m);
  if (!m) throw new Error("DISCORD_BOT_TOKEN missing");
  return m[1]!.trim().replace(/^["']|["']$/g, "");
}

export type Msg = { id: string; authorId: string; bot: boolean; ts: number; content: string };

type DiscordRawMessage = {
  id: string;
  author: { id: string; bot?: boolean };
  timestamp: string;
  content: string;
  embeds?: { description?: string; title?: string }[];
};

function mapDiscordMessage(m: DiscordRawMessage): Msg {
  return {
    id: m.id,
    authorId: m.author.id,
    bot: !!m.author.bot,
    ts: Date.parse(m.timestamp),
    content: [m.content, ...(m.embeds ?? []).map((e) => `${e.title ?? ""} ${e.description ?? ""}`)].join("\n").trim(),
  };
}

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
  const cap = Math.max(1, Math.floor(max));
  const all: Msg[] = [];
  let before = "";
  while (all.length < cap) {
    const limit = Math.min(100, cap - all.length);
    const page = (await discord(token, `/channels/${channelId}/messages?limit=${limit}${before ? `&before=${before}` : ""}`)) as DiscordRawMessage[];
    if (!page.length) break;
    for (const m of page) all.push(mapDiscordMessage(m));
    before = page.at(-1)!.id;
    if (page.length < limit) break;
  }
  return all.slice(0, cap).sort((a, b) => a.ts - b.ts);
}

/** Fetch the oldest opening messages of a channel (e.g. initial task header with Card ID) oldest-first. */
export async function fetchOldestMessages(token: string, channelId: string, max = 10): Promise<Msg[]> {
  const limit = Math.min(100, Math.max(1, Math.floor(max)));
  const page = (await discord(token, `/channels/${channelId}/messages?after=0&limit=${limit}`)) as DiscordRawMessage[];
  return page.map(mapDiscordMessage).sort((a, b) => a.ts - b.ts);
}

export function percentile(values: number[], q: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((q / 100) * s.length) - 1))]!;
}

/**
 * Channels that are never touched (owner list 2026-10-18). Matched on the channel slug. "chief" counts only as the last
 * part ("👷‍♂️-chief") or in "chief-uncensored": a job channel such as "chief-rename" still closes when it is done.
 */
export const PROTECTED = /firstmate|(?:^|[^a-z0-9])chief(?:-uncensored|-sweep)?$|dashboard|alert|p2b|links|youtube|bake-?off|ibkr/i;

/** Long-lived helpers every idle omp keeps as children; anything else below omp is real work. */
const HELPER = [
  /jev-browser\/bridge\.py mcp/,
  /context-mode\/server\.bundle\.mjs/,
  /__omp_worker_(daemon(?:_broker)?|js_eval_process)/,
  /\btsc\b.*--lsp/,
  /omp-python-runner-\d+\/runner-/,
  /language-server|--stdio/,
];

type PsRow = { pid: number; ppid: number; name: string; args: string };

function baseName(token: string): string {
  const idx = token.lastIndexOf("/");
  return idx >= 0 ? token.slice(idx + 1) : token;
}

/**
 * Structural check for an `mc-isolate` launcher invocation (`python3 [-flags] .../mc_isolate.py [exec|...]`).
 * Rejects `-c`/`-m` python invocations and arbitrary scripts whose arguments merely mention `mc_isolate.py`.
 */
export function isMcIsolateCommand(tokens: string[]): boolean {
  const clean = tokens.map((t) => t.trim()).filter(Boolean);
  if (!clean.length) return false;
  const exe = baseName(clean[0]!);
  if (/^(?:fm|mc)[-_]isolate(?:\.py)?$/.test(exe)) {
    const next = clean[1];
    return !next || next === "exec" || next.startsWith("-");
  }
  if (!/^python3(?:\.\d+)?$/.test(exe)) return false;

  for (let i = 1; i < clean.length; i++) {
    const t = clean[i]!;
    if (t === "-W" || t === "-X") {
      if (i + 1 >= clean.length) return false;
      i++;
      continue;
    }
    if (/^-[WX]\S+$/.test(t)) continue;
    if (/^-[sEuBOIqvbdP]+$/.test(t)) continue;
    if (t.startsWith("-")) return false;
    if (!/(?:^|\/)(?:fm|mc)[-_]isolate(?:\.py)?$/.test(t)) return false;
    const next = clean[i + 1];
    if (next && next !== "exec" && !next.startsWith("-")) return false;
    return true;
  }
  return false;
}

function isHelperProc(p: PsRow): boolean {
  return HELPER.some((h) => h.test(p.args));
}

function isBwrapProc(p: PsRow): boolean {
  if (p.name === "bwrap") return true;
  const first = p.args.trimStart().split(/\s+/)[0] ?? "";
  return baseName(first) === "bwrap";
}

function isOmpProc(p: PsRow): boolean {
  if (isHelperProc(p)) return false;
  if (p.name === "omp") return true;
  const first = p.args.trimStart().split(/\s+/)[0] ?? "";
  return baseName(first) === "omp";
}

/**
 * True when the pane runs anything besides its shell, omp, an idle mc-isolate (python3 -> bwrap -> omp)
 * wrapper chain, and omp's long-lived helpers. Unknown input counts as busy (never close what we cannot see).
 * Pure; exported for tests.
 */
export function paneBusy(processInfoRaw: string, ps: string): boolean {
  let info: { shell_pid?: number; foreground_processes?: { name?: string; argv?: string[] }[] } | undefined;
  try {
    info = (JSON.parse(processInfoRaw) as { result?: { process_info?: typeof info } }).result?.process_info;
  } catch {
    return true;
  }
  if (!info?.shell_pid) return true;

  const rows: PsRow[] = [];
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]!, args: m[4] ?? "" });
  }
  if (!rows.length) return true;
  const kids = (pid: number) => rows.filter((r) => r.ppid === pid);

  let verifiedMcIsolate = false;
  let verifiedBwrap = false;

  const checkOmpChildren = (ompPid: number): boolean => {
    // Direct children of omp must be long-lived helpers; traversal stops at helper nodes.
    for (const p of kids(ompPid)) {
      if (!isHelperProc(p)) return true;
    }
    return false;
  };

  for (const c of kids(info.shell_pid)) {
    if (isOmpProc(c)) {
      if (checkOmpChildren(c.pid)) return true;
      continue;
    }
    if (isMcIsolateCommand(c.args.trim().split(/\s+/))) {
      verifiedMcIsolate = true;
      let sawOmp = false;
      const visited = new Set<number>([c.pid]);
      const walkWrapper = (node: PsRow, depth: number, insideBwrap: boolean): boolean => {
        if (depth > 4) return true;
        for (const child of kids(node.pid)) {
          if (visited.has(child.pid)) return true;
          visited.add(child.pid);
          if (isBwrapProc(child)) {
            verifiedBwrap = true;
            if (walkWrapper(child, depth + 1, true)) return true;
          } else if (insideBwrap && isHelperProc(child)) {
            // Daemonized OMP helpers reparent to PID 1 (inner bwrap) under --unshare-pid; stop at helper node.
            continue;
          } else if (isOmpProc(child)) {
            sawOmp = true;
            if (checkOmpChildren(child.pid)) return true;
          } else {
            return true;
          }
        }
        return false;
      };
      if (walkWrapper(c, 0, false)) return true;
      if (!sawOmp) return true;
      continue;
    }
    return true; // another job under the shell
  }

  const fg = info.foreground_processes ?? [];
  for (const p of fg) {
    const name = p.name ?? "";
    if (/^(bash|zsh|sh|fish|omp)$/.test(name)) continue;
    if (/^python3(?:\.\d+)?$/.test(name)) {
      if (verifiedMcIsolate && Array.isArray(p.argv) && isMcIsolateCommand(p.argv)) continue;
      return true;
    }
    if (name === "bwrap") {
      const arg0 = Array.isArray(p.argv) && p.argv.length > 0 ? p.argv[0]! : "";
      if (verifiedBwrap && (!arg0 || baseName(arg0) === "bwrap")) continue;
      return true;
    }
    return true;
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

export type TrackerCard = {
  id?: string;
  s?: string;
  job?: string;
  q?: string;
  src?: string;
  l?: string;
  n?: string;
  t?: string;
  answers?: unknown;
};

const CARD_ID_PLACEHOLDERS: Record<string, true> = {
  none: true,
  null: true,
  na: true,
  "n/a": true,
  tbd: true,
  todo: true,
  unknown: true,
  card: true,
  id: true,
};

/**
 * Extract deduplicated lowercase card IDs from channel message text:
 * `Card: \`<id>\``, `Card: <id>`, `?item=<id>`, `item:<id>`, and `mc receipt <id>`.
 */
export function extractCardIds(texts: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const patterns = [
    /(?:^|[\s(*\-\[])(?:\*\*)?Card:(?:\*\*)?\s*(?:\*\*)?`?([a-z0-9][a-z0-9_-]{1,80})`?(?:\*\*)?(?=$|[\s.,;:)\]"`·|*])/gim,
    /[?&]item=([a-z0-9][a-z0-9_-]{1,80})(?=$|[^a-z0-9_-])/gi,
    /(?<![=\w-])item:([a-z0-9][a-z0-9_-]{1,80})(?=$|[^a-z0-9_-])/gi,
    /\bmc\s+receipt\s+([a-z0-9][a-z0-9_-]{1,80})(?=$|[\s.,;:)\]"`])/gi,
  ];
  for (const text of texts) {
    if (!text) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      for (const m of text.matchAll(re)) {
        const id = m[1]!.toLowerCase();
        if (CARD_ID_PLACEHOLDERS[id] || seen.has(id)) continue;
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/** Extract searchable string fields from a tracker card, including structured `answers`. */
export function extractCardTexts(card: TrackerCard): string[] {
  const out: string[] = [];
  if (card.l) out.push(card.l);
  if (card.n) out.push(card.n);
  if (card.q) out.push(card.q);
  if (card.src) out.push(card.src);
  if (typeof card.answers === "string" && card.answers) {
    out.push(card.answers);
  } else if (card.answers !== undefined && card.answers !== null) {
    try {
      const s = JSON.stringify(card.answers);
      if (s && s !== "[]" && s !== "{}") out.push(s);
    } catch {
      // ignore unserializable answers
    }
  }
  return out;
}

export type MatchTarget = {
  slug: string;
  channelId: string;
  paneId?: string;
  tabId?: string;
  texts?: string[];
  /** Threads of the channel: a card that links only a thread belongs to its channel too. */
  threadIds?: string[];
};

/** Match Chief tracker cards linked to this channel, its threads, slug, pane, tab, or message-embedded card IDs. */
export function matchTrackerItems(
  items: TrackerCard[],
  target: MatchTarget,
): { matched: TrackerCard[]; allDone: boolean; anyOpen: boolean } {
  const plain = target.slug.replace(/^[^a-z0-9]+-/i, "");
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const paneRe = target.paneId ? new RegExp(`(?:^|[^A-Za-z0-9_-])${esc(target.paneId)}(?:$|[^A-Za-z0-9_-])`) : null;
  const plainRe = plain ? new RegExp(`(?:^|[^a-z0-9-])${esc(plain)}(?:$|[^a-z0-9-])`, "i") : null;
  const msgCardIds = new Set(extractCardIds(target.texts ?? []));
  const matched = items.filter((i) => {
    if (paneRe && i.job && paneRe.test(i.job)) return true;
    if (target.tabId && i.job && i.job === target.tabId) return true;
    if (i.id && msgCardIds.has(i.id.toLowerCase())) return true;
    const raw = JSON.stringify(i);
    if (target.channelId && raw.includes(target.channelId)) return true;
    if (target.threadIds?.some((t) => raw.includes(t))) return true;
    if (plain && (i.id === plain || (plainRe && plainRe.test(raw)))) return true;
    return false;
  });
  const anyOpen = matched.some((i) => !DONE_CARD_STATES[(i.s ?? "").toLowerCase()]);
  const allDone = matched.length > 0 && !anyOpen;
  return { matched, allDone, anyOpen };
}

/** True when a not-done Chief tracker item names this channel (slug, id, or message card IDs). */
export function trackerOpen(items: TrackerCard[], slug: string, channelId: string, texts?: string[]): boolean {
  return matchTrackerItems(items, { slug, channelId, texts }).anyOpen;
}

/** `kept`: idle, but a matching tracker card is open. Never offered for archive, never closed (owner 2026-12-26). */
export type Verdict = { kind: "finished" | "unsure" | "active" | "protected" | "kept"; reason: string };

/** The not-done cards of a match, as "`id` (state)", at most `max` of them. */
export function describeOpenCards(matched: TrackerCard[], max = 3): string {
  const open = matched.filter((i) => !DONE_CARD_STATES[(i.s ?? "").toLowerCase()]);
  const names = open.slice(0, max).map((i) => `\`${i.id ?? "?"}\` (${i.s || "no state"})`);
  return names.join(", ") + (open.length > max ? ` +${open.length - max}` : "");
}

/**
 * Owner 2026-12-26 (msg 1450000001681915904, card idle-ask-skip-open-items): "Never suggest destroying or archiving
 * idle channels if there is a open item for it". Judges the card match itself: `classify` returns its first reason
 * only, so a busy tab or an owner message hides the open item there. `items` null = tracker unreadable: also kept.
 */
export function keepOpenItem(v: Verdict, items: TrackerCard[] | null, target: MatchTarget): Verdict {
  if (v.kind !== "unsure" && v.kind !== "finished") return v;
  if (!items) return { kind: "kept", reason: "kept: tracker unreadable, open items unknown" };
  const m = matchTrackerItems(items, target);
  return m.anyOpen ? { kind: "kept", reason: `kept: open item ${describeOpenCards(m.matched)}` } : v;
}

/** The channels the owner menu may offer: unsure (never `kept`), readable, not asked about in the last week. */
export function idleAskCandidates<T extends { v: Verdict; e: { channelId: string } }>(results: T[], askState: Record<string, number>, now: number): T[] {
  return results
    .filter((x) => x.v.kind === "unsure" && x.v.reason !== "channel messages unreadable" && dueForAsk(askState[x.e.channelId], now))
    .slice(0, MAX_IDLE_ARCHIVE_CHANNELS);
}


export function classify(a: {
  name: string; idleMs: number; thresholdMs: number; lastFromOwner: boolean; lastText: string;
  agentStatus: string | null; busy: boolean; ended: boolean | null; openTrackerItem?: boolean;
}): Verdict {
  if (PROTECTED.test(a.name)) return { kind: "protected", reason: "owner never-close list" };
  if (a.idleMs < a.thresholdMs) return { kind: "active", reason: "under the idle threshold" };
  if (a.agentStatus === "working" || a.agentStatus === "blocked") return { kind: "unsure", reason: `agent is ${a.agentStatus}` };
  if (a.busy) return { kind: "unsure", reason: "a process still runs in the tab" };
  if (a.lastFromOwner) return { kind: "unsure", reason: "last message is from the owner (no reply)" };
  if (a.openTrackerItem) return { kind: "unsure", reason: "Chief tracker has an open item for it" };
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
export type CiStatus = "green" | "failed" | "pending" | "missing" | "unknown";
export type PrMrCheck = { state: PrMrState; draft: boolean; ci: CiStatus; reason?: string };
export type PrMrVerifier = (ref: PrMrRef) => Promise<PrMrCheck>;

export type ParsedGitRemote = { kind: "gh" | "gl"; repo: string; webBase: string };

const LOCAL_GITLAB_HOSTS: Record<string, true> = {
  "127.0.0.1": true,
  localhost: true,
  "gitlab-rig": true,
  "omarchy-rig": true,
  "omarchy-rig.example-tailnet.ts.net": true,
};

function isAllowedGitLabHost(host: string, gitlabWebBase?: string): boolean {
  const h = host.toLowerCase();
  if (LOCAL_GITLAB_HOSTS[h]) return true;
  if (gitlabWebBase) {
    try {
      if (new URL(gitlabWebBase).hostname.toLowerCase() === h) return true;
    } catch {
      // ignore invalid base
    }
  }
  return false;
}

/**
 * Pure git remote URL parser supporting GitHub (HTTPS/SSH) and local GitLab (HTTP/HTTPS, SCP SSH, ssh://).
 * Non-GitHub, non-local-GitLab hosts return null.
 */
function isValidRepoSlug(kind: "gh" | "gl", repo: string): boolean {
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(repo)) return false;
  const segments = repo.split("/");
  if (kind === "gh" && segments.length !== 2) return false;
  return !segments.some((s) => s === "." || s === ".." || s.startsWith("-"));
}

export function parseGitRemote(remoteUrl?: string, gitlabWebBase = "http://127.0.0.1:8080"): ParsedGitRemote | null {
  if (!remoteUrl) return null;
  const clean = remoteUrl.trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!clean) return null;

  const gh = clean.match(/^(?:https?:\/\/(?:[^@/\s]+@)?|ssh:\/\/(?:[^@/\s]+@)?|[^@/\s]+@)?github\.com(?::\d+)?[:/]([\w.-]+\/[\w.-]+)$/i);
  if (gh && isValidRepoSlug("gh", gh[1]!)) return { kind: "gh", repo: gh[1]!, webBase: "https://github.com" };

  const glHttp = clean.match(/^(https?:\/\/[^/\s]+)\/([\w.-]+(?:\/[\w.-]+)+)$/i);
  if (glHttp) {
    try {
      const u = new URL(glHttp[1]!);
      if (isAllowedGitLabHost(u.hostname, gitlabWebBase) && isValidRepoSlug("gl", glHttp[2]!)) {
        return { kind: "gl", repo: glHttp[2]!, webBase: u.origin };
      }
    } catch {
      return null;
    }
    return null;
  }

  const glSshUrl = clean.match(/^ssh:\/\/(?:[^@/\s]+@)?([^:/\s]+)(?::\d+)?\/([\w.-]+(?:\/[\w.-]+)+)$/i);
  if (glSshUrl && isAllowedGitLabHost(glSshUrl[1]!, gitlabWebBase) && isValidRepoSlug("gl", glSshUrl[2]!)) {
    return { kind: "gl", repo: glSshUrl[2]!, webBase: gitlabWebBase.replace(/\/+$/, "") };
  }

  const glScp = clean.match(/^(?:[^@/\s]+@)?([^:/\s]+):([\w.-]+(?:\/[\w.-]+)+)$/);
  if (glScp && isAllowedGitLabHost(glScp[1]!, gitlabWebBase) && isValidRepoSlug("gl", glScp[2]!)) {
    return { kind: "gl", repo: glScp[2]!, webBase: gitlabWebBase.replace(/\/+$/, "") };
  }

  return null;
}

export function prMrKey(ref: Pick<PrMrRef, "kind" | "repo" | "number"> & { url?: string }): string {
  if (ref.kind === "gl" && ref.url) {
    try {
      const origin = new URL(ref.url).origin.toLowerCase();
      return `gl:${origin}:${ref.repo.toLowerCase()}#${ref.number}`;
    } catch {
      return `gl:invalid:${ref.repo.toLowerCase()}#${ref.number}`;
    }
  }
  return `${ref.kind}:${ref.repo.toLowerCase()}#${ref.number}`;
}

/** Deduplicate PR/MR refs preserving first-seen order. */
export function dedupePrMrRefs(refs: PrMrRef[]): PrMrRef[] {
  const seen = new Set<string>();
  const out: PrMrRef[] = [];
  for (const r of refs) {
    const key = prMrKey(r);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/** Extract deduplicated GitHub PR and GitLab MR references from text snippets. */
export function extractPrMrRefs(texts: string[]): PrMrRef[] {
  const refs: PrMrRef[] = [];
  const ghRe = /https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/gi;
  const glRe = /https?:\/\/[^/\s]+\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d+)/gi;
  for (const text of texts) {
    if (!text) continue;
    for (const m of text.matchAll(ghRe)) {
      refs.push({ kind: "gh", repo: m[1]!, number: Number(m[2]), url: m[0]! });
    }
    for (const m of text.matchAll(glRe)) {
      refs.push({ kind: "gl", repo: m[1]!, number: Number(m[2]), url: m[0]! });
    }
  }
  return dedupePrMrRefs(refs);
}

/** Infer a PR/MR reference from a channel slug/tab (e.g. `finish-pr-420`, `pr411-finish`) and its git origin remote URL. */
export function inferPrMrFromSlug(slug: string, remoteUrl?: string, gitlabWebBase = "http://127.0.0.1:8080"): PrMrRef | null {
  const remote = parseGitRemote(remoteUrl, gitlabWebBase);
  if (!remote) return null;
  const numMatch = slug.match(/(?:^|[^a-z0-9])(?:pr|mr)[-_# ]?(\d+)(?:$|[^0-9])/i);
  if (!numMatch) return null;
  const number = Number(numMatch[1]);
  if (!Number.isInteger(number) || number <= 0) return null;
  if (remote.kind === "gh") {
    return { kind: "gh", repo: remote.repo, number, url: `${remote.webBase}/${remote.repo}/pull/${number}` };
  }
  return { kind: "gl", repo: remote.repo, number, url: `${remote.webBase}/${remote.repo}/-/merge_requests/${number}` };
}

export type GitHubRollupItem = {
  __typename?: "CheckRun" | "StatusContext" | string;
  id?: number;
  name?: string | null;
  workflowName?: string | null;
  context?: string | null;
  status?: string | null;
  conclusion?: string | null;
  state?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  created_at?: string | null;
};

function parseTs(v?: string | null): number {
  if (!v) return 0;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}

function isStatusContextItem(item: GitHubRollupItem): boolean {
  if (item.__typename === "StatusContext") return true;
  if (item.__typename === "CheckRun") return false;
  return !item.name && typeof item.context === "string";
}

function isPendingRollupItem(item: GitHubRollupItem): boolean {
  if (isStatusContextItem(item)) {
    const st = (item.state ?? "").toUpperCase();
    return st === "PENDING" || st === "EXPECTED";
  }
  return (item.status ?? "").toUpperCase() !== "COMPLETED";
}

function isGreenRollupItem(item: GitHubRollupItem): boolean {
  if (isStatusContextItem(item)) {
    return (item.state ?? "").toUpperCase() === "SUCCESS";
  }
  if ((item.status ?? "").toUpperCase() !== "COMPLETED") return false;
  const c = (item.conclusion ?? "").toUpperCase();
  return c === "SUCCESS" || c === "SKIPPED" || c === "NEUTRAL";
}

type IndexedRollup = { item: GitHubRollupItem; idx: number };

function isNewerRollup(cand: IndexedRollup, prev: IndexedRollup): boolean {
  const cId = cand.item.id;
  const pId = prev.item.id;
  if (typeof cId === "number" && Number.isInteger(cId) && cId > 0 && typeof pId === "number" && Number.isInteger(pId) && pId > 0 && cId !== pId) {
    return cId > pId;
  }
  const cCompleted = parseTs(cand.item.completedAt ?? cand.item.completed_at);
  const pCompleted = parseTs(prev.item.completedAt ?? prev.item.completed_at);
  const cStarted = parseTs(cand.item.startedAt ?? cand.item.started_at ?? cand.item.createdAt ?? cand.item.created_at);
  const pStarted = parseTs(prev.item.startedAt ?? prev.item.started_at ?? prev.item.createdAt ?? prev.item.created_at);
  const cPending = isPendingRollupItem(cand.item);
  const pPending = isPendingRollupItem(prev.item);

  if (cPending && !pPending) {
    if (cStarted > 0 && pStarted > 0) return cStarted >= pStarted;
    if (cStarted === 0) return cand.idx > prev.idx;
  }
  if (!cPending && pPending) {
    if (cStarted > 0 && pStarted > 0) return cStarted > pStarted;
    if (pStarted === 0) return false;
  }

  const cTs = Math.max(cCompleted, cStarted);
  const pTs = Math.max(pCompleted, pStarted);
  if (cTs !== pTs) return cTs > pTs;
  return cand.idx > prev.idx;
}

/**
 * Evaluate GitHub Check Runs and Commit Statuses (from `gh pr view --json statusCheckRollup` or REST endpoints).
 * Deduplicates by check name keeping the latest entry, failing closed on empty/unnamed/pending/failing checks.
 */
export function evaluateGitHubStatusCheckRollup(items: GitHubRollupItem[]): { ci: CiStatus; cancelledOnly: boolean } {
  if (!Array.isArray(items) || items.length === 0) return { ci: "missing", cancelledOnly: false };

  const latest = new Map<string, IndexedRollup>();
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item || typeof item !== "object") return { ci: "unknown", cancelledOnly: false };
    const isCtx = isStatusContextItem(item);
    const rawName = isCtx ? item.context : item.name;
    if (typeof rawName !== "string" || !rawName.trim()) {
      return { ci: "unknown", cancelledOnly: false };
    }
    const key = isCtx
      ? `ctx:${rawName.trim()}`
      : `run:${typeof item.workflowName === "string" ? item.workflowName.trim() : ""}:${rawName.trim()}`;
    const entry: IndexedRollup = { item, idx };
    const prev = latest.get(key);
    if (!prev || isNewerRollup(entry, prev)) latest.set(key, entry);
  }

  if (latest.size === 0) return { ci: "missing", cancelledOnly: false };

  const failed: GitHubRollupItem[] = [];
  for (const { item } of latest.values()) {
    if (isPendingRollupItem(item)) return { ci: "pending", cancelledOnly: false };
    if (!isGreenRollupItem(item)) failed.push(item);
  }

  if (failed.length === 0) return { ci: "green", cancelledOnly: false };
  const cancelledOnly = failed.every((it) => !isStatusContextItem(it) && (it.conclusion ?? "").toUpperCase() === "CANCELLED");
  return { ci: "failed", cancelledOnly };
}

/** Map GitLab `head_pipeline.status` to normalized `CiStatus` (fail closed on missing or unrecognized). */
export function mapGitLabPipelineStatus(status?: string | null): CiStatus {
  if (!status) return "missing";
  const s = status.toLowerCase();
  if (s === "success") return "green";
  if (s === "running" || s === "pending" || s === "created" || s === "waiting_for_resource" || s === "preparing" || s === "scheduled") return "pending";
  if (s === "failed" || s === "canceled" || s === "canceling" || s === "manual" || s === "skipped") return "failed";
  return "unknown";
}

/** True ONLY when the PR/MR is completely submitted (non-draft), merged (not closed-unmerged), and CI-green. */
export function isPrMrVerifiedMerged(check: PrMrCheck): boolean {
  return check.draft === false && check.state === "merged" && check.ci === "green";
}

/** Human-readable hold reason when a PR/MR fails `isPrMrVerifiedMerged`. */
export function describePrMrHold(ref: PrMrRef, check: PrMrCheck): string {
  const tag = `${ref.kind === "gh" ? "PR" : "MR"} #${ref.number}`;
  if (check.draft) return `${tag} is still a draft`;
  if (check.state === "open") return `${tag} is still open`;
  if (check.state === "closed") return `${tag} was closed without merging`;
  if (check.state !== "merged") return `${tag} state is unreadable${check.reason ? ` (${check.reason})` : ""}`;
  if (check.ci === "pending") return `${tag} CI checks are still running`;
  if (check.ci === "failed") return `${tag} CI checks failed`;
  if (check.ci === "missing") return `${tag} has no verified CI checks`;
  return `${tag} CI status is unreadable${check.reason ? ` (${check.reason})` : ""}`;
}

export type ExecResult = { ok: boolean; stdout: string };
export type ExecRunner = (cmd: string[], timeoutMs: number) => Promise<ExecResult>;
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const defaultExec: ExecRunner = async (cmd, timeoutMs) => {
  let kill: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore" });
    kill = setTimeout(() => {
      timedOut = true;
      try { p.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    const [stdout, exitCode] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    return { ok: !timedOut && exitCode === 0, stdout };
  } catch {
    return { ok: false, stdout: "" };
  } finally {
    clearTimeout(kill);
  }
};

function getGitLabConfig(): { api: string; tokenFile: string; apiOrigin: string } | null {
  const api = (process.env.OMP_GITLAB_API ?? "http://127.0.0.1:8080/api/v4").replace(/\/+$/, "");
  const tokenFile = process.env.OMP_GITLAB_TOKEN_FILE ?? join(homedir(), ".config", "gitlab-rig", "token");
  try {
    const u = new URL(api);
    return { api, tokenFile, apiOrigin: u.origin };
  } catch {
    return null;
  }
}

async function gitlabGetJson(
  path: string,
  refUrl?: string,
  deps?: { fetchFn?: FetchLike; readToken?: () => string },
): Promise<{ ok: boolean; data: unknown }> {
  const cfg = getGitLabConfig();
  if (!cfg) return { ok: false, data: null };
  if (refUrl !== undefined) {
    try {
      const ru = new URL(refUrl);
      if (ru.origin !== cfg.apiOrigin && !isAllowedGitLabHost(ru.hostname, cfg.apiOrigin)) {
        return { ok: false, data: null };
      }
    } catch {
      return { ok: false, data: null };
    }
  }
  try {
    const tok = (deps?.readToken ? deps.readToken() : readFileSync(cfg.tokenFile, "utf8")).trim();
    if (!tok) return { ok: false, data: null };
    const fetchFn = deps?.fetchFn ?? globalThis.fetch;
    const r = await fetchFn(`${cfg.api}${path}`, {
      headers: { "PRIVATE-TOKEN": tok },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) return { ok: false, data: null };
    return { ok: true, data: await r.json() };
  } catch {
    return { ok: false, data: null };
  }
}

const SKIP_BRANCHES: Record<string, true> = { "": true, HEAD: true, main: true, master: true, develop: true, trunk: true };

/**
 * Look up associated GitHub PRs or local GitLab MRs for a checked-out git branch.
 * Skips shared/default branches; returns `{ lookupFailed: true }` on API/command failures so callers fail closed.
 */
export async function findPrMrByBranch(
  params: { remoteUrl?: string; branch?: string; gitlabWebBase?: string },
  deps?: { exec?: ExecRunner; fetchFn?: FetchLike; readToken?: () => string },
): Promise<{ refs: PrMrRef[]; lookupFailed: boolean }> {
  const branch = (params.branch ?? "").trim();
  if (!branch || SKIP_BRANCHES[branch]) return { refs: [], lookupFailed: false };
  const remote = parseGitRemote(params.remoteUrl, params.gitlabWebBase);
  if (!remote) return { refs: [], lookupFailed: false };

  if (remote.kind === "gh") {
    const exec = deps?.exec ?? defaultExec;
    const res = await exec(
      ["gh", "pr", "list", "--repo", remote.repo, "--state", "all", "--head", branch, "--json", "number,url"],
      15_000,
    );
    if (!res.ok) return { refs: [], lookupFailed: true };
    try {
      const arr = JSON.parse(res.stdout) as { number?: number; url?: string }[];
      if (!Array.isArray(arr)) return { refs: [], lookupFailed: true };
      const refs: PrMrRef[] = [];
      for (const item of arr) {
        if (typeof item.number === "number" && Number.isInteger(item.number) && item.number > 0) {
          refs.push({
            kind: "gh",
            repo: remote.repo,
            number: item.number,
            url: item.url || `${remote.webBase}/${remote.repo}/pull/${item.number}`,
          });
        }
      }
      return { refs: dedupePrMrRefs(refs), lookupFailed: false };
    } catch {
      return { refs: [], lookupFailed: true };
    }
  }

  const res = await gitlabGetJson(
    `/projects/${encodeURIComponent(remote.repo)}/merge_requests?state=all&source_branch=${encodeURIComponent(branch)}`,
    remote.webBase,
    deps,
  );
  if (!res.ok || !Array.isArray(res.data)) return { refs: [], lookupFailed: true };
  const refs: PrMrRef[] = [];
  for (const item of res.data as { iid?: number; web_url?: string }[]) {
    if (typeof item.iid === "number" && Number.isInteger(item.iid) && item.iid > 0) {
      refs.push({
        kind: "gl",
        repo: remote.repo,
        number: item.iid,
        url: item.web_url || `${remote.webBase}/${remote.repo}/-/merge_requests/${item.iid}`,
      });
    }
  }
  return { refs: dedupePrMrRefs(refs), lookupFailed: false };
}

const VALID_SHA_RE = /^[0-9a-f]{40}$/i;

async function fetchGitHubCommitCi(
  repo: string,
  sha: string,
  exec: ExecRunner,
): Promise<{ ci: CiStatus; cancelledOnly: boolean }> {
  if (!VALID_SHA_RE.test(sha)) return { ci: "unknown", cancelledOnly: false };
  const items: GitHubRollupItem[] = [];
  let totalCount: number | null = null;
  for (let page = 1; page <= 5; page++) {
    const r = await exec(["gh", "api", `repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`], 15_000);
    if (!r.ok) return { ci: "unknown", cancelledOnly: false };
    try {
      const d = JSON.parse(r.stdout) as { total_count?: number; check_runs?: GitHubRollupItem[] };
      if (!Array.isArray(d.check_runs)) return { ci: "unknown", cancelledOnly: false };
      if (typeof d.total_count === "number") totalCount = d.total_count;
      for (const run of d.check_runs) items.push({ ...run, __typename: "CheckRun" });
      if (d.check_runs.length < 100) break;
    } catch {
      return { ci: "unknown", cancelledOnly: false };
    }
  }
  if (totalCount !== null && totalCount > items.length) {
    return { ci: "unknown", cancelledOnly: false }; // truncated check-runs: fail closed
  }

  const st = await exec(["gh", "api", `repos/${repo}/commits/${sha}/status?per_page=100`], 15_000);
  if (!st.ok) return { ci: "unknown", cancelledOnly: false };
  try {
    const d = JSON.parse(st.stdout) as { total_count?: number; statuses?: GitHubRollupItem[] };
    if (!d || typeof d !== "object" || Array.isArray(d)) return { ci: "unknown", cancelledOnly: false };
    const statuses = Array.isArray(d.statuses) ? d.statuses : [];
    if (typeof d.total_count === "number" && d.total_count > statuses.length) {
      return { ci: "unknown", cancelledOnly: false }; // truncated commit statuses: fail closed
    }
    for (const s of statuses) items.push({ ...s, __typename: "StatusContext" });
  } catch {
    return { ci: "unknown", cancelledOnly: false };
  }

  return evaluateGitHubStatusCheckRollup(items);
}

/**
 * Verify a GitHub PR or local GitLab MR for submitted (non-draft) + merged + green CI.
 * Fails closed (`unknown` / `missing` / `failed` / `pending`) on any incomplete or unreadable signal.
 */

export async function verifyPrMrState(
  ref: PrMrRef,
  deps?: { exec?: ExecRunner; fetchFn?: FetchLike; readToken?: () => string },
): Promise<PrMrCheck> {
  if (!Number.isInteger(ref.number) || ref.number <= 0 || !isValidRepoSlug(ref.kind, ref.repo)) {
    return { state: "unknown", draft: false, ci: "unknown", reason: "invalid PR/MR reference" };
  }

  if (ref.kind === "gh") {
    const exec = deps?.exec ?? defaultExec;
    const res = await exec(
      [
        "gh", "pr", "view", String(ref.number), "-R", ref.repo,
        "--json", "isDraft,state,mergedAt,headRefOid,mergeCommit,statusCheckRollup",
      ],
      15_000,
    );
    if (!res.ok) return { state: "unknown", draft: false, ci: "unknown", reason: "gh pr view failed" };
    let d: {
      isDraft?: boolean;
      state?: string;
      mergedAt?: string | null;
      headRefOid?: string | null;
      mergeCommit?: { oid?: string | null } | null;
      statusCheckRollup?: GitHubRollupItem[];
    };
    try {
      const parsed: unknown = JSON.parse(res.stdout);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { state: "unknown", draft: false, ci: "unknown", reason: "gh pr view invalid payload" };
      }
      d = parsed as typeof d;
    } catch {
      return { state: "unknown", draft: false, ci: "unknown", reason: "gh pr view parse error" };
    }

    const rawState = (d.state ?? "").toUpperCase();
    const isMerged = rawState === "MERGED" || Boolean(d.mergedAt);
    const state: PrMrState = isMerged ? "merged" : rawState === "CLOSED" ? "closed" : rawState === "OPEN" ? "open" : "unknown";
    if (d.isDraft === true) {
      return { state, draft: true, ci: "unknown", reason: "draft PR" };
    }
    if (state !== "merged") {
      return { state, draft: false, ci: "unknown", reason: state === "closed" ? "closed without merge" : state === "open" ? "open PR" : "unknown PR state" };
    }

    const headEval = evaluateGitHubStatusCheckRollup(Array.isArray(d.statusCheckRollup) ? d.statusCheckRollup : []);
    if (headEval.ci === "green") {
      return { state: "merged", draft: false, ci: "green" };
    }

    // Fallback to mergeCommit.oid ONLY when headRefOid lacked checks or failed strictly due to superseded CANCELLED runs
    // (e.g. `ci-gate (draft)`), never to mask real test failures or pending checks.
    const mergeOid = d.mergeCommit?.oid ?? "";
    if (mergeOid && VALID_SHA_RE.test(mergeOid) && (headEval.ci === "missing" || (headEval.ci === "failed" && headEval.cancelledOnly))) {
      const mergeEval = await fetchGitHubCommitCi(ref.repo, mergeOid, exec);
      if (mergeEval.ci === "green") {
        return { state: "merged", draft: false, ci: "green" };
      }
      if (mergeEval.ci === "unknown") {
        return { state: "merged", draft: false, ci: "unknown", reason: "merge commit CI unreadable" };
      }
    }

    return { state: "merged", draft: false, ci: headEval.ci };
  }

  const res = await gitlabGetJson(`/projects/${encodeURIComponent(ref.repo)}/merge_requests/${ref.number}`, ref.url, deps);
  if (!res.ok || !res.data || typeof res.data !== "object") {
    return { state: "unknown", draft: false, ci: "unknown", reason: "GitLab MR API failed" };
  }
  const d = res.data as { state?: string; draft?: boolean; work_in_progress?: boolean; head_pipeline?: { status?: string | null } | null };
  const draft = d.draft === true || d.work_in_progress === true;
  const state: PrMrState = d.state === "merged" ? "merged" : d.state === "closed" ? "closed" : d.state === "opened" ? "open" : "unknown";
  if (draft) return { state, draft: true, ci: "unknown", reason: "draft MR" };
  if (state !== "merged") return { state, draft: false, ci: "unknown" };
  const ci = mapGitLabPipelineStatus(d.head_pipeline?.status);
  return { state: "merged", draft: false, ci };
}

/** Run an async mapper over items with bounded concurrency (default 3). */
async function mapBounded<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Unified post-`classify` gate for both `unsure` and `finished` idle channels.
 * - Preserves all safety holds: protected channels, working/blocked agents, busy panes, open asks, open cards.
 * - Whenever any associated PR/MR exists (messages, matched cards, slug, or git branch), requires ALL of them
 *   to satisfy non-draft + merged + CI-green before returning `finished` (even if `verdict` was `finished` or
 *   all matched cards are `done`).
 * - Fails closed to `unsure` on open, draft, closed-unmerged, failing/pending/missing/unreadable CI, or branch lookup failure.
 */
export async function crossCheckUnsure(a: {
  verdict: Verdict;
  name: string;
  channelId: string;
  paneId?: string;
  tabId?: string;
  agentStatus: string | null;
  busy?: boolean;
  hasOpenAsk: boolean;
  trackerItems: TrackerCard[];
  texts: string[];
  remoteUrl?: string;
  gitlabWebBase?: string;
  branchPrMrRefs?: PrMrRef[];
  branchLookupFailed?: boolean;
  verifyPrMr?: PrMrVerifier;
}): Promise<Verdict> {
  if (a.verdict.kind === "protected" || a.verdict.kind === "active") return a.verdict;
  if (PROTECTED.test(a.name)) return { kind: "protected", reason: "owner never-close list" };
  if (a.hasOpenAsk) return { kind: "unsure", reason: "channel has an open unanswered ask menu" };
  if (a.agentStatus === "working" || a.agentStatus === "blocked") {
    return a.verdict.kind === "unsure" ? a.verdict : { kind: "unsure", reason: `agent is ${a.agentStatus}` };
  }
  if (a.busy === true) return { kind: "unsure", reason: "a process still runs in the tab" };

  const tracker = matchTrackerItems(a.trackerItems, {
    slug: a.name,
    channelId: a.channelId,
    paneId: a.paneId,
    tabId: a.tabId,
    texts: a.texts,
  });
  if (tracker.anyOpen) return { kind: "unsure", reason: "Chief tracker has an open item for it" };
  if (a.branchLookupFailed) return { kind: "unsure", reason: "cross-check hold: branch PR/MR lookup failed" };

  const cardTexts = tracker.matched.flatMap(extractCardTexts);
  const inferred = inferPrMrFromSlug(a.name, a.remoteUrl, a.gitlabWebBase);
  const refs = dedupePrMrRefs([
    ...extractPrMrRefs([...a.texts, ...cardTexts]),
    ...(inferred ? [inferred] : []),
    ...(a.branchPrMrRefs ?? []),
  ]);

  if (refs.length > 0) {
    const verifier = a.verifyPrMr ?? verifyPrMrState;
    const checks = await mapBounded(refs, 3, async (ref) => ({
      ref,
      check: await verifier(ref).catch((): PrMrCheck => ({ state: "unknown", draft: false, ci: "unknown", reason: "verifier error" })),
    }));
    const failed = checks.find((x) => !isPrMrVerifiedMerged(x.check));
    if (failed) {
      return { kind: "unsure", reason: `cross-check hold: ${describePrMrHold(failed.ref, failed.check)}` };
    }
    if (a.verdict.kind === "finished") return a.verdict;
    return {
      kind: "finished",
      reason: tracker.allDone
        ? "cross-check: card done and linked PR/MR is merged with green CI"
        : "cross-check: linked PR/MR is merged with green CI",
    };
  }

  if (a.verdict.kind === "finished") return a.verdict;
  if (tracker.allDone) {
    return { kind: "finished", reason: "cross-check: all matching Chief card(s) are done" };
  }

  return a.verdict;
}

/** Reserve room for "None, keep all" + auto-appended "✏️ Other" within MAX_OPT (25). */
export const MAX_IDLE_ARCHIVE_CHANNELS = 23;

const DISCORD_SNOWFLAKE_RE = /^\d{17,20}$/;

export interface IdleArchiveChannel {
  channelId: string;
  name: string;
  /** Optional concise context (card title, host, quiet duration, reason) appended after the channel link. */
  detail?: string;
}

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

function stripRecommendedTags(text: string): string {
  let out = text;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/\s*\(recommended\)/gi, "");
  } while (out !== prev);
  return out;
}

function truncateWord(text: string, maxChars: number): string {
  if (Array.from(text).length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, Math.max(0, maxChars));
  const cut = Array.from(text).slice(0, maxChars - 1).join("");
  const sp = cut.lastIndexOf(" ");
  const base = (sp > 0 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—([{]+$/, "");
  return `${base || cut}…`;
}

function sanitizeIdleDetail(raw: string | undefined, maxChars: number): string {
  if (!raw || maxChars < 4) return "";
  const cleaned = stripRecommendedTags(
    raw
      .replace(/https?:\/\/\S+/gi, "")
      .replace(/<[#@][!&]?\d+>/g, "")
      .replace(/[`*_~<>|]/g, "")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  return stripRecommendedTags(truncateWord(cleaned, maxChars)).trim();
}

function formatIdleFallbackName(rawName: string, maxChars: number): string {
  const clean = stripRecommendedTags(
    rawName
      .replace(/[`*_~<>|]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^#+/, "")
      .trim(),
  )
    .replace(/\s+/g, " ")
    .trim();
  const limit = Math.max(8, maxChars - 1);
  return `#${clean ? truncateWord(clean, limit) : "channel"}`;
}

/**
 * Build a batch-scoped idle-channel archive ask block.
 * - Every valid live channel option starts with a clickable Discord channel mention (`<#channelId>`) via
 *   `channelMention()`, falling back to `#<name>` if the ID is invalid or rejected by `setMentionCheck`.
 * - Optional `detail` is sanitized (no raw URLs, markdown/backticks, or `(recommended)` tags) and length-budgeted
 *   so every batch (up to 23 channels) fits inside a single Discord message (`<= 2000` chars).
 * - `id` is <= 40 chars (`idle-archive-YYYYMMDD-<sha6>`).
 * - `question` uses the `New question (...)` prefix so yesterday's answered batch never drops today's menu,
 *   while embedding `#<sha6>` so `dropRepeatedQuestions()` `openQ` still dedupes an identical open batch
 *   without colliding on distinct same-day batches of equal size.
 * - `gate: "deletion"` prevents `autoDecide()` from silently swallowing this timer-driven menu as `delegate`.
 */
export function buildIdleArchiveAskBlock(channels: IdleArchiveChannel[], now: number): IdleArchiveAskBlock {
  const batch = channels.slice(0, MAX_IDLE_ARCHIVE_CHANNELS);
  const isoDate = new Date(now).toISOString().slice(0, 10);
  const stamp = isoDate.replace(/-/g, "");
  const hash = createHash("sha1")
    .update(batch.map((c) => c.channelId.trim()).sort().join(","))
    .digest("hex")
    .slice(0, 6);

  // Keep the full rendered Discord ask message (framing + up to 23 options + None + Other + hint) <= 1,900 chars
  // so it never splits across messages (preserving menuQuestion, recoverLine, and withNote).
  const perLineBudget = Math.floor((1880 - 330) / Math.max(1, batch.length)) - 9;
  const fallbackCap = Math.min(90, Math.max(16, perLineBudget));
  const emitted = new Set<string>();

  const channelOptions = batch.map((c) => {
    const trimmedId = c.channelId.trim();
    const snowflake = DISCORD_SNOWFLAKE_RE.test(trimmedId) ? trimmedId : "";
    const fallback = formatIdleFallbackName(c.name, fallbackCap);
    const mention = channelMention(snowflake, fallback);
    const detailMax = Math.max(0, Math.min(60, perLineBudget - mention.length - 3));
    const detail = sanitizeIdleDetail(c.detail, detailMax);
    const base = detail ? `${mention} — ${detail}` : mention;
    let candidate = base;
    let count = 1;
    while (emitted.has(candidate)) {
      count++;
      const suffix = ` (#${count})`;
      candidate =
        base.length + suffix.length <= perLineBudget
          ? `${base}${suffix}`
          : `${truncateWord(base, Math.max(mention.length, perLineBudget - suffix.length))}${suffix}`;
    }
    emitted.add(candidate);
    return candidate;
  });

  return {
    questions: [
      {
        id: `idle-archive-${stamp}-${hash}`,
        question: `New question (not earlier idle-channel batches): Which of these ${batch.length} idle channel(s) (${isoDate} #${hash}) may I archive (and close their Herdr tabs when idle)?`,
        options: [...channelOptions, "None, keep all"],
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
