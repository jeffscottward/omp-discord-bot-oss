import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, isBlockedAddress, isBlockedHost, startEgressProxy } from "../../src/security/egress.ts";
import { parseSandboxCliArgs } from "../../src/sandbox-cli.ts";
import { NATIVE_PROMPT, toolCallsFromDir } from "../../src/selftest.ts";
import {
  CONTINUE_DELAYS_MS,
  freshWatch,
  isTransientError,
  MAX_ERROR_AGE_MS,
  STALL_MS,
  watchCheck,
  watchEvents,
} from "../../src/jobs/stall.ts";
import { cardsForPane, stopCardById, stopCardsForPane } from "../../src/mirror/stopsync.ts";
import { startIbkrMonitorProxy, startTcpTunnel } from "../../src/security/tunnels.ts";
import { isVoice, transcribe, transcribeFile } from "../../src/voice/voice.ts";

describe("src/stall.ts full state-machine coverage", () => {
  test("isTransientError distinguishes transient network/5xx errors from permanent/quota/auth errors", () => {
    expect(isTransientError("")).toBe(false);
    expect(isTransientError("   ")).toBe(false);
    expect(isTransientError("ECONNRESET while streaming")).toBe(true);
    expect(isTransientError("HTTP 503 service unavailable")).toBe(true);
    expect(isTransientError("429 rate_limit exceeded")).toBe(true);
    expect(isTransientError("hit your usage limit")).toBe(false);
    expect(isTransientError("401 unauthorized")).toBe(false);
    expect(isTransientError("context window exceeded")).toBe(false);
    expect(isTransientError("mystery failure")).toBe(false);
  });

  test("watchEvents and watchCheck emit stall, resumed, exponential continue, limit, and rate-limit until", () => {
    const t0 = 1_000_000;
    const w = freshWatch(t0);
    watchEvents(w, [{ kind: "step", label: "bash build", callId: "c1", tool: "bash", intent: "build", ts: t0 }], 100, t0);
    expect(watchCheck(w, t0 + 1000)).toEqual([]);

    // Stall after STALL_MS with no growth
    const stalled = watchCheck(w, t0 + STALL_MS + 10);
    expect(stalled).toEqual([{ kind: "stall", tool: "bash", intent: "build", since: t0 }]);
    // Second check does not duplicate stall
    expect(watchCheck(w, t0 + STALL_MS + 20)).toEqual([]);

    // Growth resumes the stall
    watchEvents(w, [{ kind: "result", callId: "c1", ts: t0 + STALL_MS + 50 }], 200, t0 + STALL_MS + 50);
    expect(watchCheck(w, t0 + STALL_MS + 60)).toEqual([{ kind: "resumed", since: t0 }]);

    // Transient error -> 1st continue after CONTINUE_DELAYS_MS[0]
    const tErr = t0 + STALL_MS + 1000;
    watchEvents(w, [{ kind: "stopped", reason: "error", error: "502 bad gateway", ts: tErr }], 250, tErr);
    expect(watchCheck(w, tErr + 1000)).toEqual([]);
    expect(watchCheck(w, tErr + CONTINUE_DELAYS_MS[0]! + 1)).toEqual([
      { kind: "continue", message: "502 bad gateway", attempt: 1 },
    ]);

    // 2nd transient error -> 2nd continue after CONTINUE_DELAYS_MS[1]
    const tErr2 = tErr + CONTINUE_DELAYS_MS[0]! + 5000;
    watchEvents(w, [{ kind: "stopped", reason: "error", error: "ETIMEDOUT", ts: tErr2 }], 300, tErr2);
    expect(watchCheck(w, tErr2 + CONTINUE_DELAYS_MS[1]! + 1)).toEqual([
      { kind: "continue", message: "ETIMEDOUT", attempt: 2 },
    ]);

    // 3rd transient error within window -> limit reached
    const tErr3 = tErr2 + CONTINUE_DELAYS_MS[1]! + 5000;
    watchEvents(w, [{ kind: "stopped", reason: "error", error: "EPIPE", ts: tErr3 }], 350, tErr3);
    expect(watchCheck(w, tErr3 + 1000)).toEqual([{ kind: "limit", message: "EPIPE" }]);

    // Saved rate-limit `until` fires once at deadline without burning retry budget
    const w2 = freshWatch(t0);
    w2.error = { message: "429", ts: t0, until: t0 + 60_000 };
    watchEvents(w2, [{ kind: "stopped", reason: "error", error: "429 rate limit", ts: t0 + 10_000 }], 50, t0 + 10_000);
    expect(w2.error?.until).toBe(t0 + 60_000);
    expect(watchCheck(w2, t0 + 50_000)).toEqual([]);
    expect(watchCheck(w2, t0 + 60_001)).toEqual([{ kind: "continue", message: "429 rate limit", attempt: 1 }]);

    // Very old error ages out without continuing
    const w3 = freshWatch(t0);
    watchEvents(w3, [{ kind: "stopped", reason: "error", error: "ECONNRESET", ts: t0 }], 10, t0);
    expect(watchCheck(w3, t0 + MAX_ERROR_AGE_MS + 1000)).toEqual([]);
    expect(w3.error?.done).toBe(true);

    // Non-transient error or new turn clears error
    watchEvents(w3, [{ kind: "stopped", reason: "error", error: "401 unauthorized", ts: t0 }], 11, t0);
    expect(w3.error).toBeUndefined();
    watchEvents(w3, [{ kind: "stopped", reason: "error", error: "ECONNRESET", ts: t0 }], 12, t0);
    watchEvents(w3, [{ kind: "turn", text: "hi", ts: t0 + 1 }], 13, t0 + 1);
    expect(w3.error).toBeUndefined();
  });
});

