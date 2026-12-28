/**
 * Herdr/ps/JSONL parsers, channel naming/sorting, shell execution, and session transcript helpers.
 *
 * Extracted from `src/mirror.ts`. All public symbols remain re-exported from `src/mirror.ts`.
 */
import { spawn } from "node:child_process";
import { isChiefName } from "../core/chief.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { CHIEF_SESSION } from "../config.ts";
import { askInfo } from "../jobs/quickreply.ts";
import { emojiKey } from "../router/stackemoji.ts";
import type { LivePane, Machine, MirrorEntry, SessionEvent } from "./mirror-types.ts";

export const MAX_TAIL_BYTES = 1024 * 1024;
export const SSH_OPTS = [
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=5",
  "-o", "ServerAliveInterval=5",
  "-o", "ServerAliveCountMax=2",
];

export function sh(ssh: string | null, script: string, timeoutMs = 15_000): Promise<{ code: number; out: Buffer; err: Buffer }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number; out: Buffer; err: Buffer }>();
  // Own process group: at the time limit the programs of the script end too. A program that hangs would keep the output
  // open, and then `close` never comes.
  const p = ssh ? spawn("ssh", [...SSH_OPTS, ssh, script]) : spawn("bash", ["-c", script], { detached: true });
  const chunks: Buffer[] = [];
  const errChunks: Buffer[] = [];
  p.stdout.on("data", (d: Buffer) => chunks.push(d));
  p.stderr.on("data", (d: Buffer) => errChunks.push(d));
  const t = setTimeout(() => {
    try {
      if (ssh || !p.pid) p.kill("SIGKILL");
      else process.kill(-p.pid, "SIGKILL");
    } catch { /* it ended just now */ }
  }, timeoutMs);
  p.on("close", (code) => {
    clearTimeout(t);
    resolve({ code: code ?? 1, out: Buffer.concat(chunks), err: Buffer.concat(errChunks) });
  });
  p.on("error", (e) => {
    clearTimeout(t);
    resolve({ code: 1, out: Buffer.alloc(0), err: Buffer.from(e.message, "utf8") });
  });
  p.stdin.end();
  return promise;
}

/**
 * Owner 2026-10-17: an emoji in front of every mirrored channel name shows what it is about at a glance.
 * First keyword match wins; the machine emoji is the fallback. Display only: entries keep the plain slug.
 */
const TOPIC_EMOJI: [RegExp, string][] = [
  [/firstmate|(?:^|-)chief(?:-sweep)?$/, "👷‍♂️"], [/fxplex/, "🛠️"], [/reel|insta/, "📱"], [/kb-|knowledge/, "📚"], [/vertex|roboquant|backtest|quant/, "📊"],
  [/reentry|ibkr|leaps|rally|trading|kobeissi|market/, "💹"], [/example-org|real-estate|student-loan/, "🏠"],
  [/inception|film|movie|debate/, "🎬"], [/local-omp|local-model/, "🧠"], [/self-healing|harness|bot|omp/, "🧰"], [/game|halo|goldeneye/, "🎮"],
];
/** Owner 2026-10-17: sort channels in a category by emoji group (TOPIC_EMOJI order), then by name. */
/**
 * Category order: pinned channels at the very top in exact order (📋-master-queue, Chief, ✅-finished-jobs,
 * 📊-usage, 🔐-auth-drops) when present in the category (owner 2026-12-09, card finished-jobs-channel), followed by
 * remaining channels sorted by emoji group, then name.
 */
export function sortedChannelIds(
  chans: { id: string; name: string }[],
  chiefId: string,
  usageId: string,
  masterQueueId = "",
  finishedJobsId = "",
  authDropsId = "",
): string[] {
  const ids = [...chans].sort((a, b) => sortKey(a.name).localeCompare(sortKey(b.name))).map((c) => c.id);
  const pinned: string[] = [];
  for (const id of [masterQueueId, chiefId, finishedJobsId, usageId, authDropsId]) {
    if (id && ids.includes(id) && !pinned.includes(id)) pinned.push(id);
  }
  if (!pinned.length) return ids;
  return [...pinned, ...ids.filter((id) => !pinned.includes(id))];
}
export function sortKey(title: string): string {
  const plain = title.replace(/\uFE0F/g, "");
  const i = TOPIC_EMOJI.findIndex(([, e]) => plain.startsWith(e.replace(/\uFE0F/g, "")));
  return `${String(i < 0 ? 99 : i).padStart(2, "0")}|${plain.replace(/^[^a-z0-9]+/, "")}`;
}
/**
 * Owner 2026-10-24: the display name drops the machine and workspace prefix ("rig-github-"), so it fits the master
 * queue. `short` is the tab part; the entry keeps the full slug (`name`) for lookups and the emoji match.
 */
