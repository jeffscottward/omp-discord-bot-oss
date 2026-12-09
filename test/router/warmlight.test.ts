// Card jev-voice-warm-front: the resident light omp process (RPC mode) against a fake omp (test/fixtures/fake-omp-rpc.ts).
// Integration tests: a real child process, so the waits are real (until() polls for the awaited state).
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { warmLightArgs } from "../../src/router/fastroute.ts";
import { warmBackoff, WarmLight, type WarmLightOptions } from "../../src/router/warmlight.ts";

const FAKE = join(import.meta.dir, "..", "fixtures", "fake-omp-rpc.ts");
const dir = mkdtempSync(join(tmpdir(), "warmlight-"));
const opened: WarmLight[] = [];

function warm(o: Partial<WarmLightOptions> & { env?: Record<string, string> } = {}): { w: WarmLight; logs: string[] } {
  const logs: string[] = [];
  const w = new WarmLight({
    name: "test",
    cmd: () => ["bun", FAKE],
    cwd: dir,
    log: (l) => logs.push(l),
    spawnFn: (cmd, cwd) => spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: ["pipe", "pipe", "pipe"], detached: true, env: { ...process.env, ...o.env } }),
    backoffMs: () => 50,
    resetTimeoutMs: 1_000,
    ...o,
  });
  opened.push(w);
  return { w, logs };
}

async function until(f: () => boolean, ms = 5_000): Promise<void> {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await Bun.sleep(10);
  }
}

afterEach(() => {
  for (const w of opened.splice(0)) w.close();
});

