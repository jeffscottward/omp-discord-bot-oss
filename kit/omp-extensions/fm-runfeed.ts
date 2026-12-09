// OMP extension (card agenttrail-run-feed): post agenttrail-style tool events to the Discord bot's /hook so the
// FIRSTMATE live board shows the current tool and files written. Install: cp to ~/.omp/agent/extensions/.
// Only runs in herdr worker panes (HERDR_PANE_ID); the bot maps the pane to its card (fm field <id> job <pane>).
// FM_CARD overrides the card. Fire-and-forget with a short timeout: never slows or breaks the agent.
const pane = process.env.HERDR_PANE_ID;
const card = process.env.FM_CARD;
const url = `http://127.0.0.1:${process.env.OMP_BOT_HTTP_PORT ?? 47821}/hook`;
const WRITE_TOOLS = new Set(["edit", "write", "notebook"]);

// Only the worker's own top-level session reports: subagents run in-process with hasUI false, and a nested
// `omp` started from bash (OMPCODE=1) inherits the pane id; both would wipe or "stop" the parent's entry.
let root = false;
function send(body: Record<string, unknown>) {
  if (!root || (!pane && !card)) return;
  // cwd: the bot resolves relative written paths against it (card agenttrail-file-claims: repo-keyed auto claims).
  fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pane, card, cwd: process.cwd(), ...body }), signal: AbortSignal.timeout(1500) }).catch(() => {});
}

function writtenPaths(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const a = args as Record<string, unknown>;
  const out = [a.path, a.file_path].filter((p): p is string => typeof p === "string");
  // hashline edit input: "[path#TAG]" headers
  if (typeof a.input === "string") for (const m of a.input.matchAll(/^\[([^\]#]+)#[0-9A-F]{4}\]/gim)) out.push(m[1]!);
  return out;
}

interface ToolEvent { toolName?: string; toolCallId?: string; args?: unknown; isError?: boolean }
interface Ctx { hasUI?: boolean; sessionManager?: { getSessionId?: () => string } }
interface Pi { on(name: string, fn: (e: ToolEvent, ctx?: Ctx) => void): void }

export default function (pi: Pi) {
  const pending = new Map<string, string[]>();
  let session: string | undefined;
  pi.on("session_start", (_e, ctx) => {
    if (process.env.OMPCODE === "1" || ctx?.hasUI !== true) return;
    root = true;
    session = ctx?.sessionManager?.getSessionId?.();
    send({ event: "SessionStart", session });
  });
  pi.on("tool_execution_start", (e) => {
    if (e.toolName && e.toolCallId && WRITE_TOOLS.has(e.toolName)) pending.set(e.toolCallId, writtenPaths(e.args));
    send({ event: "PreToolUse", tool: e.toolName, session });
  });
  pi.on("tool_execution_end", (e) => {
    const id = e.toolCallId ?? "";
    const files = e.isError ? [] : pending.get(id) ?? [];
    pending.delete(id);
    send({ event: "PostToolUse", tool: e.toolName, files_written: files, session });
  });
  pi.on("agent_end", () => send({ event: "Stop", session }));
}
