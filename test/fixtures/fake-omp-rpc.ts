// A fake `omp --mode rpc` light process for test/warmlight.test.ts. The prompt text picks the behaviour:
//   "count"   answers "turns since new_session: N" (session isolation)
//   "slow"    streams one delta every 100 ms until aborted (abort -> prompt_result "aborted")
//   "marker"  answers "<<HEAVY>> Okay, I'll check."      "tool"  starts a tool call, then waits like "slow"
//   "crash"   exits 3 mid-turn                            "error" prompt_result with status "error"
//   "stuck"   ignores abort and never ends the turn       anything else: "Hi! " + "Sure."
//   "linger"  like "slow", but after an abort it streams 3 more deltas before the turn ends
//   "selfabort" text, then prompt_result "aborted" that nobody asked for
// FAKE_NO_READY=1: never writes the ready frame. FAKE_PID_FILE: appends its pid (start counting).
// FAKE_CANCEL_RESET=1: new_session answers success with { cancelled: true }.
import { appendFileSync } from "node:fs";

if (process.env.FAKE_PID_FILE) appendFileSync(process.env.FAKE_PID_FILE, `${process.pid}\n`);
const out = (o: object) => process.stdout.write(`${JSON.stringify(o)}\n`);
const delta = (d: string) => out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: d } });
const end = (text: string) => out({ type: "message_end", message: { role: "assistant", provider: "anthropic", model: "fake-haiku", content: [{ type: "text", text }] } });
let turns = 0;
let current: { id: string; stop: () => void } | null = null;

if (!process.env.FAKE_NO_READY) out({ type: "ready", protocolVersion: 1 });

function finish(id: string, status: string, error?: string): void {
  out({ type: "agent_end", messages: [] });
  out({ type: "prompt_result", id, agentInvoked: true, status, sessionSettled: true, ...(error ? { error: { message: error, retryable: false } } : {}) });
  current = null;
}

function stream(id: string, extra?: () => void, linger = false): void {
  extra?.();
  let n = 0;
  const t = setInterval(() => delta(`tick${n++} `), 100);
  current = {
    id,
    stop: () => {
      clearInterval(t);
      if (!linger) return finish(id, "aborted");
      for (let i = 0; i < 3; i++) delta(`late${i}. `);
      finish(id, "aborted");
    },
  };
}

async function prompt(id: string, message: string): Promise<void> {
  out({ id, type: "response", command: "prompt", success: true });
  turns++;
  out({ type: "agent_start" });
  const said = (text: string) => {
    for (const part of text.match(/.{1,6}/gs) ?? []) delta(part);
    end(text);
    finish(id, "completed");
  };
  if (message.includes("count")) return said(`turns since new_session: ${turns}`);
  if (message.includes("linger")) return stream(id, undefined, true);
  if (message.includes("slow")) return stream(id);
  if (message.includes("selfabort")) {
    delta("Half an ans");
    end("Half an ans");
    return finish(id, "aborted");
  }
  if (message.includes("tool")) return stream(id, () => out({ type: "tool_execution_start", toolName: "read" }));
  if (message.includes("marker")) return said("<<HEAVY>> Okay, I'll check.");
  if (message.includes("crash")) {
    delta("Hal");
    process.exit(3);
  }
  if (message.includes("error")) {
    end("");
    return finish(id, "error", "429 rate limited");
  }
  if (message.includes("stuck")) {
    delta("stuck ");
    current = { id, stop: () => {} };
    return;
  }
  said("Hi! Sure.");
}

let buf = "";
process.stdin.on("data", (d) => {
  buf += String(d);
  for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
    const cmd = JSON.parse(buf.slice(0, i)) as { id?: string; type: string; message?: string };
    buf = buf.slice(i + 1);
    if (cmd.type === "prompt") void prompt(cmd.id!, cmd.message ?? "");
    else if (cmd.type === "abort") {
      current?.stop();
      out({ id: cmd.id, type: "response", command: "abort", success: true });
    } else if (cmd.type === "new_session") {
      turns = 0;
      out({ id: cmd.id, type: "response", command: "new_session", success: true, data: { cancelled: Boolean(process.env.FAKE_CANCEL_RESET) } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
