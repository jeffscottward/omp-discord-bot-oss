import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JobQueue } from "../../src/jobs/queue.ts";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "restart-when-idle.sh");

function runBusySummary(health: unknown, paused = false): string {
  const src = readFileSync(SCRIPT, "utf8");
  const runnableMatch = src.match(/^RUNNABLE=.+$/m);
  const fnMatch = src.match(/^busy_summary\(\) \{[\s\S]*?^\}/m);
  if (!runnableMatch || !fnMatch) throw new Error("busy_summary not found in restart-when-idle.sh");
  const cmd = `${runnableMatch[0]}\n${fnMatch[0]}\nbusy_summary "$1" "$2"`;
  const r = spawnSync("bash", ["-c", cmd, "_", JSON.stringify(health), paused ? "true" : "false"], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`busy_summary failed (${r.status}): ${r.stderr}`);
  return r.stdout.trim();
}

describe("restart-status-channel-links", () => {
  test("JobQueue.status() exposes channelId on running and queued jobs", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const q = new JobQueue<void>(1);
    q.enqueue({
      key: "mirror-1450000001241513984",
      label: "#rig-github-2-reviewed-read-only",
      channelId: "1450000001241513984",
      run: () => gate,
      onDone: () => {},
    });
    q.enqueue({
      key: "1450000000025165824",
      label: "#firstmate",
      channelId: "1450000000025165824",
      run: async () => {},
      onDone: () => {},
    });
    const st = q.status();
    expect(st.running[0]?.channelId).toBe("1450000001241513984");
    expect(st.queued[0]?.channelId).toBe("1450000000025165824");
    release();
  });

  test("busy_summary renders clickable <#channelId> links from channelId, numeric key, and mirror- key", () => {
    const out = runBusySummary({
      running: [
        { id: 1, key: "mirror-1450000001241513984", channelId: "1450000001241513984", label: "#rig-github-2-reviewed-read-only" },
        { id: 2, key: "1450000000025165824", label: "#firstmate automatic continue" },
        { id: 3, key: "mirror-1450000000234881024", label: "#omp-alerts triage foo" },
      ],
      queued: [],
    });
    expect(out).toBe(
      "3 running job(s) (running: <#1450000001241513984>, <#1450000000025165824> automatic continue, <#1450000000234881024> triage foo)",
    );
  });

  test("busy_summary falls back to plain label when no numeric channel ID is present", () => {
    const out = runBusySummary({
      running: [{ id: 1, key: "non-numeric", label: "#legacy-job" }],
      queued: [],
    });
    expect(out).toBe("1 running job(s) (running: #legacy-job)");
  });
});
