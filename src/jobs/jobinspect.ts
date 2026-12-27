/**
 * 🔍 Inspect ephemeral view for Boat & rig job channels and Stack Sub-Queue controls
 * (card job-channel-live-status-and-stack-subqueue).
 */
import { formatMachineLine } from "../mirror/hostlabel.ts";
import { redact } from "../security/redact.ts";
import { redactKnownSecrets } from "../security/secrets.ts";
import { formatLastToolStatus } from "./heartbeat.ts";
import { redactTerminal } from "./quickreply.ts";

export const JOB_INSPECT_PREFIX = "ji:";
export const JOB_INSPECT_MAX_CHARS = 1950;

export type JobInspectRef =
  | { kind: "channel"; id: string }
  | { kind: "card"; id: string };

export function jobInspectId(ref: JobInspectRef): string {
  return ref.kind === "channel" ? `${JOB_INSPECT_PREFIX}ch:${ref.id}` : `${JOB_INSPECT_PREFIX}card:${ref.id}`;
}

export function parseJobInspectId(customId: string): JobInspectRef | null {
  if (!customId.startsWith(JOB_INSPECT_PREFIX)) return null;
  const rest = customId.slice(JOB_INSPECT_PREFIX.length);
  const ch = rest.match(/^ch:(\d{15,25})$/);
  if (ch) return { kind: "channel", id: ch[1]! };
  const card = rest.match(/^card:([A-Za-z0-9][A-Za-z0-9._-]{0,79})$/);
  if (card && !card[1]!.includes("..")) return { kind: "card", id: card[1]! };
  return null;
}

export interface JobInspectStep {
  ts: number;
  label: string;
}

export interface JobInspectSubagent {
  name: string;
  model?: string;
  done: boolean;
  lastTool?: string;
  running?: boolean;
  calls: number;
  lastWrite: number;
}

export interface JobInspectData {
  title: string;
  cardId?: string | null;
  paneId?: string | null;
  channelId?: string | null;
  host?: string | null;
  sandboxId?: string | null;
  state?: "working" | "done" | "stopped" | "unknown";
  startedAt?: number | null;
  model?: string | null;
  thinking?: string | null;
  stepsCount?: number;
  lastTool?: { tool: string; intent?: string; done?: boolean; ts?: number } | null;
  recentSteps?: JobInspectStep[];
  subagents?: JobInspectSubagent[];
  filesWritten?: string[];
  logExcerpt?: string | null;
}

const cleanInline = (s: string, max: number): string =>
  redactKnownSecrets(redact(s.replace(/\s+/g, " ").replace(/[`*~|<>@]/g, "")).text).text.trim().slice(0, max);

const cleanCode = (s: string, max: number): string =>
  redactKnownSecrets(redact(s.replace(/\s+/g, " ").replace(/[`<>@]/g, "")).text).text.trim().slice(0, max);

function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s`;
  return `${Math.floor(min / 60)}h ${min % 60}m`;
}

/** Format an ephemeral redacted job inspection view (always <= JOB_INSPECT_MAX_CHARS). */
export function formatJobInspect(d: JobInspectData, now = Date.now()): string {
  const lines: string[] = [];
  const title = cleanInline(d.title || d.cardId || "job", 70);
  const stateIcon = d.state === "done" ? "✅" : d.state === "stopped" ? "⏹️" : "⚙️";
  lines.push(`🔍 **Inspect: ${title}** · ${stateIcon} ${d.state ?? "working"}`);

  if (d.host) lines.push(formatMachineLine(d.host));

  const meta: string[] = [];
  if (d.cardId) meta.push(`Card: \`${cleanCode(d.cardId, 60)}\``);
  if (d.paneId) meta.push(`Pane: \`${cleanCode(d.paneId, 30)}\``);
  if (d.sandboxId) meta.push(`Sandbox: \`${cleanCode(d.sandboxId, 40)}\``);
  if (d.startedAt && d.startedAt > 0) meta.push(`Elapsed: ${fmtElapsed(now - d.startedAt)} (<t:${Math.floor(d.startedAt / 1000)}:R>)`);
  if (meta.length) lines.push(meta.join(" · "));

  if (d.model) lines.push(`🤖 Model: \`${cleanCode(d.model, 80)}\``);
  if (d.thinking) lines.push(`🧠 Reasoning: ${cleanInline(d.thinking, 30)}`);

  const stepsCount = d.stepsCount ?? 0;
  const activeSubs = d.subagents?.filter((s) => !s.done).map((s) => s.name);
  const lastToolText = d.lastTool?.tool
    ? formatLastToolStatus({
        tool: d.lastTool.tool,
        intent: d.lastTool.intent,
        done: d.lastTool.done,
        activeSubagents: activeSubs,
      })
    : "";
  if (lastToolText) {
    const when = d.lastTool?.ts ? ` · <t:${Math.floor(d.lastTool.ts / 1000)}:R>` : "";
    lines.push(`🛠️ **Last tool:** ${lastToolText}${when} (${stepsCount} steps)`);
  } else {
    lines.push(`🛠️ **Last tool:** none yet (${stepsCount} steps)`);
  }

  if (d.subagents?.length) {
    const running = d.subagents.filter((s) => !s.done).length;
    const finished = d.subagents.length - running;
    lines.push(`🤝 **Subagents:** ${running} running · ${finished} finished`);
    for (const s of d.subagents.slice(0, 4)) {
      const st = s.done ? "✅ finished" : s.lastTool ? `${s.running ? "🔧" : "🧠"} \`${cleanCode(s.lastTool, 24)}\`` : "🧠 starting";
      lines.push(`  ↳ 🤖 **${cleanInline(s.name, 36)}**: ${st} · ${s.calls} calls`);
    }
  }

  if (d.recentSteps?.length) {
    lines.push("📋 **Recent steps:**");
    for (const st of d.recentSteps.slice(-5)) {
      lines.push(`• <t:${Math.floor(st.ts / 1000)}:t> ${cleanInline(st.label, 90)}`);
    }
  }

  if (d.filesWritten?.length) {
    const files = d.filesWritten.slice(0, 6).map((f) => `\`${cleanCode(f, 70)}\``).join(", ");
    lines.push(`📝 **Recent files:** ${files}`);
  }

  const head = lines.join("\n");
  if (!d.logExcerpt?.trim()) return head.slice(0, JOB_INSPECT_MAX_CHARS);

  const safeLog = redactKnownSecrets(redactTerminal(redact(d.logExcerpt, { plain: true }).text)).text
    .replace(/```/g, "'''")
    .trim();
  if (!safeLog) return head.slice(0, JOB_INSPECT_MAX_CHARS);

  const prefix = `${head}\n📜 **Recent tail:**\n\`\`\`\n`;
  const suffix = "\n```";
  const room = JOB_INSPECT_MAX_CHARS - prefix.length - suffix.length;
  if (room < 60) return head.slice(0, JOB_INSPECT_MAX_CHARS);

  const tailLines = safeLog.split("\n").slice(-15).join("\n");
  const body = tailLines.length > room ? `…${tailLines.slice(tailLines.length - room + 1)}` : tailLines;
  return `${prefix}${body}${suffix}`;
}