/**
 * Card provider-logo-emoji: Discord allows 2 channel renames per 10 min. A wanted name must stay the same for
 * RENAME_SETTLE_MS (a short turn does not flip the name) and renames of one channel are RENAME_GAP_MS apart.
 * Pure on the passed map (exported for tests).
 */
export const RENAME_SETTLE_MS = 90_000;
export const RENAME_GAP_MS = 5 * 60_000;
export function renameDue(m: Map<string, { want: string; since: number; last: number }>, id: string, want: string, now: number): boolean {
  const r = m.get(id) ?? { want: "", since: now, last: Number.NEGATIVE_INFINITY };
  if (r.want !== want) {
    r.want = want;
    r.since = now;
  }
  m.set(id, r);
  // The first rename of a channel (no rename seen yet) still waits for the settle time.
  if (now - r.since < RENAME_SETTLE_MS || now - r.last < RENAME_GAP_MS) return false;
  r.last = now;
  return true;
}

export function channelTitle(name: string, machine: string, short?: string): string {
  const hit = TOPIC_EMOJI.find(([re]) => re.test(name))?.[1] ?? (machine === "mac" ? "💻" : "🤖");
  return `${hit}-${short || name}`.slice(0, 100);
}

/** Discord channel name from the Herdr tab title. */
export function slug(label: string): string {
  const s = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s.slice(0, 90) || "agent";
}

type HerdrItem = Record<string, unknown>;
function herdrList(raw: string, key: string): HerdrItem[] {
  try {
    const parsed = JSON.parse(raw) as { result?: Record<string, unknown> };
    const list = parsed.result?.[key];
    return Array.isArray(list) ? (list as HerdrItem[]) : [];
  } catch {
    return [];
  }
}

/** Pane ids of live Boat workers: `ps -eo args` lines of `mc-boat-worker … --pane <id>` (pure; exported for tests). */
/** Card provider-logo-emoji: pane id -> `--model` of its live mc-boat-worker (Boat sandboxes have no local session
 *  file, so this is the only model source for ⛵ rows). Workers without --model use the sandbox default: absent. */
