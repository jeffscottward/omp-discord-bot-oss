/**
 * Live progress rendering, subagent scanning, and session event reducer for mirrored panes.
 *
 * Extracted from `src/mirror.ts`. All public symbols remain re-exported from `src/mirror.ts`.
 */
import { existsSync, statSync } from "node:fs";
import { formatLastToolStatus, SessionTail, shortModel, subagentFiles } from "../jobs/heartbeat.ts";
import { formatMachineLine } from "./hostlabel.ts";
import type { Progress, ProgressSub, SessionEvent } from "./mirror-types.ts";

export const PROGRESS_SUBS = 5;

/** Subagent lines of a status message (pure). */
export function renderSubagents(subs: ProgressSub[] | undefined, mainModel?: string): string[] {
  if (!subs?.length) return [];
  const c = (x: string, n: number) => x.replace(/[`*_~|<>@\n]/g, "").slice(0, n);
  const sorted = [...subs].sort((a, b) => Number(a.done) - Number(b.done) || b.lastWrite - a.lastWrite);
  const out = [`🤝 **Subagents:** ${sorted.filter((x) => !x.done).length} running · ${sorted.filter((x) => x.done).length} finished`];
  for (const x of sorted.slice(0, PROGRESS_SUBS)) {
    const model = x.model && x.model !== mainModel ? ` (${c(shortModel(x.model), 40)})` : "";
    const state = x.done ? "✅ finished" : x.lastTool ? `${x.running ? "🔧" : "🧠"} ${x.running ? "running" : "last"} \`${c(x.lastTool, 30)}\`` : "🧠 starting";
    out.push(`  ↳ 🤖 **${c(x.name, 40)}**${model}: ${state} · ${x.calls} calls`);
  }
  if (sorted.length > PROGRESS_SUBS) out.push(`  ↳ +${sorted.length - PROGRESS_SUBS} more subagents`);
  return out;
}

/** Subagent state for a session file (local files only); `tails` keeps read offsets between calls. */
export function scanSubagents(sessionFile: string, sinceMs: number, tails: Map<string, SessionTail>): ProgressSub[] {
  const dir = sessionFile.replace(/\.jsonl$/, "");
  const out: ProgressSub[] = [];
  for (const f of subagentFiles(dir)) {
    // Checked on every call: a cached tail of an earlier turn's subagent is dropped (review 2026-10-31).
    let old = true;
    try {
      old = statSync(f).mtimeMs < sinceMs;
    } catch {}
    if (old) {
      tails.delete(f);
      continue;
    }
    let t = tails.get(f);
    if (!t) {
      t = new SessionTail(f);
      tails.set(f, t);
    }
    const mtime = t.poll();
    const rel = f.slice(dir.length + 1).replace(/\.jsonl$/, "");
    const p = [...t.pending.values()].at(-1) ?? t.lastTool;
    out.push({ name: rel.slice(rel.lastIndexOf("/") + 1), ...(t.model ? { model: t.model } : {}), done: t.done, ...(p ? { lastTool: p.name, running: t.pending.size > 0 } : {}), calls: t.toolCalls, lastWrite: Math.max(t.lastEntryAt, mtime) });
  }
  return out;
}
export const PROGRESS_STEPS = 8;
export const PROGRESS_GIT = 8;
/** Minimum gap between edits of one status message (6-10 s window to stay well inside Discord rate limits). */
export const PROGRESS_EDIT_MS = 7_000;


function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/**
 * Status message text (pure). Discord `<t:…>` stamps render in the reader's time zone, and the
 * relative ones (":R") keep counting without edits.
 */
export function renderProgress(tab: string, p: Progress, host?: string): string {
  const s = Math.floor(p.startTs / 1000);
  const l = Math.floor(p.lastTs / 1000);
  const steps = `${p.count} step${p.count === 1 ? "" : "s"}`;
  // Git notes stay visible after the turn ends (the finished status is otherwise one line).
  const git = (p.git ?? []).map((x) => `${x.label} · <t:${Math.floor(x.ts / 1000)}:t>`);
  if (p.state === "done") return [`✅ **${tab}** · turn finished <t:${l}:R> · ${steps} in ${duration(p.lastTs - p.startTs)}`, ...git].join("\n");
  if (p.state === "stopped" && p.reason === "error")
    return [`❌ **${tab}** · Crashed <t:${l}:R> · ${steps} in ${duration(p.lastTs - p.startTs)}`, ...git].join("\n");
  if (p.state === "stopped")
    return [`⏹️ **${tab}** · turn stopped (${p.reason ?? "unknown"}) <t:${l}:R> · ${steps} in ${duration(p.lastTs - p.startTs)}`, ...git].join("\n");
  const lines = p.steps.map((x) => (x.label.startsWith("💬 ") ? `${x.label}` : `• <t:${Math.floor(x.ts / 1000)}:t> ${x.label}`));
  const task = p.task ? [`📝 **Task:** ${p.task}`] : [];
  // Owner 2026-10-19: the same 🤖 Model and 🛠️ Last tool lines as the bridge's Working message.
  // Owner 2026-10-31: reasoning level on its own 🧠 line below the model line.
  const model = p.model
    ? [`🤖 Model: \`${p.model.replace(/[`*_~|<>@]/g, "").slice(0, 80)}\``, ...(p.thinking ? [`🧠 Reasoning: ${p.thinking.replace(/[`*_~|<>@]/g, "").slice(0, 30)}`] : [])]
    : [];
  const lt = p.lastTool;
  const activeSubs = p.subagents?.filter((s) => !s.done).map((s) => s.name);
  const lastBody = lt
    ? formatLastToolStatus({ tool: lt.tool, intent: lt.intent, done: lt.done, activeSubagents: activeSubs })
    : "";
  const last = lastBody && lt
    ? `🛠️ **Last tool:** ${lastBody} · called <t:${Math.floor(lt.ts / 1000)}:R>`
    : "🛠️ **Last tool:** none yet";
  const machine = host !== undefined ? [formatMachineLine(host)] : [];
  return [`⚙️ **${tab}** · working · started <t:${s}:R> · ${steps} · last step <t:${l}:R>`, ...machine, ...model, ...renderSubagents(p.subagents, p.model), ...task, ...git, ...lines, last].join("\n");
}

/** Apply one event to a channel's progress (pure). Returns the new progress and whether to edit now. */
export function applyEvent(p: Progress | undefined, ev: SessionEvent): { p: Progress | undefined; urgent: boolean } {
  const fresh = (ts: number): Progress => ({ startTs: ts, lastTs: ts, count: 0, steps: [], state: "working", ...(p?.msgId ? { msgId: p.msgId } : {}) });
  switch (ev.kind) {
    case "turn": {
      // A steering message during a running turn keeps the same status message.
      if (p?.state === "working") return { p, urgent: false };
      // Card job-status-last: a new turn reuses the channel's one status card (edited in place, never a second card).
      return { p: { ...fresh(ev.ts), task: ev.text || undefined, model: p?.model, thinking: p?.thinking }, urgent: false };
    }
    case "note": {
      const cur = p?.state === "working" ? p : fresh(ev.ts);
      const steps = [...cur.steps, { ts: ev.ts, label: `💬 ${ev.text}` }].slice(-PROGRESS_STEPS);
      return { p: { ...cur, steps, lastTs: ev.ts }, urgent: false };
    }
    case "step": {
      const cur = p?.state === "working" ? p : fresh(ev.ts);
      const steps = [...cur.steps, { ts: ev.ts, label: ev.label }].slice(-PROGRESS_STEPS);
      const lastTool = { ts: ev.ts, tool: ev.tool ?? ev.label, intent: ev.intent ?? "", callId: ev.callId, done: false };
      return { p: { ...cur, steps, count: cur.count + 1, lastTs: ev.ts, lastTool }, urgent: false };
    }
    case "git": {
      const cur = p?.state === "working" ? p : fresh(ev.ts);
      const git = [...(cur.git ?? []), { ts: ev.ts, label: ev.label }].slice(-PROGRESS_GIT);
      return { p: { ...cur, git, lastTs: ev.ts }, urgent: false };
    }
    case "result":
      if (p?.lastTool && p.lastTool.callId === ev.callId && !p.lastTool.done) return { p: { ...p, lastTool: { ...p.lastTool, done: true } }, urgent: false };
      return { p, urgent: false };
    case "model":
      if (!p || p.model === ev.model) return { p, urgent: false };
      return { p: { ...p, model: ev.model }, urgent: false };
    case "thinking":
      if (!p || p.thinking === ev.level) return { p, urgent: false };
      return { p: { ...p, thinking: ev.level }, urgent: false };
    case "reply":
    case "stopped":
      // No tool steps in this turn: no status message is needed, the reply says it all.
      if (!p || p.state !== "working") return { p, urgent: false };
      if (!p.msgId && p.count === 0) return { p: undefined, urgent: false };
      // A reused card (job-status-last) flips urgently to Crashed on turn-1 errors so it never stays "✅ turn finished".
      if (p.count === 0) {
        const isCrash = ev.kind === "stopped" && ev.reason === "error";
        return {
          p: { ...p, state: ev.kind === "reply" ? "done" : "stopped", reason: ev.kind === "stopped" ? ev.reason : undefined, lastTs: ev.ts },
          urgent: isCrash,
        };
      }
      return {
        p: { ...p, state: ev.kind === "reply" ? "done" : "stopped", reason: ev.kind === "stopped" ? ev.reason : undefined, lastTs: ev.ts },
        urgent: true,
      };
  }
}