describe("src/tunnels.ts TCP tunnel & read-only IBKR monitor proxy", () => {
  test("startTcpTunnel pipes bidirectional bytes over Unix socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunnel-tcp-"));
    const sockPath = join(dir, "tcp.sock");
    const echo = createServer((s) => s.on("data", (d) => s.write(Buffer.concat([Buffer.from("echo:"), Buffer.from(d)]))));
    await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
    const addr = echo.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const tunnel = startTcpTunnel(sockPath, "127.0.0.1", port);
    await new Promise<void>((r) => tunnel.once("listening", r));
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const c = connect(sockPath);
        let out = "";
        c.on("connect", () => c.write("ping"));
        c.on("data", (d) => {
          out += d.toString("utf8");
          if (out.includes("echo:ping")) {
            c.end();
            resolve(out);
          }
        });
        c.on("error", reject);
      });
      expect(reply).toBe("echo:ping");
    } finally {
      tunnel.close();
      echo.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startIbkrMonitorProxy allows GET/HEAD, blocks POST (405), and returns 502 when upstream is down", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tunnel-ibkr-"));
    const sockPath = join(dir, "ibkr.sock");
    const upstream = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        return new Response(`ok:${req.method}:${new URL(req.url).pathname}`, {
          headers: { "content-type": "text/plain", "x-strip-me": "secret" },
        });
      },
    });
    const proxy = startIbkrMonitorProxy(sockPath, `127.0.0.1:${upstream.port}`);
    try {
      const getRes = await fetch("http://localhost/status?a=1", { unix: sockPath } as RequestInit);
      expect(getRes.status).toBe(200);
      expect(await getRes.text()).toBe("ok:GET:/status");
      expect(getRes.headers.get("x-strip-me")).toBeNull();
      expect(getRes.headers.get("content-type")).toBe("text/plain");

      const headRes = await fetch("http://localhost/status", { method: "HEAD", unix: sockPath } as RequestInit);
      expect(headRes.status).toBe(200);
      expect(await headRes.text()).toBe("");

      const postRes = await fetch("http://localhost/login", { method: "POST", unix: sockPath } as RequestInit);
      expect(postRes.status).toBe(405);

      upstream.stop(true);
      const downRes = await fetch("http://localhost/status", { unix: sockPath } as RequestInit);
      expect(downRes.status).toBe(502);
    } finally {
      proxy.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("src/egress.ts host/IP policy & Unix-socket proxy", () => {
  test("isBlockedAddress, isBlockedHost, and decide cover IPv4/IPv6/single-label/DNS resolution", async () => {
    expect(isBlockedAddress("not-an-ip")).toBe(true);
    expect(isBlockedAddress("127.0.0.1")).toBe(true);
    expect(isBlockedAddress("10.0.0.1")).toBe(true);
    expect(isBlockedAddress("169.254.169.254")).toBe(true);
    expect(isBlockedAddress("100.64.0.1")).toBe(true);
    expect(isBlockedAddress("8.8.8.8")).toBe(false);
    expect(isBlockedAddress("::1")).toBe(true);
    expect(isBlockedAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isBlockedAddress("fd7a:115c:a1e0::1")).toBe(true);
    expect(isBlockedAddress("fe80::1")).toBe(true);
    expect(isBlockedAddress("ff02::1")).toBe(true);
    expect(isBlockedAddress("2001:db8::1")).toBe(true);
    expect(isBlockedAddress("2606:4700:4700::1111")).toBe(false);

    expect(isBlockedHost("localhost")).toBe(true);
    expect(isBlockedHost("foo.ts.net")).toBe(true);
    expect(isBlockedHost("example.com")).toBe(false);

    expect((await decide("example.com", 0)).ok).toBe(false);
    expect((await decide("localhost", 443)).ok).toBe(false);
    expect((await decide("example.com", 443, async () => { throw new Error("nx"); })).ok).toBe(false);
    expect((await decide("example.com", 443, async () => [])).ok).toBe(false);
    expect((await decide("example.com", 443, async () => ["127.0.0.1"])).ok).toBe(false);
    expect(await decide("example.com", 443, async () => ["93.184.216.34"])).toEqual({
      ok: true,
      address: "93.184.216.34",
    });
  });

  test("startEgressProxy refuses invalid targets and blocked loopback hosts with 403", async () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-sock-"));
    const sockPath = join(dir, "egress.sock");
    const srv = startEgressProxy(sockPath);
    await new Promise<void>((r) => srv.once("listening", r));
    const sendRaw = (raw: string) =>
      new Promise<string>((resolve, reject) => {
        const c = connect(sockPath);
        let data = "";
        c.on("connect", () => c.write(raw));
        c.on("data", (d) => (data += d.toString("utf8")));
        c.on("end", () => resolve(data));
        c.on("error", reject);
      });
    try {
      const r1 = await sendRaw("CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: 127.0.0.1:22\r\n\r\n");
      expect(r1).toContain("403 Forbidden");
      const r2 = await sendRaw("GET ftp://example.com/a HTTP/1.1\r\n\r\n");
      expect(r2).toContain("403 Forbidden");
      const r3 = await sendRaw("GET http://127.0.0.1:8080/secret HTTP/1.1\r\nHost: 127.0.0.1:8080\r\n\r\n");
      expect(r3).toContain("403 Forbidden");
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("src/voice.ts, src/stopsync.ts, src/sandbox-cli.ts, src/selftest.ts", () => {
  test("voice.isVoice checks MIME and extensions; transcribe rejects non-Discord URLs", async () => {
    expect(isVoice({ name: "clip.ogg" })).toBe(true);
    expect(isVoice({ name: "memo.m4a" })).toBe(true);
    expect(isVoice({ name: "bin", contentType: "audio/mpeg" })).toBe(true);
    expect(isVoice({ name: "doc.pdf", contentType: "application/pdf" })).toBe(false);

    await expect(transcribe("https://evil.example.com/a.ogg")).rejects.toThrow("not a Discord CDN URL");
    await expect(transcribe("http://cdn.discordapp.com/a.ogg")).rejects.toThrow("not a Discord CDN URL");
  });

  test("voice.transcribeFile reads warm unix socket reply when whisper server is running", async () => {
    // Own runtime dir: the real one holds the live server's socket (card whisper-test-deletes-live-socket).
    const oldRuntimeDir = process.env.XDG_RUNTIME_DIR;
    const runtimeDir = mkdtempSync(join(tmpdir(), "whisper-"));
    const requests: string[] = [];
    const mockSrv = createServer((s) => {
      s.on("data", (d) => {
        requests.push(d.toString());
        s.end(`${JSON.stringify({ text: "hello from warm whisper" })}\n`);
      });
    });
    try {
      process.env.XDG_RUNTIME_DIR = runtimeDir;
      await once(mockSrv.listen(join(runtimeDir, "omp-whisper.sock")), "listening");
      expect(await transcribeFile("/tmp/fake.ogg")).toBe("hello from warm whisper");
      expect(requests).toEqual(["/tmp/fake.ogg\n"]);
    } finally {
      if (oldRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = oldRuntimeDir;
      mockSrv.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  // Card remove-whisper-backup: the server is the only engine, so a restart must not lose a voice message.
  describe("transcribeFile without a second engine", () => {
    const withServer = async (onConn: ((n: number, s: Socket) => void) | null, startAfterMs: number, run: () => Promise<void>) => {
      const oldRuntimeDir = process.env.XDG_RUNTIME_DIR;
      const runtimeDir = mkdtempSync(join(tmpdir(), "whisper-down-"));
      let n = 0;
      const srv = createServer((s) => s.once("data", () => onConn!(++n, s)));
      const timer = onConn ? setTimeout(() => srv.listen(join(runtimeDir, "omp-whisper.sock")), startAfterMs) : undefined;
      try {
        process.env.XDG_RUNTIME_DIR = runtimeDir;
        await run();
        return n;
      } finally {
        clearTimeout(timer);
        if (oldRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = oldRuntimeDir;
        srv.close();
        rmSync(runtimeDir, { recursive: true, force: true });
      }
    };

    test("waits for a server that starts late", async () => {
      const n = await withServer((_, s) => s.end(`${JSON.stringify({ text: "after restart" })}\n`), 300, async () => {
        expect(await transcribeFile("/tmp/fake.ogg", 5000)).toBe("after restart");
      });
      expect(n).toBe(1);
    });

    test("tries again when the server stops during the request", async () => {
      const n = await withServer((i, s) => (i === 1 ? s.destroy() : s.end(`${JSON.stringify({ text: "second try" })}\n`)), 0, async () => {
        expect(await transcribeFile("/tmp/fake.ogg", 5000)).toBe("second try");
      });
      expect(n).toBe(2);
    });

    test("a server that stops late in a long request still gets the full wait", async () => {
      // Real timer: the request runs over a real socket and must take longer than the wait (100 ms).
      const n = await withServer((i, s) => void (i === 2 ? setTimeout(() => s.destroy(), 200) : s.end(`${JSON.stringify({ text: `try ${i}` })}\n`)), 0, async () => {
        expect(await transcribeFile("/tmp/fake.ogg", 5000)).toBe("try 1"); // the server is up now
        expect(await transcribeFile("/tmp/fake.ogg", 100)).toBe("try 3");
      });
      expect(n).toBe(3);
    });

    test("tries again when the server stops in the middle of a reply", async () => {
      const n = await withServer((i, s) => s.end(i === 1 ? '{"text": "sec' : `${JSON.stringify({ text: "second try" })}\n`), 0, async () => {
        expect(await transcribeFile("/tmp/fake.ogg", 5000)).toBe("second try");
      });
      expect(n).toBe(2);
    });

    test("fails with the service name when the server stays down", async () => {
      await withServer(null, 0, async () => {
        await expect(transcribeFile("/tmp/fake.ogg", 50)).rejects.toThrow("omp-whisper.service");
      });
    });

    test("an error reply fails at once and is not tried again", async () => {
      const n = await withServer((_, s) => s.end(`${JSON.stringify({ error: "CalledProcessError" })}\n`), 0, async () => {
        await expect(transcribeFile("/tmp/fake.ogg", 5000)).rejects.toThrow("transcription failed: CalledProcessError");
      });
      expect(n).toBe(1);
    });
  });

  // The decoy stands in for the live server. It answers, so in a regression the child run fails on the text at once.
  test("the whisper mock test never touches a socket that already exists", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "whisper-live-"));
    const sockPath = join(runtimeDir, "omp-whisper.sock");
    let connections = 0;
    const decoy = createServer((s) => {
      connections++;
      s.on("data", () => s.end(`${JSON.stringify({ text: "decoy" })}\n`));
    });
    try {
      await once(decoy.listen(sockPath), "listening");
      const child = Bun.spawn([process.execPath, "test", "./test/sessions/stall-tunnels-voice.test.ts", "-t", "reads warm unix socket reply"], {
        cwd: join(import.meta.dir, "..", ".."),
        env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
        stdout: "ignore",
        stderr: "pipe",
        timeout: 20_000,
      });
      const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
      expect(existsSync(sockPath)).toBe(true);
      expect(connections).toBe(0);
      expect(stderr).toContain("1 pass");
      expect(code).toBe(0);
    } finally {
      decoy.close();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("stopsync cardsForPane, stopCardById, and stopCardsForPane validate ids and invoke mc stop", async () => {
    expect(cardsForPane([{ id: "c1", s: "running", job: "w1:p2" }, { id: "c2", s: "done", job: "w1:p2" }], [], "w1:p2")).toEqual(["c1"]);
    expect(await stopCardById("../evil", "bad")).toEqual([]);

    // Exercise stopCardsForPane error path on missing file cleanly
    const logs: string[] = [];
    const res = await stopCardsForPane("w999:p999", "test", (m) => logs.push(m));
    expect(Array.isArray(res)).toBe(true);
  });

  test("sandbox-cli parseSandboxCliArgs and selftest toolCallsFromDir", () => {
    expect(parseSandboxCliArgs(["--key", "k1", "--cwd", "/tmp", "--channel", "ch1", "--", "ls", "-la"])).toEqual({
      key: "k1",
      cwd: "/tmp",
      channelId: "ch1",
      cmd: ["ls", "-la"],
    });
    expect(parseSandboxCliArgs(["echo", "hi"], { key: "d", cwd: "/a", channelId: "c" })).toEqual({
      key: "d",
      cwd: "/a",
      channelId: "c",
      cmd: ["echo", "hi"],
    });
    expect(NATIVE_PROMPT).toContain("ibkr-snapshot");

    const dir = mkdtempSync(join(tmpdir(), "selftest-dir-"));
    try {
      expect(toolCallsFromDir(dir)).toEqual([]);
      writeFileSync(
        join(dir, "s1.jsonl"),
        [
          JSON.stringify({ message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls" } }] } }),
          JSON.stringify({ message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "text", text: "ok\nfile1" }], isError: false } }),
        ].join("\n") + "\n",
      );
      expect(toolCallsFromDir(dir)).toEqual([
        { name: "bash", args: '{"command":"ls"}', result: "ok file1", isError: false },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