export function boatWorkerModels(psRaw: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of psRaw.split("\n")) {
    if (!/(^|[\s/])(?:fm|mc)-(?:boat|mac)-worker(\s|$)/.test(line)) continue;
    const pane = line.match(/\s--pane[=\s]+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
    const model = line.match(/\s--model[=\s]+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
    if (pane && model) out.set(pane, model);
  }
  return out;
}

export function boatWorkerPanes(psRaw: string): Set<string> {
  const out = new Set<string>();
  for (const line of psRaw.split("\n")) {
    if (!/(^|[\s/])(?:fm|mc)-(?:boat|mac)-worker(\s|$)/.test(line)) continue;
    const pane = line.match(/\s--pane[=\s]+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
    if (pane) out.add(pane);
  }
  return out;
}

/** Pure: true when any pane in `tabId` is working/blocked or runs a live Boat worker. */
export function tabHasBusyPane(
  panes: { pane_id: string; tab_id: string; agent_status?: string | null }[],
  tabId: string,
  boatPanes: ReadonlySet<string>,
): boolean {
  return panes
    .filter((x) => x.tab_id === tabId)
    .some((x) => x.agent_status === "working" || x.agent_status === "blocked" || boatPanes.has(String(x.pane_id)));
}

/**
 * Parse `herdr agent list` + `herdr tab list` (pure; exported for tests). null = host unreadable.
 * Card fm-boat-discord-channels: a Boat-sandboxed job runs OMP inside the sandbox, so Herdr reports no `omp`
 * agent for its wrapper pane. Panes from `herdr pane list` (panesRaw) that run a live mc-boat-worker (psRaw)
 * count as OMP panes too, so they get a channel like any other job.
 */
export function parseHerdr(
  machine: Machine,
  agentsRaw: string,
  tabsRaw: string,
  workspacesRaw = "",
  panesRaw = "",
  psRaw = "",
): LivePane[] | null {
  if (!agentsRaw.includes('"agents"')) return null;
  const tabLabel = new Map(herdrList(tabsRaw, "tabs").map((t) => [String(t.tab_id), String(t.label ?? t.tab_id)]));
  // Owner 2026-10-14: channel names are namespaced by workspace ("games-goldeneye"). Owner 2026-10-14 later: machine prefix too ("rig-github-chief").
  const wsLabel = new Map(herdrList(workspacesRaw, "workspaces").map((w) => [String(w.workspace_id), String(w.label ?? "")]));
  const omp = herdrList(agentsRaw, "agents").filter((a) => a.agent === "omp");
  const boat = boatWorkerPanes(psRaw);
  const boatModels = boatWorkerModels(psRaw);
  const syntheticBoat = new Set<string>();
  if (boat.size) {
    const have = new Set(omp.map((a) => String(a.pane_id)));
    for (const p of herdrList(panesRaw, "panes")) {
      const id = String(p.pane_id);
      if (boat.has(id) && !have.has(id)) {
        omp.push({ ...p, agent: "omp", agent_session: undefined });
        syntheticBoat.add(id);
      }
    }
  }
  // Owner 2026-10-19: a second OMP pane in a tab (e.g. a Heeler split below Chief) must not rename the
  // existing channel. The oldest pane (lowest Herdr id: shorter first, then lexical) keeps the plain name;
  // only the extra panes get a "-<pane>" suffix.
  const firstInTab = new Map<string, { paneId: string; rank: string }>();
  for (const a of omp) {
    const paneId = String(a.pane_id);
    const local = paneId.split(":").pop() ?? paneId;
    const rank = `${String(local.length).padStart(4, "0")}|${local}`;
    const cur = firstInTab.get(String(a.tab_id));
    if (!cur || rank < cur.rank) firstInTab.set(String(a.tab_id), { paneId, rank });
  }
  return omp.map((a) => {
    const paneId = String(a.pane_id);
    const tabId = String(a.tab_id);
    const tab = tabLabel.get(tabId) ?? tabId;
    const session = a.agent_session as { kind?: string; value?: string } | undefined;
    const suffix = firstInTab.get(tabId)?.paneId !== paneId ? `-${paneId.split(":").pop()}` : "";
    const isBoat = syntheticBoat.has(paneId);
    const boatModel = isBoat ? boatModels.get(paneId) : undefined;
    return {
      machine,
      paneId,
      tabId,
      workspace: String(a.workspace_id ?? ""),
      tab,
      short: slug(`${tab}${suffix}`),
      name: slug(`${machine}-${wsLabel.get(String(a.workspace_id ?? "")) ? `${wsLabel.get(String(a.workspace_id ?? ""))}-` : ""}${tab}${suffix}`),
      cwd: String(a.cwd ?? ""),
      sessionFile: session?.kind === "path" && typeof session.value === "string" && session.value.endsWith(".jsonl") ? session.value : null,
      ...(isBoat ? { boat: true } : {}),
      ...(boatModel ? { boatModel } : {}),
    };
  });
}

/**
 * True when an omp process runs in the pane: in its foreground group or anywhere below the pane's
 * shell. `ps` lines are "pid ppid comm args…" (pure; exported for tests).
 */
export function paneHasLiveOmp(processInfoRaw: string, ps: string): boolean {
  let info: { shell_pid?: number; foreground_processes?: { name?: string; argv?: string[] }[] } | undefined;
  try {
    info = (JSON.parse(processInfoRaw) as { result?: { process_info?: typeof info } }).result?.process_info;
  } catch {
    return true; // unknown → treat as held (never touch)
  }
  if (!info) return true;
  // mc-boat-worker: a Boat-sandboxed job runs OMP in the sandbox (card fm-boat-discord-channels).
  const isOmp = (name: string, args: string) => name === "omp" || /(^|\/)omp(\s|$)/.test(args) || /(^|[\s/])(?:fm|mc)-(?:boat|mac)-worker(\s|$)/.test(args);
  if (info.foreground_processes?.some((p) => isOmp(p.name ?? "", (p.argv ?? []).join(" ")))) return true;
  if (!info.shell_pid) return true;
  const rows: { pid: number; ppid: number; name: string; args: string }[] = [];
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3]!, args: m[4] ?? "" });
  }
  const byParent = new Map<number, typeof rows>();
  for (const r of rows) byParent.set(r.ppid, [...(byParent.get(r.ppid) ?? []), r]);
  const stack = [info.shell_pid];
  const seen = new Set<number>();
  while (stack.length) {
    const pid = stack.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    for (const c of byParent.get(pid) ?? []) {
      if (isOmp(c.name, c.args)) return true;
      stack.push(c.pid);
    }
  }
  return false;
}

