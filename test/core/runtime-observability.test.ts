import { afterAll, describe, expect, test, vi } from "bun:test";
import { refreshSecretValues } from "../../src/core/redact.ts";
import { TurboLogHub, turboLog, turboState } from "../../src/core/turbo-log.ts";
import { startHttp } from "../../src/http.ts";
import { createMachine } from "xstate";
import { createDefaultRegistry, DEFAULT_MACHINE_SPECS, MachineRegistry } from "../../src/machines/registry.ts";
import { routerMachine } from "../../src/machines/router.machine.ts";
import {
  ALLOWED_LOG_QUERY_PARAMS,
  createObservabilityHandlers,
  handleObservabilityRoute,
  parseLogQueryParams,
} from "../../src/runtime/observability-http.ts";
import { resolveStopChannelId } from "../../src/runtime/pause-yield.ts";

interface ParsedSseFrame {
  id?: string;
  event?: string;
  data?: string;
  comment?: string;
}

function parseSseFrames(raw: string): ParsedSseFrame[] {
  const frames: ParsedSseFrame[] = [];
  for (const block of raw.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const frame: ParsedSseFrame = {};
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith(":")) {
        frame.comment = line.slice(1).trim();
      } else if (line.startsWith("id:")) {
        frame.id = line.slice(3).trim();
      } else if (line.startsWith("event:")) {
        frame.event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length > 0) frame.data = dataLines.join("\n");
    frames.push(frame);
  }
  return frames;
}

async function readStreamChunks(
  reader: { read(): Promise<{ done: boolean; value?: Uint8Array }> },
  predicate: (buf: string) => boolean,
  maxReads = 64,
): Promise<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for (let i = 0; i < maxReads && !predicate(buf); i++) {
    const result = await reader.read();
    if (result.done || !result.value) break;
    buf += decoder.decode(result.value, { stream: true });
  }
  return buf;
}

describe("parseLogQueryParams", () => {
  test("parses allowlisted params, ignores unknown params, and validates integer bounds", () => {
    expect(ALLOWED_LOG_QUERY_PARAMS.length).toBeGreaterThanOrEqual(11);

    const ok = parseLogQueryParams(
      new URL(
        "http://127.0.0.1:47821/logs?limit=50&afterSeq=10&level=INFO,STATE&machineId=router&jobId=j-1&channelId=ch-1&runId=r-1&cardId=c-1&file=router&fn=route&q=hello&evil=drop",
      ),
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.query).toEqual({
        limit: 50,
        afterSeq: 10,
        level: "INFO,STATE",
        machineId: "router",
        jobId: "j-1",
        channelId: "ch-1",
        runId: "r-1",
        cardId: "c-1",
        file: "router",
        fn: "route",
        q: "hello",
      });
      expect(ok.ignoredParams).toEqual(["evil"]);
    }

    expect(parseLogQueryParams(new URL("http://127.0.0.1/logs?limit=0")).ok).toBe(false);
    expect(parseLogQueryParams(new URL("http://127.0.0.1/logs?limit=-5")).ok).toBe(false);
    expect(parseLogQueryParams(new URL("http://127.0.0.1/logs?limit=abc")).ok).toBe(false);
    expect(parseLogQueryParams(new URL("http://127.0.0.1/logs?afterSeq=-1")).ok).toBe(false);
    expect(parseLogQueryParams(new URL("http://127.0.0.1/logs?afterSeq=nope")).ok).toBe(false);
  });
});