describe("warm light process", () => {
  test("RPC args: the light flags, no -p and no prompt", () => {
    const a = warmLightArgs({ model: "anthropic/claude-haiku-4-5", overlay: "/x/o.yml", system: "SYS" });
    expect(a.slice(0, 3)).toEqual(["--mode", "rpc", "--no-ui"]);
    expect(a).toContain("--no-tools");
    expect(a).toContain("--no-session");
    expect(a).not.toContain("-p");
    expect(a.slice(-2)).toEqual(["--system-prompt", "SYS"]);
  });

  test("not ready yet: run() returns null (the caller runs cold)", () => {
    const { w } = warm();
    expect(w.run({ prompt: "hi" })).toBeNull();
    w.start();
    expect(w.state).toBe("starting");
    expect(w.run({ prompt: "hi" })).toBeNull();
  });

  test("answers and streams; busy while a turn runs; idle again after it", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const seen: string[] = [];
    const p = w.run({ prompt: "hello", onText: (t) => seen.push(t) })!;
    expect(w.state).toBe("busy");
    expect(w.run({ prompt: "second" })).toBeNull();
    const r = await p;
    expect(r).toMatchObject({ ok: true, escalate: false, text: "Hi! Sure.", model: "anthropic/fake-haiku" });
    expect(r.firstTextMs).toBeGreaterThanOrEqual(0);
    expect(seen.at(-1)).toBe("Hi! Sure.");
    await until(() => w.state === "idle");
    expect(w.served).toBe(1);
  });

  test("each turn starts in a fresh session (no turn sees another turn's text)", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    for (let i = 0; i < 3; i++) {
      const r = await w.run({ prompt: "count" })!;
      expect(r.text).toBe("turns since new_session: 1");
      await until(() => w.state === "idle");
    }
  });

  test("warm-up prompt after the start; its answer goes nowhere", async () => {
    const { w, logs } = warm({ warmup: "hello" });
    w.start();
    await until(() => logs.some((l) => l.includes("warm-up ok")));
    await until(() => w.state === "idle");
    expect(w.served).toBe(1);
  });

  test("abort: the caller gets 'aborted' at once; the process is reused after the reset", async () => {
    const { w } = warm({ env: { FAKE_PID_FILE: join(dir, "pids-abort") } });
    w.start();
    await until(() => w.state === "idle");
    const ctl = new AbortController();
    let streamed = false;
    const p = w.run({ prompt: "slow", signal: ctl.signal, onText: () => (streamed = true) })!;
    await until(() => streamed);
    ctl.abort();
    const r = await p;
    expect(r).toMatchObject({ ok: false, error: "aborted" });
    await until(() => w.state === "idle");
    expect((await w.run({ prompt: "count" })!).text).toBe("turns since new_session: 1");
    expect(readFileSync(join(dir, "pids-abort"), "utf8").trim().split("\n")).toHaveLength(1); // same process
  });

  test("timeout: 'light run timed out', then reused", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const r = await w.run({ prompt: "slow", timeoutMs: 250 })!;
    expect(r).toMatchObject({ ok: false, error: "light run timed out" });
    await until(() => w.state === "idle");
  });

  test("marker: hands back; voice front keeps the acknowledgement", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const seen: string[] = [];
    const text = await w.run({ prompt: "marker", onText: (t) => seen.push(t) })!;
    expect(text).toMatchObject({ ok: true, escalate: true, text: "" });
    expect(seen).toEqual([]);
    await until(() => w.state === "idle");
    const voice = await w.run({ prompt: "marker", keepAfterMarker: true })!;
    expect(voice).toMatchObject({ escalate: true, ack: "Okay, I'll check." });
  });

  test("tool call: stopped and handed back at once", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const r = await w.run({ prompt: "tool" })!;
    expect(r).toMatchObject({ ok: false, escalate: true, error: "tool call on the light path" });
    await until(() => w.state === "idle");
  });

  test("provider error: a failed result, the process stays", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const r = await w.run({ prompt: "error" })!;
    expect(r.ok).toBe(false);
    expect(r.error).toContain("429");
    await until(() => w.state === "idle");
  });

  test("crash mid-turn: the turn fails, the process restarts", async () => {
    const pids = join(dir, "pids-crash");
    const { w, logs } = warm({ env: { FAKE_PID_FILE: pids } });
    w.start();
    await until(() => w.state === "idle");
    const r = await w.run({ prompt: "crash" })!;
    expect(r.ok).toBe(false);
    expect(r.error).toContain("warm light: exited 3");
    await until(() => w.state === "idle");
    expect(readFileSync(pids, "utf8").trim().split("\n")).toHaveLength(2);
    expect(logs.some((l) => l.includes("restart in 50ms"))).toBe(true);
    expect((await w.run({ prompt: "hello" })!).ok).toBe(true);
  });

  test("an abort that never ends the turn: the watchdog kills and restarts", async () => {
    const pids = join(dir, "pids-stuck");
    const { w, logs } = warm({ env: { FAKE_PID_FILE: pids }, resetTimeoutMs: 200 });
    w.start();
    await until(() => w.state === "idle");
    const r = await w.run({ prompt: "stuck", timeoutMs: 100 })!;
    expect(r.error).toBe("light run timed out");
    await until(() => readFileSync(pids, "utf8").trim().split("\n").length === 2);
    await until(() => w.state === "idle");
    expect(logs.some((l) => l.includes("killed (abort not finished in time)"))).toBe(true);
  });

  test("no ready frame: killed after the start timeout and retried", async () => {
    const { w, logs } = warm({ env: { FAKE_NO_READY: "1" }, readyTimeoutMs: 200 });
    w.start();
    await until(() => logs.some((l) => l.includes("not ready in time")));
    expect(w.run({ prompt: "hi" })).toBeNull();
  });

  test("a binary that cannot start: off after the backoff gives up", async () => {
    const { w, logs } = warm({ cmd: () => ["/nonexistent/omp-x"], spawnFn: undefined, backoffMs: (n) => (n > 2 ? null : 10) });
    w.start();
    await until(() => w.state === "off" && logs.some((l) => l.includes("off (cold runs only)")));
    expect(w.run({ prompt: "hi" })).toBeNull();
  });

  test("close(): a running turn ends, nothing restarts", async () => {
    const { w, logs } = warm();
    w.start();
    await until(() => w.state === "idle");
    const p = w.run({ prompt: "slow" })!;
    w.close();
    expect((await p).error).toContain("warm light closed");
    await Bun.sleep(150); // real process exit: no restart may follow it (backoff is 50 ms)
    expect(w.state).toBe("closed");
    expect(logs.some((l) => l.includes("restart"))).toBe(false);
  });

  test("review: no text reaches the caller after it has its result (an abort that still streams)", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const ctl = new AbortController();
    const seen: string[] = [];
    const p = w.run({ prompt: "linger", signal: ctl.signal, onText: (t) => seen.push(t) })!;
    await until(() => seen.length > 0);
    ctl.abort();
    const r = await p;
    const n = seen.length;
    await until(() => w.state === "idle"); // the late deltas came and went
    expect(r.error).toBe("aborted");
    expect(seen).toHaveLength(n);
    expect(seen.join("")).not.toContain("late");
  });

  test("review: an aborted signal never takes the process", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const ctl = new AbortController();
    ctl.abort();
    expect(await w.run({ prompt: "hello", signal: ctl.signal })!).toMatchObject({ ok: false, error: "aborted" });
    expect(w.state).toBe("idle");
  });

  test("review: an abort nobody asked for is no answer", async () => {
    const { w } = warm();
    w.start();
    await until(() => w.state === "idle");
    const r = await w.run({ prompt: "selfabort" })!;
    expect(r.ok).toBe(false);
    expect(r.error).toBe("warm light: turn aborted");
  });

  test("review: a cancelled new_session (old session kept) replaces the process", async () => {
    const pids = join(dir, "pids-cancel");
    const { w, logs } = warm({ env: { FAKE_PID_FILE: pids, FAKE_CANCEL_RESET: "1" } });
    w.start();
    await until(() => w.state === "idle");
    expect((await w.run({ prompt: "hello" })!).ok).toBe(true);
    await until(() => logs.some((l) => l.includes("new_session failed: cancelled")));
    await until(() => readFileSync(pids, "utf8").trim().split("\n").length === 2);
  });

  test("recycle(): the process is replaced (a fresh login read)", async () => {
    const pids = join(dir, "pids-recycle");
    const { w } = warm({ env: { FAKE_PID_FILE: pids } });
    w.start();
    await until(() => w.state === "idle");
    w.recycle("test");
    await until(() => readFileSync(pids, "utf8").trim().split("\n").length === 2 && w.state === "idle");
  });

  test("backoff: 1 s doubling to 60 s, then every 10 min after 8 deaths in a row (never off for good)", () => {
    expect([1, 2, 3, 7, 8].map(warmBackoff)).toEqual([1_000, 2_000, 4_000, 60_000, 60_000]);
    expect([9, 50].map(warmBackoff)).toEqual([600_000, 600_000]);
  });

  test("the lane's system prompt is readable (a cold run of the lane uses the same one)", () => {
    expect(warm({ system: "CALL" }).w.system).toBe("CALL");
    expect(warm().w.system).toBeUndefined();
  });
});