/** Text of an assistant entry, text blocks only. */
function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: string; text: string } => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** First line-ish of a text, markdown-safe, cut at `max` characters. */
export function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").replace(/[`*_~|<>@]/g, "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
/** A Discord-bridged prompt carries rules and excerpts; show only the owner's own words. */
export function ownerText(text: string): string {
  const m = text.match(/--- owner message ---\n([\s\S]*?)\n--- end owner message ---/);
  return m ? m[1]! : text;
}

/** One-line step label: tool name plus the agent's intent (`i`); no other arguments (privacy). */
export function stepLabel(name: unknown, args: unknown): string {
  const tool = (typeof name === "string" ? name : "tool").replace(/[^\w.:-]/g, "").slice(0, 32) || "tool";
  // eval has no `i`; its `title` is the same kind of short label.
  const a = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
  const raw = typeof a.i === "string" ? a.i : a.title;
  const intent = typeof raw === "string" ? raw : "";
  const clean = intent.replace(/\s+/g, " ").replace(/[`*_~|<>@#]/g, "").trim().slice(0, 80);
  return clean ? `${tool} · ${clean}` : tool;
}

/** Git text for a status line: one line, no Discord markdown or mentions (underscores stay). */
const gitClean = (s: string, max: number) => {
  const t = s.replace(/\s+/g, " ").replace(/[`*~|<>@]/g, "").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

/**
 * Owner 2026-10-15: notes for commits, pushes and opened PRs (pure). Input: the shell command of a
 * tool call and its successful result text. Only the command's own git/gh calls count; the result
 * must not show a failure. Returns status lines (empty when nothing happened).
 */
export function gitNotes(rawCommand: string, output: string): string[] {
  const out: string[] = [];
  // Heredoc bodies are text (PR bodies, scripts), not commands; a git/gh call must start a command.
  const stripped = rawCommand.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, "");
  const command = stripped
    .split(/\n|;|&&|\|\||\||\(/).map((c) => c.trim()).filter((c) => /^(git|gh)\b/.test(c)).join(" ; ");
  const failed = /\b(fatal:|error:|rejected\]|! \[rejected|Authentication failed)/i;
  if (/\bgit(\s+-C\s+\S+)?\s+commit\b/.test(command) && !/--dry-run/.test(command)) {
    if (!/nothing (added )?to commit|no changes added to commit/i.test(output) && !failed.test(output)) {
      const s = output.match(/^\[([^\s\]]+)(?: \(root-commit\))? ([0-9a-f]{7,40})\] (.+)$/m);
      const msg = stripped.match(/\s-[a-zA-Z]*m\s+(["'])([\s\S]*?)\1/)?.[2]?.split("\n")[0];
      if (s) out.push(`📝 Committed ${s[2]!.slice(0, 7)} on ${gitClean(s[1]!, 50)}: ${gitClean(s[3]!, 80)}`);
      else out.push(msg ? `📝 Committed: ${gitClean(msg, 90)}` : "📝 Committed");
    }
  }
  if (/\bgit(\s+-C\s+\S+)?\s+push\b/.test(command) && !/--dry-run/.test(command)) {
    if (!failed.test(output) && !/Everything up-to-date/i.test(output)) {
      const repo = output.match(/^To (?:https:\/\/|ssh:\/\/)?(?:git@)?github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\s*$/m)?.[1];
      const branch =
        output.match(/(?:\[new branch\]|[0-9a-f]{7,}\.\.\.?[0-9a-f]{7,}|\+ [0-9a-f]{7,}\.\.\.[0-9a-f]{7,})\s+\S+\s+->\s+(\S+)/)?.[1] ??
        command.match(/\bpush\b(?:\s+-{1,2}[\w-]+(?:=\S+)?)*\s+[\w.-]+\s+([^\s;&|)]+)/)?.[1]?.replace(/^HEAD:/, "");
      out.push(`⬆️ Pushed${branch ? ` ${gitClean(branch, 60)}` : ""}${repo ? ` to ${gitClean(repo, 60)}` : ""}`);
    }
  }
  if (/\bgh\s+pr\s+create\b/.test(command)) {
    const m = output.match(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/);
    if (m) out.push(`🔀 Opened PR ${gitClean(m[1]!, 60)}#${m[2]}`);
  }
  return out;
}

/** Shell commands of recent tool calls by id, so a result read in a later chunk still finds its call. */
const callCommands = new Map<string, string>();
const rememberCall = (id: string, command: string) => {
  callCommands.set(id, command);
  if (callCommands.size > 500) callCommands.delete(callCommands.keys().next().value!);
};

/**
 * Offset after one tail read: past the complete lines; or, when a FULL read window holds no newline (one JSONL
 * line longer than the window, e.g. a huge tool result), past the window, so the pane does not stall on it for
 * good. The rest of that line then fails to parse and is dropped. null = wait for more bytes.
 */
export function tailOffset(start: number, chunkLen: number, consumed: number, max = MAX_TAIL_BYTES): number | null {
  if (consumed) return start + consumed;
  if (chunkLen >= max) return start + chunkLen;
  return null;
}

/**
 * Ordered events in the complete lines of a JSONL chunk: turn start (user message), tool steps,
 * final replies (stopReason "stop"; text may be empty) and stopped turns (aborted/error/length).
 * `consumed` is the byte length of the complete lines (a partial last line is left for later).
 */
export function sessionEvents(chunk: Buffer, now = Date.now()): { events: SessionEvent[]; consumed: number } {
  const end = chunk.lastIndexOf(0x0a);
  if (end === -1) return { events: [], consumed: 0 };
  const events: SessionEvent[] = [];
  for (const line of chunk.subarray(0, end).toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as {
        type?: string;
        id?: string;
        timestamp?: string;
        model?: unknown;
        thinkingLevel?: unknown;
        configured?: unknown;
        message?: { role?: string; stopReason?: string; content?: unknown; toolCallId?: string; isError?: boolean; errorMessage?: unknown; provider?: unknown; model?: unknown };
      };
      if (e.type === "model_change" && typeof e.model === "string") {
        events.push({ kind: "model", ts: e.timestamp ? Date.parse(e.timestamp) || now : now, model: e.model });
        continue;
      }
      if (e.type === "thinking_level_change" && typeof e.thinkingLevel === "string" && e.thinkingLevel) {
        const level = e.configured === "auto" ? `${e.thinkingLevel} (auto)` : e.thinkingLevel;
        events.push({ kind: "thinking", ts: e.timestamp ? Date.parse(e.timestamp) || now : now, level });
        continue;
      }
      if (e.type !== "message" || !e.message) continue;
      const parsed = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
      const ts = Number.isFinite(parsed) ? parsed : now;
      const { role, stopReason, content } = e.message;
      if (role === "user") {
        events.push({ kind: "turn", ts, text: oneLine(ownerText(assistantText(content)), 200) });
        continue;
      }
      if (role === "toolResult") {
        const id = e.message.toolCallId;
        const command = id ? callCommands.get(id) : undefined;
        if (id) callCommands.delete(id);
        if (id) events.push({ kind: "result", ts, callId: id });
        if (command && !e.message.isError) for (const label of gitNotes(command, assistantText(content))) events.push({ kind: "git", ts, label });
        continue;
      }
      if (role !== "assistant") continue;
      if (typeof e.message.model === "string" && e.message.model)
        events.push({ kind: "model", ts, model: typeof e.message.provider === "string" && e.message.provider ? `${e.message.provider}/${e.message.model}` : e.message.model });
      if (Array.isArray(content))
        for (const b of content)
          if (typeof b === "object" && b !== null && "type" in b && b.type === "toolCall") {
            const label = stepLabel("name" in b ? b.name : undefined, "arguments" in b ? b.arguments : undefined);
            const [tool, intent = ""] = label.split(" · ");
            const callId = "id" in b && typeof b.id === "string" ? b.id : undefined;
            const ask = tool === "ask" && "arguments" in b ? (askInfo(b.arguments) ?? undefined) : undefined;
            events.push({ kind: "step", ts, label, callId, tool, intent, ...(ask ? { ask, entryId: e.id } : {}) });
            const args = "arguments" in b && typeof b.arguments === "object" && b.arguments !== null ? (b.arguments as Record<string, unknown>) : {};
            if ("id" in b && typeof b.id === "string" && typeof args.command === "string" && /\b(git|gh)\b/.test(args.command))
              rememberCall(b.id, args.command);
          }
      // Owner 2026-10-15: the agent's short narration between tools ("Now I'll launch the reviewers") is shown too;
      // tool names alone ("eval, eval, eval") said nothing.
      if (stopReason !== "stop") {
        const said = oneLine(assistantText(content), 160);
        if (said) events.push({ kind: "note", ts, text: said });
      }
      if (stopReason === "stop") events.push({ kind: "reply", ts, text: assistantText(content), ...(e.id ? { entryId: e.id } : {}) });
      else if (stopReason === "aborted" || stopReason === "error" || stopReason === "length") {
        const err = e.message.errorMessage;
        events.push({
          kind: "stopped",
          ts,
          reason: stopReason,
          error: stopReason === "error" && typeof err === "string" ? err.slice(0, 500) : undefined,
          ...(e.id ? { entryId: e.id } : {}),
        });
      }
    } catch {}
  }
  return { events, consumed: end + 1 };
}

/**
 * Final assistant replies (stopReason "stop", text only) in the complete lines of a JSONL chunk.
 * `consumed` is the byte length of the complete lines (a partial last line is left for later).
 */
export function finalReplies(chunk: Buffer): { texts: string[]; consumed: number } {
  const { events, consumed } = sessionEvents(chunk);
  const texts = events.flatMap((e) => (e.kind === "reply" && e.text ? [e.text] : []));
  return { texts, consumed };
}

export function transcriptExcerpt(tail: Buffer, maxChars = 6000): string {
  const out: string[] = [];
  for (const line of tail.toString("utf8").split("\n")) {
    try {
      const e = JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string; content?: unknown } };
      if (e.type !== "message") continue;
      if (e.message?.role === "user") {
        const t = assistantText(e.message.content);
        if (t) out.push(`USER: ${t.slice(0, 1500)}`);
      } else if (e.message?.role === "assistant" && e.message.stopReason === "stop") {
        const t = assistantText(e.message.content);
        if (t) out.push(`ASSISTANT: ${t.slice(0, 2500)}`);
      }
    } catch {}
  }
  let text = "";
  for (const part of out.reverse()) {
    if (text.length + part.length > maxChars) break;
    text = `${part}\n\n${text}`;
  }
  return text.trim();
}


export function busyReply(tab: string, paneId: string, cwd: string): string {
  return `⛔ Not started: the job pane **${tab}** (${paneId}) is live and works in \`${cwd.replace(/^.*\/Github\//, "~/Github/")}\`. A second omp run there would edit the same files. Wait until the job ends, then send the message again (or stop the job first).`;
}

export function liveJobBusy(o: { machine: string; cwd: string; github: string; live: boolean; chief: boolean; archived?: boolean }): boolean {
  return o.live && !o.chief && !o.archived && o.machine === "rig" && o.cwd !== o.github && o.cwd.startsWith(`${o.github}/`);
}

const GITHUB = join(homedir(), "Github");

/** Side session for a mirrored channel: Chief keeps its dedicated session; threads get their own. */
export function sideSessionKey(e: MirrorEntry, threadId: string | null): string {
  if (threadId) return threadId;
  return e.machine === "rig" && isChiefName(e.tab) ? CHIEF_SESSION.key : `side-${e.channelId}`;
}