describe("observability HTTP endpoints via startHttp", () => {
  const hub = new TurboLogHub({ maxEntries: 500, diskPath: null, console: false });
  const registry = createDefaultRegistry();

  const srv = startHttp(
    {
      post: async () => undefined,
      health: () => ({ ok: true, status: "running", uptimeSec: 42 }),
      observability: { hub, registry, keepaliveMs: 120 },
    },
    0,
  );
  const base = `http://127.0.0.1:${srv.port}`;

  afterAll(() => {
    srv.stop(true);
  });

  test("GET /health enriches with non-breaking observability summary while keeping existing fields", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      status: string;
      uptimeSec: number;
      observability: { logsBuffered: number; activeActors: number; machines: number };
    };
    expect(body.ok).toBe(true);
    expect(body.status).toBe("running");
    expect(body.uptimeSec).toBe(42);
    expect(body.observability.machines).toBe(DEFAULT_MACHINE_SPECS.length);
    expect(body.observability.activeActors).toBe(0);
    expect(typeof body.observability.logsBuffered).toBe("number");
  });

  test("GET /logs filters by level, machineId, jobId, channelId, q, afterSeq, limit and redacts secrets", async () => {
    const secretVal = ["obs", "test", "secret", "998877665544332211"].join("-");
    refreshSecretValues([secretVal]);

    const e1 = turboLog(
      {
        file: "src/router.ts",
        fn: "routeMsg",
        machineId: "router",
        jobId: "job-101",
        channelId: "chan-alpha",
        runId: "run-1",
        cardId: "card-1",
      },
      "payload",
      { note: "hello alpha", token: "sk-ant-api03-1234567890abcdef1234567890abcdef", extra: secretVal },
      "router received message",
      hub,
    );
    const e2 = turboState(
      {
        file: "src/machines/router.machine.ts",
        fn: "onTransition",
        machineId: "router",
        actorId: "router-1",
        prevState: "idle",
        nextState: "validating",
        eventType: "MESSAGE_RECEIVED",
        jobId: "job-101",
        channelId: "chan-alpha",
      },
      hub,
    );
    const e3 = turboLog(
      {
        file: "src/queue.ts",
        fn: "enqueue",
        machineId: "queueOrchestrator",
        jobId: "job-202",
        channelId: "chan-beta",
      },
      "queueDepth",
      { depth: 3, msg: "beta item" },
      "queue depth updated",
      hub,
    );

    const allRes = await fetch(`${base}/logs?limit=10`);
    expect(allRes.status).toBe(200);
    expect(allRes.headers.get("cache-control")).toBe("no-store");
    const allJson = (await allRes.json()) as {
      ok: boolean;
      entries: Array<{ seq: number; value: unknown; formatted: string }>;
      stats: { buffered: number; totalEmitted: number };
    };
    expect(allJson.ok).toBe(true);
    expect(allJson.entries.length).toBeGreaterThanOrEqual(3);
    expect(allJson.stats.buffered).toBeGreaterThanOrEqual(3);

    // Verify secrets never appear anywhere in serialized output.
    const serialized = JSON.stringify(allJson);
    expect(serialized).not.toContain("sk-ant-api03-1234567890abcdef1234567890abcdef");
    expect(serialized).not.toContain(secretVal);

    // Filter by level=STATE
    const stateRes = await fetch(`${base}/logs?level=STATE`);
    const stateJson = (await stateRes.json()) as { entries: Array<{ seq: number; level: string }> };
    expect(stateJson.entries.every((e) => e.level === "STATE")).toBe(true);
    expect(stateJson.entries.some((e) => e.seq === e2.seq)).toBe(true);

    // Filter by machineId + jobId + channelId
    const filterRes = await fetch(
      `${base}/logs?machineId=queueOrchestrator&jobId=job-202&channelId=chan-beta`,
    );
    const filterJson = (await filterRes.json()) as { entries: Array<{ seq: number }> };
    expect(filterJson.entries.map((e) => e.seq)).toEqual([e3.seq]);

    // Filter by q + afterSeq + limit
    const qRes = await fetch(`${base}/logs?q=beta&afterSeq=${e1.seq}&limit=1`);
    const qJson = (await qRes.json()) as { entries: Array<{ seq: number }> };
    expect(qJson.entries.map((e) => e.seq)).toEqual([e3.seq]);

    // Bad query params -> 400
    expect((await fetch(`${base}/logs?limit=0`)).status).toBe(400);
    expect((await fetch(`${base}/logs?afterSeq=-2`)).status).toBe(400);

    // Browser Origin blocked -> 403
    expect(
      (await fetch(`${base}/logs`, { headers: { origin: "https://evil.example" } })).status,
    ).toBe(403);

    // Read-only: POST /logs is rejected (404)
    expect(
      (
        await fetch(`${base}/logs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(404);
  });

  test("GET /statecharts and GET /statecharts/:id expose all 7 machines and live actor updates", async () => {
    const res = await fetch(`${base}/statecharts`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      ok: boolean;
      generatedAt: string;
      machines: Array<{ id: string; states: unknown[]; edges: unknown[] }>;
      activeActors: Array<{ actorId: string; machineId: string; currentStateValue: unknown }>;
      recentCompleted: Array<{ actorId: string; machineId: string }>;
      recentTransitions: Array<{ machineId: string; actorId: string; event: string }>;
      totals: { machines: number; activeActors: number };
    };
    expect(body.ok).toBe(true);
    expect(typeof body.generatedAt).toBe("string");
    expect(body.machines.length).toBe(8);
    expect(body.totals.machines).toBe(8);

    const ids = body.machines.map((m) => m.id).sort();
    expect(ids).toEqual([
      "askApproval",
      "cardLifecycle",
      "cardStart",
      "mirrorPane",
      "outboundDelivery",
      "queueOrchestrator",
      "router",
      "runTurn",
    ]);

    // Spawn a live tracked router actor and transition it
    const actor = registry.spawnTracked("router", "router-live-test-1", routerMachine, {
      input: {
        messageId: "m-1",
        channelId: "ch-1",
        text: "secret sk-ant-api03-9999999999abcdef9999999999abcdef",
        isOwner: true,
        isBot: false,
      },
    });
    actor.start();
    actor.send({ type: "MESSAGE_RECEIVED", isOwner: true, isBot: false });
    actor.send({ type: "PROCEED_TO_OPEN_ANSWER" });

    // Single machine endpoint reflects active actor and transitions
    const singleRes = await fetch(`${base}/statecharts/router`);
    expect(singleRes.status).toBe(200);
    expect(singleRes.headers.get("cache-control")).toBe("no-store");
    const singleRaw = await singleRes.text();
    expect(singleRaw).not.toContain("sk-ant-api03-9999999999abcdef9999999999abcdef");

    const single = JSON.parse(singleRaw) as {
      ok: boolean;
      machine: { id: string };
      activeActors: Array<{ actorId: string; currentStateValue: unknown }>;
      recentTransitions: Array<{ event: string }>;
      totals: { activeActors: number; recentTransitions: number };
    };
    expect(single.ok).toBe(true);
    expect(single.machine.id).toBe("router");
    expect(single.totals.activeActors).toBe(1);
    expect(single.activeActors[0]!.actorId).toBe("router-live-test-1");
    expect(single.activeActors[0]!.currentStateValue).toBe("checkingOpenAnswer");
    expect(single.recentTransitions.some((t) => t.event === "PROCEED_TO_OPEN_ANSWER")).toBe(true);

    // /health reflects activeActors = 1
    const healthJson = (await (await fetch(`${base}/health`)).json()) as {
      observability: { activeActors: number };
    };
    expect(healthJson.observability.activeActors).toBe(1);

    // Stop actor -> evicted from activeActors into recentCompleted
    actor.stop();
    const afterStop = (await (await fetch(`${base}/statecharts/router`)).json()) as {
      activeActors: unknown[];
      recentCompleted: Array<{ actorId: string }>;
    };
    expect(afterStop.activeActors.length).toBe(0);
    expect(afterStop.recentCompleted.some((a) => a.actorId === "router-live-test-1")).toBe(true);

    // Unknown machine -> 404
    const missing = await fetch(`${base}/statecharts/does-not-exist`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    const missingJson = (await missing.json()) as { ok: boolean; error: string };
    expect(missingJson.ok).toBe(false);
    expect(missingJson.error).toBe("unknown machine");
  });

  test("GET /logs/stream sends hello, backfills afterSeq, streams live log+state events, keepalive, and cleans up with zero leaks", async () => {
    vi.useFakeTimers();
    try {
      const streamHub = new TurboLogHub({ maxEntries: 200, diskPath: null, console: false });
      const streamRegistry = createDefaultRegistry();
      const timeoutCalls: number[] = [];
      const handlers = createObservabilityHandlers({
        hub: streamHub,
        registry: streamRegistry,
        keepaliveMs: 15_000,
      });

      const pre1 = turboLog({ file: "src/a.ts", fn: "f1", machineId: "router" }, "a", 1, "first", streamHub);
      const pre2 = turboState(
        {
          file: "src/machines/router.machine.ts",
          fn: "onTransition",
          machineId: "router",
          prevState: "idle",
          nextState: "validating",
          eventType: "MESSAGE_RECEIVED",
        },
        streamHub,
      );

      const ac = new AbortController();
      const url = new URL(`http://127.0.0.1:47821/logs/stream?afterSeq=${pre1.seq}&machineId=router`);
      const req = new Request(url.toString(), { signal: ac.signal });
      const res = handlers.handleGetLogsStream(req, url, {
        timeout(_r, seconds) {
          timeoutCalls.push(seconds);
        },
      });

      expect(res.status).toBe(200);
      expect(timeoutCalls).toEqual([0]);
      expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
      expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");
      expect(res.headers.get("connection")).toBe("keep-alive");
      expect(res.headers.get("x-accel-buffering")).toBe("no");
      expect(streamHub.stats().subscribers).toBe(1);

      const reader = res.body!.getReader();

      // Emit a live entry with a secret and a non-matching entry (should be filtered out)
      turboLog(
        { file: "src/b.ts", fn: "f2", machineId: "queueOrchestrator" },
        "ignored",
        "wrong-machine",
        "filtered out",
        streamHub,
      );
      const live3 = turboLog(
        { file: "src/router.ts", fn: "f3", machineId: "router" },
        "liveVal",
        { secret: ["ghp", "1234567890abcdefghijklmnopqrstuvwx"].join("_") },
        "live router log",
        streamHub,
      );

      // Trigger a real registry statechart change so event: state emits strictly StatechartsPayload
      const actor = streamRegistry.spawnTracked("router", "sse-router-1", routerMachine);
      actor.start();
      actor.stop();

      // Advance deterministic fake clock to trigger one keepalive frame
      vi.advanceTimersByTime(15_000);

      const raw = await readStreamChunks(
        reader,
        (buf) => buf.includes(`id: ${live3.seq}`) && buf.includes("event: state") && buf.includes(": keepalive "),
      );

      expect(raw).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwx");
      expect(raw).not.toContain("wrong-machine");

      const frames = parseSseFrames(raw);

      // 1. Hello frame
      const hello = frames.find((f) => f.data?.includes('"type":"hello"'));
      expect(hello).toBeDefined();
      const helloObj = JSON.parse(hello!.data!) as { type: string; ts: string; stats: unknown };
      expect(helloObj.type).toBe("hello");
      expect(typeof helloObj.ts).toBe("string");
      expect(helloObj.stats).toBeDefined();

      // 2. MINOR #7: Backfill of pre2 (level: "STATE") emitted ONLY on event: log (never duplicated onto event: state)
      expect(frames.some((f) => f.event === "log" && f.id === String(pre2.seq))).toBe(true);
      expect(frames.some((f) => f.event === "state" && f.id === String(pre2.seq))).toBe(false);
      expect(frames.some((f) => f.id === String(pre1.seq))).toBe(false);

      // 2b. M3: event: state emits lightweight { type: "state-changed", ts } notifications (no full machine graph bloat)
      const stateFrames = frames.filter((f) => f.event === "state");
      expect(stateFrames.length).toBeGreaterThan(0);
      for (const sf of stateFrames) {
        const payload = JSON.parse(sf.data!) as { type?: string; ts?: string; machines?: unknown; seq?: unknown };
        expect(payload.type).toBe("state-changed");
        expect(typeof payload.ts).toBe("string");
        expect(payload.machines).toBeUndefined();
        expect(payload.seq).toBeUndefined();
      }

      // 3. Live push of live3
      expect(frames.some((f) => f.event === "log" && f.id === String(live3.seq))).toBe(true);

      // 4. Keepalive comment
      expect(frames.some((f) => f.comment?.startsWith("keepalive "))).toBe(true);

      // 5. Abort -> zero leaked subscribers
      ac.abort();
      await reader.cancel();
      expect(streamHub.stats().subscribers).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("GET /logs/stream cleans up subscriber on stream cancel without abort", async () => {
    const streamHub = new TurboLogHub({ maxEntries: 50, diskPath: null, console: false });
    let stateSubCount = 0;
    const handlers = createObservabilityHandlers({
      hub: streamHub,
      getStatecharts: () => ({ generatedAt: new Date().toISOString(), machines: [] }),
      onStateSubscribe: () => {
        stateSubCount += 1;
        return () => {
          stateSubCount -= 1;
        };
      },
      keepaliveMs: 5_000,
    });

    const url = new URL("http://127.0.0.1:47821/logs/stream");
    const req = new Request(url.toString());
    const res = handlers.handleGetLogsStream(req, url);
    expect(streamHub.stats().subscribers).toBe(1);
    expect(stateSubCount).toBe(1);

    const reader = res.body!.getReader();
    await reader.read(); // read hello
    await reader.cancel();

    expect(streamHub.stats().subscribers).toBe(0);
    expect(stateSubCount).toBe(0);
  });

  test("GET /logs/stream works end-to-end over loopback HTTP via startHttp", async () => {
    const ac = new AbortController();
    const baselineSeq = hub.stats().totalEmitted;
    const res = await fetch(`${base}/logs/stream?afterSeq=${baselineSeq}`, { signal: ac.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-transform");

    const reader = res.body!.getReader();
    const liveEntry = turboLog(
      { file: "src/http.ts", fn: "sseE2E", machineId: "router" },
      "ssePing",
      { ok: true },
      "live tcp sse event",
      hub,
    );
    const raw = await readStreamChunks(
      reader,
      (buf) => buf.includes('"type":"hello"') && buf.includes(`id: ${liveEntry.seq}`),
    );
    const frames = parseSseFrames(raw);
    expect(frames.some((f) => f.data?.includes('"type":"hello"'))).toBe(true);
    expect(frames.some((f) => f.event === "log" && f.id === String(liveEntry.seq))).toBe(true);

    ac.abort();
    await reader.cancel().catch(() => {});
  });

  test("MINOR #7: GET /logs/stream enforces maxSseClients cap with 429 and decrements idempotently on cleanup", async () => {
    const streamHub = new TurboLogHub({ maxEntries: 50, diskPath: null, console: false });
    const handlers = createObservabilityHandlers({
      hub: streamHub,
      getStatecharts: () => ({ generatedAt: new Date().toISOString(), machines: [] }),
      maxSseClients: 2,
      keepaliveMs: 60_000,
    });

    const url = new URL("http://127.0.0.1:47821/logs/stream");
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const res1 = handlers.handleGetLogsStream(new Request(url.toString(), { signal: ac1.signal }), url);
    const res2 = handlers.handleGetLogsStream(new Request(url.toString(), { signal: ac2.signal }), url);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);

    // 3rd concurrent client hits the cap -> 429 JSON with Cache-Control: no-store
    const res3 = handlers.handleGetLogsStream(new Request(url.toString()), url);
    expect(res3.status).toBe(429);
    expect(res3.headers.get("cache-control")).toBe("no-store");
    expect(await res3.json()).toEqual({ ok: false, error: "too_many_sse_clients" });

    // Closing client 1 via both abort AND reader.cancel() must decrement only once (idempotent)
    const r1 = res1.body!.getReader();
    ac1.abort();
    await r1.cancel();
    expect(streamHub.stats().subscribers).toBe(1);

    // Now 1 slot is free, so client 4 succeeds, while client 5 hits 429 again
    const ac4 = new AbortController();
    const res4 = handlers.handleGetLogsStream(new Request(url.toString(), { signal: ac4.signal }), url);
    expect(res4.status).toBe(200);
    const res5 = handlers.handleGetLogsStream(new Request(url.toString()), url);
    expect(res5.status).toBe(429);

    // Tear down remaining clients cleanly
    ac2.abort();
    ac4.abort();
    await res2.body!.cancel().catch(() => {});
    await res4.body!.cancel().catch(() => {});
    expect(streamHub.stats().subscribers).toBe(0);
  });

  test("MINOR #8: MachineRegistry redacts secrets in actor context before storing in activeActors, recentCompleted, onTransition, and snapshot()", () => {
    const secretTransitions: unknown[] = [];
    const reg = new MachineRegistry({
      onTransition: (ev) => secretTransitions.push(ev),
    });

    const secretMachine = createMachine({
      id: "secretCtxMachine",
      initial: "idle",
      context: {
        sessionKey: "chan-99-venice",
        jobKey: "job-7",
        apiKey: "plain-secret-key-value",
        note: "leaked sk-ant-1234567890abcdef1234 and https://discord.com/api/webhooks/12345/secretHookTok",
        "ghp_1234567890abcdefghijklmnopqrstuvwx": "key-contained-secret",
      },
      states: {
        idle: { on: { GO: "done" } },
        done: { type: "final" },
      },
    });

    reg.register(
      { id: "secretCtxMachine", title: "Secret Test", description: "tests redaction", category: "execution" },
      secretMachine,
    );

    const actor = reg.spawnTracked("secretCtxMachine", "secret-actor-1", secretMachine);
    actor.start();

    // Active snapshot directly from registry (before HTTP layer) MUST already be redacted!
    const activeSnap = reg.snapshot();
    const activeJson = JSON.stringify(activeSnap);
    expect(activeJson).not.toContain("plain-secret-key-value");
    expect(activeJson).not.toContain("sk-ant-1234567890abcdef1234");
    expect(activeJson).not.toContain("https://discord.com/api/webhooks/12345/secretHookTok");
    expect(activeJson).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwx");
    expect(activeSnap.activeActors[0]!.contextSummary.sessionKey).toBe("chan-99-venice");
    expect(activeSnap.activeActors[0]!.contextSummary.jobKey).toBe("job-7");
    expect(activeSnap.activeActors[0]!.contextSummary.apiKey).toBe("[REDACTED-SECRET]");

    // Transition to done -> check onTransition and recentCompleted
    actor.send({ type: "GO" });
    actor.stop();

    const completedSnap = reg.snapshot();
    const completedJson = JSON.stringify(completedSnap);
    const transJson = JSON.stringify(secretTransitions);
    for (const raw of [
      "plain-secret-key-value",
      "sk-ant-1234567890abcdef1234",
      "https://discord.com/api/webhooks/12345/secretHookTok",
      "ghp_1234567890abcdefghijklmnopqrstuvwx",
    ]) {
      expect(completedJson).not.toContain(raw);
      expect(transJson).not.toContain(raw);
    }

    // Custom summarizeContext returning raw secrets is also redacted defensively
    const customReg = new MachineRegistry({
      summarizeContext: () => ({ secretToken: "never-leak-me", msg: ["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join("") }),
    });
    customReg.register(
      { id: "secretCtxMachine", title: "Secret Test", description: "tests custom", category: "execution" },
      secretMachine,
    );
    const a2 = customReg.spawnTracked("secretCtxMachine", "secret-actor-2", secretMachine);
    a2.start();
    const customJson = JSON.stringify(customReg.snapshot());
    expect(customJson).not.toContain("never-leak-me");
    expect(customJson).not.toContain(["AIza", "SyA1234567890abcdefghijklmnopqrstuv"].join(""));
    a2.stop();
  });

  test("B1: /logs and /statecharts return >60 items without truncating arrays at 50 while still redacting secrets", async () => {
    const bigHub = new TurboLogHub({ maxEntries: 200, diskPath: null, console: false });
    for (let i = 0; i < 75; i++) {
      turboLog(
        { file: "src/big.ts", fn: "run", machineId: "router" },
        "item",
        i === 65 ? `secret ${["sk", "live", "1234567890abcdefghij"].join("_")}` : `ok-${i}`,
        `entry-${i}`,
        bigHub,
      );
    }

    const fakeActors = Array.from({ length: 65 }, (_, i) => ({
      actorId: `actor-${i}`,
      machineId: "router",
      state: "idle",
      contextSummary: {
        note: i === 60 ? "sk-ant-1234567890abcdef1234" : `ctx-${i}`,
      },
    }));

    const handlers = createObservabilityHandlers({
      hub: bigHub,
      getStatecharts: () => ({
        generatedAt: new Date().toISOString(),
        machines: [{ id: "router", title: "Router", states: {} }],
        activeActors: fakeActors,
        recentCompleted: [],
        recentTransitions: [],
        totals: { machines: 1, activeActors: fakeActors.length },
      }),
    });

    const logsRes = handlers.handleGetLogs(new URL("http://127.0.0.1/logs?limit=100"));
    const logsBody = (await logsRes.json()) as { ok: boolean; entries: Array<{ value: string }> };
    expect(logsBody.ok).toBe(true);
    expect(logsBody.entries).toHaveLength(75);
    expect(logsBody.entries[65]!.value).toBe("secret [REDACTED-SECRET]");
    expect(JSON.stringify(logsBody)).not.toContain("[truncated");
    expect(JSON.stringify(logsBody)).not.toContain(["sk", "live", "1234567890abcdefghij"].join("_"));

    const scRes = handlers.handleGetStatecharts();
    const scBody = (await scRes.json()) as { ok: boolean; activeActors: Array<{ contextSummary: { note: string } }> };
    expect(scBody.ok).toBe(true);
    expect(scBody.activeActors).toHaveLength(65);
    expect(scBody.activeActors[60]!.contextSummary.note).toBe("[REDACTED-SECRET]");
    expect(JSON.stringify(scBody)).not.toContain("[truncated");
  });

  test("M3 + m3: SSE Last-Event-ID replay, backpressure drop & close, start() error cleanup, WeakMap deps cache, and 404 machineId sanitization", async () => {
    const sseHub = new TurboLogHub({ maxEntries: 500, diskPath: null, console: false });
    const e1 = turboLog({ file: "src/a.ts", fn: "f" }, "v", 1, "one", sseHub);
    const e2 = turboLog({ file: "src/a.ts", fn: "f" }, "v", 2, "two", sseHub);
    const e3 = turboLog({ file: "src/a.ts", fn: "f" }, "v", 3, "three", sseHub);

    const handlers = createObservabilityHandlers({
      hub: sseHub,
      maxSseClients: 2,
      keepaliveMs: 60_000,
      getStatecharts: () => ({ generatedAt: new Date().toISOString(), machines: [] }),
    });

    // 1. Last-Event-ID header acts as afterSeq fallback when afterSeq query param is absent
    const ac1 = new AbortController();
    const req1 = new Request("http://127.0.0.1/logs/stream", {
      signal: ac1.signal,
      headers: { "Last-Event-ID": String(e1.seq) },
    });
    const res1 = handlers.handleGetLogsStream(req1, new URL(req1.url));
    const reader1 = res1.body!.getReader();
    const raw1 = await readStreamChunks(reader1, (buf) => buf.includes(`id: ${e3.seq}`));
    const frames1 = parseSseFrames(raw1);
    expect(frames1.some((f) => f.id === String(e1.seq))).toBe(false);
    expect(frames1.some((f) => f.id === String(e2.seq))).toBe(true);
    expect(frames1.some((f) => f.id === String(e3.seq))).toBe(true);
    ac1.abort();
    await reader1.cancel();
    expect(sseHub.stats().subscribers).toBe(0);

    // 2. Backpressure: stalled consumer (never reads) gets closed after exceeding highWaterMark + drop threshold
    const ac2 = new AbortController();
    const req2 = new Request("http://127.0.0.1/logs/stream", { signal: ac2.signal });
    const res2 = handlers.handleGetLogsStream(req2, new URL(req2.url));
    expect(res2.status).toBe(200);
    expect(sseHub.stats().subscribers).toBe(1);
    for (let i = 0; i < 200; i++) {
      turboLog({ file: "src/flood.ts", fn: "flood" }, "n", i, `flood-${i}`, sseHub);
    }
    // Persistently stalled consumer must have been cleaned up automatically!
    expect(sseHub.stats().subscribers).toBe(0);
    await res2.body!.cancel().catch(() => {});

    // 3. start() throw cleanup: throwing inside onStateSubscribe cleans up hub subscriber & activeSseClients
    const throwHub = new TurboLogHub({ maxEntries: 50, diskPath: null, console: false });
    const throwHandlers = createObservabilityHandlers({
      hub: throwHub,
      maxSseClients: 1,
      getStatecharts: () => ({ generatedAt: new Date().toISOString(), machines: [] }),
      onStateSubscribe: () => {
        throw new Error("subscribe boom");
      },
    });
    const rThrow = throwHandlers.handleGetLogsStream(
      new Request("http://127.0.0.1/logs/stream"),
      new URL("http://127.0.0.1/logs/stream"),
    );
    expect(throwHub.stats().subscribers).toBe(0);
    // Because activeSseClients was released on cleanup, a subsequent request is NOT stuck at 429
    const rAfter = throwHandlers.handleGetLogsStream(
      new Request("http://127.0.0.1/logs/stream"),
      new URL("http://127.0.0.1/logs/stream"),
    );
    expect(rAfter.status).toBe(200);
    await rThrow.body!.cancel().catch(() => {});
    await rAfter.body!.cancel().catch(() => {});

    // 4. handleObservabilityRoute WeakMap-caches handlers by raw deps object so maxSseClients is enforced!
    const sharedDeps = {
      hub: new TurboLogHub({ maxEntries: 50, diskPath: null, console: false }),
      maxSseClients: 1,
      keepaliveMs: 60_000,
      getStatecharts: () => ({ generatedAt: new Date().toISOString(), machines: [] }),
    };
    const w1 = handleObservabilityRoute(
      new Request("http://127.0.0.1/logs/stream"),
      new URL("http://127.0.0.1/logs/stream"),
      sharedDeps,
    )!;
    expect(w1.status).toBe(200);
    const w2 = handleObservabilityRoute(
      new Request("http://127.0.0.1/logs/stream"),
      new URL("http://127.0.0.1/logs/stream"),
      sharedDeps,
    )!;
    expect(w2.status).toBe(429);
    await w1.body!.cancel().catch(() => {});

    // 5. m3: 404 /statecharts/:id redacts secrets and caps machineId length
    const rawSecretId = `sk-ant-1234567890abcdef1234-${"z".repeat(700)}`;
    const missing404 = handlers.handleGetStatechartById(rawSecretId);
    expect(missing404.status).toBe(404);
    const missingBody = (await missing404.json()) as { ok: boolean; machineId: string };
    expect(missingBody.ok).toBe(false);
    expect(missingBody.machineId).not.toContain("sk-ant-1234567890abcdef1234");
    expect(missingBody.machineId).toContain("[REDACTED-SECRET]");
    expect(missingBody.machineId.length).toBeLessThanOrEqual(512);
  });

  test("Round 2 Finding 1: SSE afterSeq=0 replay drains 220+ buffered entries via pull() and keeps streaming live events", async () => {
    const bigHub = new TurboLogHub({ maxEntries: 500, diskPath: null, console: false });
    for (let i = 1; i <= 220; i++) {
      turboLog({ file: "src/main.ts", fn: "seed", line: i }, "idx", i, `replay entry ${i}`, bigHub);
    }
    const handlers = createObservabilityHandlers({
      hub: bigHub,
      getStatecharts: () => ({ generatedAt: new Date().toISOString(), machines: [] }),
      keepaliveMs: 60_000,
    });
    const ac = new AbortController();
    const url = new URL("http://127.0.0.1:47821/logs/stream?afterSeq=0");
    const res = handlers.handleGetLogsStream(new Request(url.toString(), { signal: ac.signal }), url);
    expect(res.status).toBe(200);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const seenIds = new Set<number>();
    // Drain all 220 replayed entries via normal reader.read() pulls
    while (seenIds.size < 220) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      buf += decoder.decode(value, { stream: true });
      for (const m of buf.matchAll(/id: (\d+)\n/g)) {
        seenIds.add(Number(m[1]));
      }
    }
    expect(seenIds.size).toBe(220);
    expect(seenIds.has(1)).toBe(true);
    expect(seenIds.has(143)).toBe(true);
    expect(seenIds.has(220)).toBe(true);

    // Stream must STILL be open and deliver subsequent live events!
    const live1 = turboLog({ file: "src/main.ts", fn: "afterReplay" }, "live", 1, "post-replay live 1", bigHub);
    const live2 = turboLog({ file: "src/main.ts", fn: "afterReplay" }, "live", 2, "post-replay live 2", bigHub);
    while (!seenIds.has(live2.seq)) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      buf += decoder.decode(value, { stream: true });
      for (const m of buf.matchAll(/id: (\d+)\n/g)) {
        seenIds.add(Number(m[1]));
      }
    }
    expect(seenIds.has(live1.seq)).toBe(true);
    expect(seenIds.has(live2.seq)).toBe(true);

    ac.abort();
    await reader.cancel().catch(() => {});
    expect(bigHub.stats().subscribers).toBe(0);
  });

  test("m4: resolveStopChannelId strips queue prefixes and trailing :suffix", () => {
    const emptyMap = new Map<number, string>();
    expect(resolveStopChannelId(1, "mirror-123456789:turn-2", emptyMap)).toBe("123456789");
    expect(resolveStopChannelId(2, "voice-987654321:sub", emptyMap)).toBe("987654321");
    expect(resolveStopChannelId(3, "dm-55555:extra:parts", emptyMap)).toBe("55555");
    expect(resolveStopChannelId(4, "111222333:scoped", emptyMap)).toBe("111222333");
    expect(resolveStopChannelId(5, "111222333", emptyMap)).toBe("111222333");
    // Mapped jobKey still takes precedence
    expect(resolveStopChannelId(6, "mirror-123:sub", new Map([[6, "explicit-chan"]]))).toBe("explicit-chan");
  });
});
